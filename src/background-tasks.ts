// Трекер плашек фоновых задач и субагентов BB (backgroundTask), переживающий рестарт хоста,
// плюс детектор «немых» сбоев выполнения команд.

import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  CLI_CANCELLATION,
  classifyManageTaskStatus,
  commandOutputText,
  containsTaskToken,
  extractEventOutputText,
  inferAntigravityToolName,
  isValidBackgroundTaskId,
  normalizeFileUri,
  parseAntigravityCommandOutput,
  parseBackgroundCommandOutput,
  parseSubagentList,
  parseTaskAnnouncements,
  structuredCommandExitCode,
  subagentConversationId,
} from "./dialect.js";
import type { AcpToolCallUpdateEvent } from "@get-bb/plugin-sdk/provider-bridge/acp";

export interface RecordedToolEvent {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
  content?: unknown;
}

export interface BackgroundTask {
  taskId: string;
  taskType: "local_bash" | "local_subagent";
  description: string;
  parentToolCallId: string;
  outputFile?: string;
  transcriptPath?: string;
  startedAt?: number;
  orphan?: boolean;
}

export interface PersistedBackgroundTask {
  threadId: string;
  taskId: string;
  taskType: BackgroundTask["taskType"];
  description: string;
  parentToolCallId: string;
  transcriptPath?: string;
  outputFile?: string;
  startedAt: number;
}

export interface BackgroundTaskDelta {
  kind: "item.open" | "item.close";
  attach?: "currentOrLast";
  key: { providerItemId: string; parentRef?: string };
  status?: "completed" | "failed" | "interrupted";
  item: Record<string, unknown>;
  presentation: Record<string, unknown>;
}

export interface SilentTurnInjectionDelta {
  kind: "item.textDelta" | "item.textClose";
  key: { channel: string };
  channel: "agentMessage";
  text: string;
}

const TERMINAL_TOOL_STATUS = /^(?:completed|failed|cancell?ed)$/i;
export const SILENT_TURN_ESCALATION_THRESHOLD = 2;
const DEFAULT_TASK_STATE_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_TRANSCRIPT_READ_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_CHUNKS_PER_POLL = 4;
const MAX_TRANSCRIPT_PARTIAL_BYTES = 256 * 1024;
const MAX_RETAINED_TOOLS_PER_THREAD = 128;
const MAX_PENDING_TOOL_EVENTS = 512;
const MAX_PENDING_EVENTS_PER_TOOL = 32;
const TRANSCRIPT_HEAD_CHARS = 16 * 1024;
const MAX_ORPHAN_SUMMARY_CHARS = 4096;
const MAX_STREAM_BUFFER_CHARS = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const firstNonEmpty = (...values: unknown[]): string =>
  values.find((v): v is string => typeof v === "string" && v.trim() !== "")?.trim() ?? "";

export function deriveTranscriptPathFromLogFile(outputFile: string): string | null {
  const path = normalizeFileUri(outputFile).replace(/\\/g, "/");
  return /\/\.system_generated\/tasks\/[^/]+$/.test(path)
    ? path.replace(/\.system_generated\/tasks\/[^/]+$/, ".system_generated/logs/transcript.jsonl")
    : null;
}

function extractToolOutputText(event: RecordedToolEvent): string {
  const extract = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(extract).filter(Boolean).join("\n");
    if (isRecord(value)) {
      const parts = ["text", "content", "output"]
        .filter((key) => key in value)
        .map((key) => extract(value[key]));
      return parts.length ? parts.join("\n") : JSON.stringify(value);
    }
    return "";
  };
  return [extract(event.content), extract(event.rawOutput)].filter(Boolean).join("\n");
}

function mergeToolEvent(
  previous: RecordedToolEvent | undefined,
  event: RecordedToolEvent,
): RecordedToolEvent {
  return {
    ...previous,
    ...event,
    title: event.title ?? previous?.title,
    name: event.name ?? previous?.name,
    kind: event.kind ?? previous?.kind,
    status: event.status ?? previous?.status,
    rawInput:
      previous?.rawInput && event.rawInput
        ? { ...previous.rawInput, ...event.rawInput }
        : (event.rawInput ?? previous?.rawInput),
    rawOutput: event.rawOutput ?? previous?.rawOutput,
    content: event.content ?? previous?.content,
  };
}

function boundTranscriptLine(text: string): string {
  if (text.length <= MAX_TRANSCRIPT_PARTIAL_BYTES) return text;
  const gap = " … ";
  return (
    text.slice(0, TRANSCRIPT_HEAD_CHARS) +
    gap +
    text.slice(-(MAX_TRANSCRIPT_PARTIAL_BYTES - TRANSCRIPT_HEAD_CHARS - gap.length))
  );
}

export function defaultBackgroundTaskStatePath(dataDir?: string | null): string {
  const dir = dataDir || join(homedir(), ".cache", "bb-antigravity");
  return join(dir, "background-tasks.json");
}

function readTaskState(path: string, maxAgeMs: number): PersistedBackgroundTask[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
  if (!isRecord(parsed) || parsed["version"] !== 1 || !Array.isArray(parsed["tasks"])) return [];
  const cutoff = Date.now() - Math.max(0, maxAgeMs);
  const records: PersistedBackgroundTask[] = [];
  for (const entry of parsed["tasks"]) {
    if (!isRecord(entry)) continue;
    const threadId = entry["threadId"];
    const taskId = entry["taskId"];
    const taskType = entry["taskType"];
    const description = entry["description"];
    const parentToolCallId = entry["parentToolCallId"];
    const startedAt = entry["startedAt"];
    if (
      typeof threadId !== "string" ||
      typeof taskId !== "string" ||
      typeof description !== "string" ||
      typeof parentToolCallId !== "string" ||
      typeof startedAt !== "number" ||
      !Number.isFinite(startedAt) ||
      (taskType !== "local_bash" && taskType !== "local_subagent")
    ) {
      continue;
    }
    if (startedAt < cutoff && isValidBackgroundTaskId(taskId)) continue;
    records.push({
      threadId,
      taskId,
      taskType,
      description,
      parentToolCallId,
      startedAt,
      ...(typeof entry["transcriptPath"] === "string" ? { transcriptPath: entry["transcriptPath"] } : {}),
      ...(typeof entry["outputFile"] === "string" ? { outputFile: entry["outputFile"] } : {}),
    });
  }
  return records;
}

function writeTaskState(path: string, tasks: PersistedBackgroundTask[]): boolean {
  const temp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, `${JSON.stringify({ version: 1, tasks })}\n`, "utf8");
    renameSync(temp, path);
    return true;
  } catch {
    try {
      unlinkSync(temp);
    } catch {}
    return false;
  }
}

export function createBackgroundTaskTracker(options: {
  pollIntervalMs?: number;
  onAsyncDeltas?: (threadId: string, deltas: BackgroundTaskDelta[]) => void;
  persistPath?: string;
  taskStateMaxAgeMs?: number;
  maxTranscriptReadBytes?: number;
} = {}) {
  const threads = new Map<string, Map<string, BackgroundTask>>();
  const pending = new Map<string, RecordedToolEvent[]>();
  const threadTools = new Map<string, Map<string, RecordedToolEvent>>();
  const streamBuffers = new Map<string, string>();
  const watchers = new Map<string, Map<string, { offset: number; partial: string; decoder: StringDecoder }>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  const interval = options.pollIntervalMs ?? 500;
  const persistPath = options.persistPath || undefined;
  const maxAge = options.taskStateMaxAgeMs ?? DEFAULT_TASK_STATE_MAX_AGE_MS;
  const maxReadBytes = Math.max(1024, options.maxTranscriptReadBytes ?? DEFAULT_MAX_TRANSCRIPT_READ_BYTES);
  const taskKey = (task: Pick<BackgroundTask, "taskType" | "taskId">) =>
    `${task.taskType === "local_subagent" ? "subagent" : "task"}:${task.taskId}`;

  const silentTurns = new Map<string, { agentText: boolean; emptyFailedCommand: boolean; streak: number }>();
  function silentState(thread: string) {
    let st = silentTurns.get(thread);
    if (!st) {
      st = { agentText: false, emptyFailedCommand: false, streak: 0 };
      silentTurns.set(thread, st);
    }
    return st;
  }

  function silentTurnMessage(streak: number): string {
    if (streak >= SILENT_TURN_ESCALATION_THRESHOLD) {
      return `Выполнение команд в этой сессии сломано: ${streak} хода подряд завершились без ответа агента после ошибки команды с пустым выводом. Перезагрузите тред или хост.`;
    }
    return "Агент Antigravity завершил ход без ответа после сбоя команды с пустым выводом. Если ошибка повторится — перезагрузите тред.";
  }

  function silentTurnInjection(text: string): SilentTurnInjectionDelta[] {
    return [
      { kind: "item.textDelta", key: { channel: "assistant" }, channel: "agentMessage", text },
      { kind: "item.textClose", key: { channel: "assistant" }, channel: "agentMessage", text },
    ];
  }

  function handleTurnBoundary(thread: string, status: unknown): string | null {
    const st = silentState(thread);
    const silent = !st.agentText && st.emptyFailedCommand;
    let message: string | null = null;
    if (status === "completed" && silent) {
      st.streak += 1;
      message = silentTurnMessage(st.streak);
    } else if (!silent) {
      st.streak = 0;
    }
    st.agentText = false;
    st.emptyFailedCommand = false;
    return message;
  }

  function buildDelta(
    task: BackgroundTask,
    status?: BackgroundTaskDelta["status"],
    taskStatus?: string,
    summary?: string,
  ): BackgroundTaskDelta {
    const isAgent = task.taskType === "local_subagent";
    return {
      kind: status ? "item.close" : "item.open",
      ...(status ? { status } : { attach: "currentOrLast" as const }),
      key: {
        providerItemId: taskKey(task),
        ...(task.parentToolCallId ? { parentRef: task.parentToolCallId } : {}),
      },
      item: {
        type: "backgroundTask",
        familyId: task.taskId,
        taskType: task.taskType,
        description: task.description,
        status: status ?? "pending",
        taskStatus: taskStatus ?? "running",
        skipTranscript: false,
        foreground: false,
        ...(task.outputFile ? { outputFile: task.outputFile } : {}),
        ...(summary ? { summary } : {}),
      },
      presentation: {
        label: {
          pending: isAgent ? "Фоновый субагент работает" : "Фоновая команда выполняется",
          completed: isAgent ? "Фоновый субагент завершил работу" : "Фоновая команда завершена",
        },
        icon: { glyph: isAgent ? "Bot" : "Terminal" },
        title: task.description,
      },
    };
  }

  const toRecord = (thread: string, task: BackgroundTask): PersistedBackgroundTask => ({
    threadId: thread,
    taskId: task.taskId,
    taskType: task.taskType,
    description: task.description,
    parentToolCallId: task.parentToolCallId,
    startedAt: task.startedAt ?? Date.now(),
    ...(task.transcriptPath ? { transcriptPath: task.transcriptPath } : {}),
    ...(task.outputFile ? { outputFile: task.outputFile } : {}),
  });

  const recordKey = (r: PersistedBackgroundTask) => JSON.stringify([r.threadId, taskKey(r)]);
  const initialRecords = new Map<string, PersistedBackgroundTask>();
  if (persistPath) {
    for (const r of readTaskState(persistPath, maxAge)) {
      initialRecords.set(recordKey(r), r);
    }
  }

  function persistTasks(thread: string, changedTasks: BackgroundTask[], remove: boolean) {
    if (!persistPath || !changedTasks.length) return;
    const records = new Map(readTaskState(persistPath, maxAge).map((r) => [recordKey(r), r]));
    for (const task of changedTasks) {
      const rec = toRecord(thread, task);
      const key = recordKey(rec);
      initialRecords.delete(key);
      if (remove) records.delete(key);
      else records.set(key, rec);
    }
    writeTaskState(persistPath, [...records.values()]);
  }

  function reconcilePersisted(thread: string): BackgroundTaskDelta[] {
    if (!persistPath) return [];
    const active = threads.get(thread);
    const toClose = readTaskState(persistPath, maxAge).filter(
      (r) => r.threadId === thread && !active?.has(taskKey(r)) && initialRecords.has(recordKey(r)),
    );
    if (!toClose.length) return [];
    const deltas = toClose.map((r) =>
      buildDelta(
        {
          taskId: r.taskId,
          taskType: r.taskType,
          description: r.description,
          parentToolCallId: r.parentToolCallId,
          ...(r.transcriptPath ? { transcriptPath: r.transcriptPath } : {}),
          ...(r.outputFile ? { outputFile: r.outputFile } : {}),
        },
        "interrupted",
        "stopped",
      ),
    );
    persistTasks(thread, toClose, true);
    return deltas;
  }

  function syncPolling() {
    for (const [thread, paths] of watchers) {
      for (const path of paths.keys()) {
        if (![...(threads.get(thread)?.values() ?? [])].some((t) => t.transcriptPath === path)) {
          paths.delete(path);
        }
      }
      if (!paths.size) watchers.delete(thread);
    }
    if (!watchers.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function settle(
    thread: string,
    id: string,
    status: NonNullable<BackgroundTaskDelta["status"]>,
    taskStatus: string,
    summary?: string,
    type?: BackgroundTask["taskType"],
  ): BackgroundTaskDelta[] {
    const tasks = threads.get(thread);
    const removed: BackgroundTask[] = [];
    const results: BackgroundTaskDelta[] = [];
    for (const [key, task] of tasks ?? []) {
      if (
        (task.taskId === id || task.taskId.endsWith(`/${id}`) || id.endsWith(`/${task.taskId}`)) &&
        (!type || task.taskType === type)
      ) {
        tasks!.delete(key);
        removed.push(task);
        results.push(buildDelta(task, status, taskStatus, summary));
      }
    }
    if (!tasks?.size) threads.delete(thread);
    syncPolling();
    if (removed.length) persistTasks(thread, removed, true);
    return results;
  }

  function inspectTextForCompletions(thread: string, text: string): BackgroundTaskDelta[] {
    return parseTaskAnnouncements(text).flatMap(({ id, type, status, summary }) =>
      settle(thread, id, status, status === "interrupted" ? "killed" : status, summary, type),
    );
  }

  function poll() {
    for (const [thread, paths] of watchers) {
      for (const [path, state] of paths) {
        let fd: number | undefined;
        let text = "";
        try {
          fd = openSync(path, "r");
          const size = fstatSync(fd).size;
          if (size < state.offset) {
            state.offset = 0;
            state.partial = "";
            state.decoder = new StringDecoder("utf8");
          }
          for (let chunk = 0; chunk < MAX_TRANSCRIPT_CHUNKS_PER_POLL && size > state.offset; chunk += 1) {
            const toRead = Math.min(size - state.offset, maxReadBytes);
            const buffer = Buffer.allocUnsafe(toRead);
            const count = readSync(fd, buffer, 0, toRead, state.offset);
            if (count <= 0) break;
            state.offset += count;
            const appended = state.partial + state.decoder.write(buffer.subarray(0, count));
            const end = appended.lastIndexOf("\n");
            state.partial = boundTranscriptLine(appended.slice(end + 1));
            if (end !== -1) text += appended.slice(0, end + 1);
          }
        } catch {
          // транскрипт может ещё не существовать
        } finally {
          if (fd !== undefined) {
            try {
              closeSync(fd);
            } catch {}
          }
        }
        if (text) {
          const deltas = text.split("\n").flatMap((line) => {
            const bounded = boundTranscriptLine(line);
            let message: string;
            try {
              const record: unknown = JSON.parse(bounded);
              if (typeof record === "string") {
                message = record;
              } else if (isRecord(record)) {
                const isToolOutput = ["type", "role", "source"].some((field) => {
                  const val = record[field];
                  return typeof val === "string" && /^(?:tool|command)(?:$|[_./-])/i.test(val);
                });
                if (isToolOutput) return [];
                message = extractToolOutputText({
                  toolCallId: "",
                  content: [record["text"], record["content"], record["message"]],
                });
              } else {
                return [];
              }
            } catch {
              message = bounded;
            }
            return inspectTextForCompletions(thread, message);
          });
          if (deltas.length) options.onAsyncDeltas?.(thread, deltas);
        }
      }
    }
  }

  function getActiveTasks(thread: string): ReadonlyArray<BackgroundTask> {
    return [...(threads.get(thread)?.values() ?? [])].map((t) => ({ ...t }));
  }

  function registerTask(thread: string, task: BackgroundTask): BackgroundTaskDelta[] {
    if (!isValidBackgroundTaskId(task.taskId)) return [];
    const tasks = threads.get(thread) ?? new Map<string, BackgroundTask>();
    if (tasks.has(taskKey(task))) return [];
    tasks.set(taskKey(task), task);
    threads.set(thread, tasks);
    persistTasks(thread, [task], false);
    if (task.transcriptPath && interval > 0) {
      const paths = watchers.get(thread) ?? new Map();
      if (!paths.has(task.transcriptPath)) {
        let offset = 0;
        try {
          offset = statSync(task.transcriptPath).size;
        } catch {}
        paths.set(task.transcriptPath, { offset, partial: "", decoder: new StringDecoder("utf8") });
      }
      watchers.set(thread, paths);
      if (!timer) {
        timer = setInterval(poll, interval);
        timer.unref();
      }
    }
    return [buildDelta(task)];
  }

  function handleToolEventForThread(thread: string, event: RecordedToolEvent): BackgroundTaskDelta[] {
    if (disposed) return [];
    if (event.status === "failed") {
      const inferred = inferAntigravityToolName(event as unknown as AcpToolCallUpdateEvent);
      const name = inferred ?? firstNonEmpty(event.name, event.title, event.kind);
      if (name === "run_command" && !extractToolOutputText(event).trim()) {
        silentState(thread).emptyFailedCommand = true;
      }
    }
    if (event.status !== "completed") return [];
    const input = event.rawInput ?? {};
    const inferred = inferAntigravityToolName(event as unknown as AcpToolCallUpdateEvent);
    const name =
      inferred && /^(run_command|schedule|invoke_subagent|manage_task|manage_subagents)$/.test(inferred)
        ? inferred
        : "";
    if (!name) return [];

    const isCmd = name === "run_command" || name === "schedule";
    const text = isCmd ? commandOutputText(event) : extractToolOutputText(event);
    const action = String(input["Action"] ?? "").toLowerCase();
    const results: BackgroundTaskDelta[] = [];

    if (name === "manage_task") {
      const id = firstNonEmpty(input["TaskId"]);
      if (action === "kill" && id) return settle(thread, id, "interrupted", "killed", text, "local_bash");
      if (action === "status" && id) {
        const st = classifyManageTaskStatus(text, event.rawOutput);
        if (st) return settle(thread, id, st, st === "interrupted" ? "killed" : st, text, "local_bash");
      }
      if (action === "list" && /No running tasks|\| Start Time \| Task ID \| Tool \| Description \|/i.test(text)) {
        for (const task of getActiveTasks(thread)) {
          const present =
            containsTaskToken(text, task.taskId) || containsTaskToken(text, task.taskId.split("/").pop()!);
          if (task.taskType === "local_bash" && !task.orphan && !present) {
            results.push(...settle(thread, task.taskId, "completed", "completed", text, task.taskType));
          }
        }
      }
      return results;
    }

    if (name === "manage_subagents") {
      const isFinished = parseSubagentList(event.rawOutput, text);
      for (const task of getActiveTasks(thread)) {
        if (task.taskType !== "local_subagent") continue;
        const kill =
          action === "kill_all" ||
          (action === "kill" &&
            Array.isArray(input["ConversationIds"]) &&
            input["ConversationIds"].includes(task.taskId));
        if (kill || (action === "list" && isFinished(task.taskId))) {
          results.push(
            ...settle(
              thread,
              task.taskId,
              kill ? "interrupted" : "completed",
              kill ? "killed" : "completed",
              text,
              task.taskType,
            ),
          );
        }
      }
      return results;
    }

    const isAgent = name === "invoke_subagent";
    const parsedCmd = isCmd ? parseBackgroundCommandOutput(event, text) : null;
    const id = isAgent ? subagentConversationId(event.rawOutput, text) : parsedCmd?.taskId;
    if (!id) return results;

    const cleanTitle = /^(run_command|schedule|invoke_subagent)$/.test(event.title ?? "") ? "" : event.title;
    const outputFile = parsedCmd?.outputFile ?? "";
    const task: BackgroundTask = {
      taskId: id,
      taskType: isAgent ? "local_subagent" : "local_bash",
      parentToolCallId: event.toolCallId,
      description: isAgent
        ? firstNonEmpty(input["Role"], input["TypeName"], cleanTitle, id)
        : firstNonEmpty(
            input["toolSummary"],
            parsedCmd?.description,
            input["CommandLine"],
            input["command"],
            input["Prompt"],
            cleanTitle,
            id,
          ),
      ...(outputFile
        ? { outputFile, transcriptPath: deriveTranscriptPathFromLogFile(outputFile) ?? undefined }
        : {}),
      startedAt: Date.now(),
    };
    return [...results, ...registerTask(thread, task)];
  }

  function registerOrphanCommand(thread: string, event: RecordedToolEvent): BackgroundTaskDelta[] {
    const name = inferAntigravityToolName(event as unknown as AcpToolCallUpdateEvent);
    if (name !== "run_command") return [];
    const input = event.rawInput ?? {};
    return registerTask(thread, {
      taskId: event.toolCallId,
      taskType: "local_bash",
      parentToolCallId: event.toolCallId,
      description: firstNonEmpty(
        input["toolSummary"],
        input["CommandLine"],
        input["command"],
        event.title,
        event.toolCallId,
      ),
      startedAt: Date.now(),
      orphan: true,
    });
  }

  function settleOrphanCommand(thread: string, event: RecordedToolEvent): BackgroundTaskDelta[] {
    const task = threads.get(thread)?.get(taskKey({ taskType: "local_bash", taskId: event.toolCallId }));
    if (!task?.orphan || !TERMINAL_TOOL_STATUS.test(event.status ?? "")) return [];
    const rawText = extractEventOutputText({ rawOutput: event.rawOutput });
    const contentText = extractEventOutputText({ content: event.content });
    const rawRes = parseAntigravityCommandOutput(rawText);
    const contentRes = parseAntigravityCommandOutput(contentText);
    const code = structuredCommandExitCode(event.rawOutput) ?? rawRes.exitCode ?? contentRes.exitCode;
    const killed =
      /cancel/i.test(event.status ?? "") || CLI_CANCELLATION.test(rawText) || CLI_CANCELLATION.test(contentText);
    const failed = code !== null ? code !== 0 : event.status === "failed";
    const summary = (rawRes.cleanOutput.trim() || contentRes.cleanOutput.trim()).slice(0, MAX_ORPHAN_SUMMARY_CHARS);
    return settle(
      thread,
      task.taskId,
      killed ? "interrupted" : failed ? "failed" : "completed",
      killed ? "killed" : failed ? "failed" : "completed",
      summary || undefined,
      "local_bash",
    );
  }

  function clearThread(thread: string, emitCloseDeltas = false): BackgroundTaskDelta[] {
    const active = getActiveTasks(thread);
    const results = emitCloseDeltas ? active.map((t) => buildDelta(t, "interrupted", "stopped")) : [];
    threads.delete(thread);
    threadTools.delete(thread);
    streamBuffers.delete(thread);
    silentTurns.delete(thread);
    syncPolling();
    const recovered = [...initialRecords.values()].filter((r) => r.threadId === thread);
    persistTasks(thread, [...recovered, ...active], true);
    return results;
  }

  return {
    recordToolEvent(event: RecordedToolEvent) {
      if (disposed) return;
      if (!pending.has(event.toolCallId) && pending.size >= MAX_PENDING_TOOL_EVENTS) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
      const queue = pending.get(event.toolCallId) ?? [];
      if (queue.length >= MAX_PENDING_EVENTS_PER_TOOL) queue.shift();
      queue.push(event);
      pending.set(event.toolCallId, queue);
    },

    handleInboundRequest(request: unknown): BackgroundTaskDelta[] {
      if (!isRecord(request) || !isRecord(request["params"])) return [];
      const thread = request["params"]["threadId"];
      if (typeof thread !== "string") return [];
      const method = typeof request["method"] === "string" ? request["method"] : "";
      if (method === "thread/stop" || method === "thread/discard") {
        return [...reconcilePersisted(thread), ...clearThread(thread, true)];
      }
      if (method === "thread/resume" || method === "turn/start" || method === "thread/compact") {
        return reconcilePersisted(thread);
      }
      return [];
    },

    processStdoutMessage(message: Record<string, unknown>): boolean {
      const params = isRecord(message["params"]) ? message["params"] : null;
      if (
        message["method"] !== "thread/delta" ||
        typeof params?.["threadId"] !== "string" ||
        !Array.isArray(params["deltas"])
      ) {
        return false;
      }
      const threadId = params["threadId"];
      const deltas = params["deltas"] as Record<string, unknown>[];
      const extra: BackgroundTaskDelta[] = [];
      const ordered: unknown[] = [];
      let boundarySeen = false;
      const warned = deltas.some((d) => isRecord(d) && d["kind"] === "provider.warning");

      for (const entry of deltas) {
        if (!isRecord(entry)) {
          ordered.push(entry);
          continue;
        }
        const noTurnFallback = isRecord(entry["noTurnFallback"]) ? entry["noTurnFallback"] : null;
        const rawFallback = isRecord(noTurnFallback?.["raw"]) ? noTurnFallback["raw"] : null;
        const rawParams = isRecord(rawFallback?.["params"]) ? rawFallback["params"] : null;
        const update = isRecord(rawParams?.["update"]) ? rawParams["update"] : null;
        const entryKey = isRecord(entry["key"]) ? entry["key"] : null;
        const id =
          typeof entryKey?.["providerItemId"] === "string"
            ? entryKey["providerItemId"]
            : typeof update?.["toolCallId"] === "string"
              ? update["toolCallId"]
              : undefined;

        if (id) {
          const queue = pending.get(id);
          const queued = queue?.shift();
          if (!queue?.length) pending.delete(id);
          const ev = update ? ({ ...update, toolCallId: id } as RecordedToolEvent) : queued;
          const tools = threadTools.get(threadId) ?? new Map<string, RecordedToolEvent>();
          const known = tools.get(id);
          const merged = ev ? mergeToolEvent(known, ev) : known;
          if (ev && merged) {
            if (!tools.has(id) && tools.size >= MAX_RETAINED_TOOLS_PER_THREAD) {
              const firstKey = tools.keys().next().value;
              if (firstKey !== undefined) tools.delete(firstKey);
            }
            tools.set(id, merged);
            threadTools.set(threadId, tools);
          }
          if (
            !warned &&
            merged &&
            entry["kind"] === "item.close" &&
            !noTurnFallback &&
            entry["status"] === "completed" &&
            !TERMINAL_TOOL_STATUS.test(merged.status ?? "")
          ) {
            extra.push(...registerOrphanCommand(threadId, merged));
          } else if (ev && merged && (TERMINAL_TOOL_STATUS.test(merged.status ?? "") || entry["kind"] === "item.close")) {
            extra.push(...settleOrphanCommand(threadId, merged));
            extra.push(...handleToolEventForThread(threadId, merged));
            tools.set(id, {
              toolCallId: merged.toolCallId,
              ...(merged.title !== undefined ? { title: merged.title } : {}),
              ...(merged.name !== undefined ? { name: merged.name } : {}),
              ...(merged.kind !== undefined ? { kind: merged.kind } : {}),
              ...(merged.status !== undefined ? { status: merged.status } : {}),
              ...(merged.rawInput !== undefined ? { rawInput: merged.rawInput } : {}),
            });
          }
        }

        const item = isRecord(entry["item"]) ? entry["item"] : null;
        const commandOutput = item?.["type"] === "command" || entry["kind"] === "command.outputSnapshot";
        if (entry["kind"] === "item.textDelta" && typeof entry["text"] === "string") {
          const combined = (streamBuffers.get(threadId) ?? "") + entry["text"];
          streamBuffers.set(
            threadId,
            combined.length > MAX_STREAM_BUFFER_CHARS ? combined.slice(-MAX_STREAM_BUFFER_CHARS) : combined,
          );
          if (
            entry["text"].trim() &&
            entry["channel"] !== "reasoningText" &&
            entry["channel"] !== "reasoningSummary"
          ) {
            silentState(threadId).agentText = true;
          }
        } else if (!commandOutput && typeof entry["text"] === "string") {
          extra.push(...inspectTextForCompletions(threadId, entry["text"]));
        }

        if (entry["kind"] === "item.textClose" || entry["kind"] === "turn.boundary") {
          const buffered = streamBuffers.get(threadId);
          streamBuffers.delete(threadId);
          if (buffered) extra.push(...inspectTextForCompletions(threadId, buffered));
        }

        if (
          entry["kind"] === "item.textClose" &&
          typeof entry["text"] === "string" &&
          entry["text"].trim() &&
          entry["channel"] !== "reasoningText" &&
          entry["channel"] !== "reasoningSummary"
        ) {
          silentState(threadId).agentText = true;
        }
        if (
          entry["kind"] === "item.open" &&
          item?.["type"] === "agentMessage" &&
          typeof item["text"] === "string" &&
          item["text"].trim()
        ) {
          silentState(threadId).agentText = true;
        }
        if (
          entry["kind"] === "item.close" &&
          entry["status"] === "failed" &&
          (item?.["type"] === "command" || entryKey?.["channel"] === "command")
        ) {
          const outputs = [item?.["aggregatedOutput"], entry["aggregatedOutput"], entry["resultText"]];
          if (outputs.every((v) => v == null || (typeof v === "string" && v.trim() === ""))) {
            silentState(threadId).emptyFailedCommand = true;
          }
        }
        if (entry["kind"] === "turn.boundary" && !boundarySeen) {
          boundarySeen = true;
          const injectedText = handleTurnBoundary(threadId, entry["status"]);
          if (typeof injectedText === "string") ordered.push(...silentTurnInjection(injectedText));
        }
        ordered.push(entry);
        if (commandOutput) continue;
        for (const text of [
          entry["resultText"],
          entry["aggregatedOutput"],
          entry["message"],
          item?.["output"],
          item?.["text"],
        ]) {
          if (typeof text === "string") extra.push(...inspectTextForCompletions(threadId, text));
        }
      }

      ordered.push(...extra);
      if (ordered.length === deltas.length) return false;
      params["deltas"] = ordered;
      return true;
    },

    getActiveTasks,
    clearThread,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      threads.clear();
      pending.clear();
      initialRecords.clear();
      threadTools.clear();
      streamBuffers.clear();
      silentTurns.clear();
      watchers.clear();
    },
  };
}
