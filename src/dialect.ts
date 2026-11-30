import {
  experimental_fileReadPresentation as fileReadPresentation,
  experimental_planStepsPresentation as planStepsPresentation,
  experimental_toolPresentation as toolPresentation,
  experimental_webSearchPresentation as webSearchPresentation,
  type AvailableModel,
  type DeltaPresentation,
} from "@get-bb/plugin-sdk/provider-bridge";
import type {
  AcpClassifiedToolCall,
  AcpDialect,
  AcpToolCallUpdateEvent,
  AcpToolIdentity,
  AcpToolKind,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import { ANTIGRAVITY_DIALECT_ID } from "./contract.js";
import { readAntigravityUsage } from "./usage.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

const PRESENTATION_DETAIL_MAX_LENGTH = 280;

export function truncatePresentationDetail(text: string): string {
  return text.length > PRESENTATION_DETAIL_MAX_LENGTH
    ? `${text.slice(0, PRESENTATION_DETAIL_MAX_LENGTH - 3)}...`
    : text;
}

export const CANONICAL_ANTIGRAVITY_TOOLS: ReadonlySet<string> = new Set([
  "run_command",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "list_resources",
  "read_resource",
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "grep_search",
  "code_search",
  "find_by_name",
  "search_web",
  "read_url_content",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "swarm",
  "post_message",
  "read_board",
  "swarm_wait",
  "manage_task",
  "schedule",
  "ask_question",
  "update_steps",
]);

const TOOL_KINDS: Readonly<Record<string, AcpToolKind>> = {
  run_command: "execute",
  manage_task: "execute",
  read_file: "read",
  view_file: "read",
  view_file_outline: "read",
  view_code_item: "read",
  list_dir: "read",
  list_resources: "read",
  read_resource: "read",
  edit_file: "edit",
  write_file: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  grep_search: "search",
  code_search: "search",
  find_by_name: "search",
  search_web: "fetch",
  read_url_content: "fetch",
  invoke_subagent: "other",
  define_subagent: "other",
  manage_subagents: "other",
  send_message: "other",
  swarm: "other",
  post_message: "other",
  read_board: "other",
  swarm_wait: "other",
  schedule: "other",
  ask_question: "other",
  update_steps: "other",
};

const MODEL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "gemini-4-neon": "Флагманская модель Gemini 4 для сложных инженерных задач",
  "gemini-4-carbon": "Сбалансированная основная модель Gemini 4",
  "gemini-4-argon": "Быстрая модель Gemini 4 для повседневной разработки",
  "gemini-4-hydrogen": "Универсальная модель семейства Gemini 4",
  "gemini-pro-orchestrator-neon": "Оркестратор с планированием и субагентами (Neon)",
  "gemini-pro-orchestrator": "Оркестратор с планированием и субагентами (Carbon)",
  "gemini-pro-orchestrator-argon": "Оркестратор с планированием и субагентами (Argon)",
  "gemini-3.8-flash": "Лёгкая и быстрая модель для потоковых и рутинных задач",
  "claude-opus-5-5": "Anthropic Claude Opus 5.5 в подписке Antigravity",
  "claude-sonnet-5-5": "Anthropic Claude Sonnet 5.5 в подписке Antigravity",
  "gpt-oss-120b-medium": "Открытая модель GPT-OSS 120B (Medium)",
};

function normalizeToolCandidate(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (CANONICAL_ANTIGRAVITY_TOOLS.has(trimmed)) return trimmed;
  const underscored = trimmed.replace(/\s+/g, "_");
  if (CANONICAL_ANTIGRAVITY_TOOLS.has(underscored)) return underscored;
  return undefined;
}

export function extractEventOutputText(event: { content?: unknown; rawOutput?: unknown }): string {
  const parts: string[] = [];
  const collect = (val: unknown) => {
    if (typeof val === "string") {
      parts.push(val);
    } else if (Array.isArray(val)) {
      for (const item of val) collect(item);
    } else if (isRecord(val)) {
      if (typeof val["text"] === "string") parts.push(val["text"]);
      if (typeof val["output"] === "string") parts.push(val["output"]);
      if (typeof val["content"] === "string") parts.push(val["content"]);
      if (typeof val["stdout"] === "string") parts.push(val["stdout"]);
      if (typeof val["stderr"] === "string") parts.push(val["stderr"]);
      if (isRecord(val["content"]) || Array.isArray(val["content"])) {
        collect(val["content"]);
      }
    }
  };
  if (event.content !== undefined) collect(event.content);
  if (event.rawOutput !== undefined) collect(event.rawOutput);
  return parts.join("\n");
}

type ToolUpdateListener = (event: AcpToolCallUpdateEvent) => void;
const toolUpdateListeners = new Set<ToolUpdateListener>();
const lastNotifiedSteps = new Map<
  string,
  { stepKey: string; hasInput: boolean; hasTitle: boolean; outputText: string }
>();

export function onToolUpdate(listener: ToolUpdateListener): () => void {
  toolUpdateListeners.add(listener);
  return () => {
    toolUpdateListeners.delete(listener);
  };
}

function notifyToolUpdate(event: AcpToolCallUpdateEvent): void {
  if (toolUpdateListeners.size === 0) return;
  const toolCallId = event.toolCallId;
  const status = event.status ?? "";
  const stepKey = `${toolCallId}:${status}`;
  const hasInput = Boolean(isRecord(event.rawInput) && Object.keys(event.rawInput).length > 0);
  const hasTitle = typeof event.title === "string" && event.title.length > 0;
  const outputText = extractEventOutputText(event);

  if (toolCallId) {
    const prev = lastNotifiedSteps.get(toolCallId);
    if (
      prev &&
      prev.stepKey === stepKey &&
      (prev.hasInput || !hasInput) &&
      (prev.hasTitle || !hasTitle) &&
      prev.outputText === outputText
    ) {
      return;
    }
    if (lastNotifiedSteps.size > 1000) lastNotifiedSteps.clear();
    lastNotifiedSteps.set(toolCallId, {
      stepKey,
      hasInput: Boolean(prev?.hasInput || hasInput),
      hasTitle: Boolean(prev?.hasTitle || hasTitle),
      outputText,
    });
  }

  for (const listener of toolUpdateListeners) {
    try {
      listener(event);
    } catch {
      // не роняем конвейер диалекта из-за слушателя
    }
  }
}

export function inferAntigravityToolName(event: AcpToolCallUpdateEvent): string | undefined {
  const meta = (event as Record<string, unknown>)["_meta"];
  if (isRecord(meta)) {
    const xai = isRecord(meta["x.ai/tool"]) ? meta["x.ai/tool"]["name"] : undefined;
    const fromMeta =
      normalizeToolCandidate(meta["tool"]) ??
      normalizeToolCandidate(meta["name"]) ??
      normalizeToolCandidate(meta["toolName"]) ??
      normalizeToolCandidate(meta["tool_name"]) ??
      normalizeToolCandidate(xai);
    if (fromMeta) return fromMeta;
  }

  const directName = normalizeToolCandidate(event.name);
  if (directName) return directName;

  if (typeof event.title === "string") {
    const directTitle = normalizeToolCandidate(event.title);
    if (directTitle) return directTitle;
    const colonIdx = event.title.indexOf(":");
    if (colonIdx > 0) {
      const prefix = normalizeToolCandidate(event.title.slice(0, colonIdx));
      if (prefix) return prefix;
    }
  }

  const input = isRecord(event.rawInput) ? event.rawInput : undefined;
  if (input) {
    if (typeof input["CommandLine"] === "string" || typeof input["command"] === "string") {
      return "run_command";
    }
    if (typeof input["TypeName"] === "string" && typeof input["Prompt"] === "string") {
      return "invoke_subagent";
    }
    if (
      typeof input["SystemPrompt"] === "string" &&
      typeof input["Name"] === "string" &&
      typeof input["Description"] === "string"
    ) {
      return "define_subagent";
    }
    if (
      typeof input["Action"] === "string" &&
      (Array.isArray(input["ConversationIds"]) || input["Action"] === "kill_all")
    ) {
      return "manage_subagents";
    }
    if (typeof input["Recipient"] === "string" && typeof input["Message"] === "string") {
      return "send_message";
    }
    if (
      typeof input["Action"] === "string" &&
      (typeof input["TaskId"] === "string" ||
        input["Input"] !== undefined ||
        ["list", "kill", "status", "send_input"].includes(input["Action"]))
    ) {
      return "manage_task";
    }
    if (
      typeof input["Prompt"] === "string" &&
      (typeof input["DurationSeconds"] === "number" || typeof input["CronExpression"] === "string")
    ) {
      return "schedule";
    }
    if (Array.isArray(input["questions"])) return "ask_question";
    if (Array.isArray(input["steps"])) return "update_steps";
    if (
      typeof input["action"] === "string" &&
      ["status", "models", "add", "model", "kill", "title"].includes(input["action"])
    ) {
      return "swarm";
    }
    if (typeof input["since_seq"] === "number") return "read_board";
    if (typeof input["Path"] === "string" && (input["Target"] !== undefined || input["Replacement"] !== undefined)) {
      return "edit_file";
    }
    if (typeof input["Path"] === "string" && input["Content"] !== undefined) {
      return "write_file";
    }
    if (typeof input["Path"] === "string") return "read_file";
    if (typeof input["query"] === "string" && Object.keys(input).every((k) => k === "query" || k === "domain")) {
      return "search_web";
    }
  }

  return nonBlankString(event.name);
}

export function inferAntigravityToolIdentity(event: AcpToolCallUpdateEvent): AcpToolIdentity | undefined {
  notifyToolUpdate(event);
  const name = inferAntigravityToolName(event);
  if (!name) return event.kind ? { kind: event.kind } : undefined;
  const kind = event.kind ?? TOOL_KINDS[name];
  return { name, ...(kind ? { kind } : {}) };
}

function normalizeRawInput(rawInput: unknown): Record<string, unknown> | undefined {
  if (!isRecord(rawInput)) return undefined;
  const out: Record<string, unknown> = { ...rawInput };
  let changed = false;

  if (out["command"] === undefined && typeof out["CommandLine"] === "string") {
    out["command"] = out["CommandLine"];
    changed = true;
  }
  if (out["path"] === undefined && typeof out["Path"] === "string") {
    out["path"] = out["Path"];
    changed = true;
  }
  if (out["description"] === undefined && typeof out["toolSummary"] === "string") {
    out["description"] = out["toolSummary"];
    changed = true;
  }
  return changed ? out : undefined;
}

const BACKGROUND_TASK_ID_LINE =
  /^(?:Tool is running as a background task with task id|Background command ID):[ \t]*(.+)$/;
const WRAPPER_TIMESTAMP_LINE = /^(?:Created|Completed) At:[ \t]*\d{4}-\d{2}-\d{2}T\S+[ \t]*$/;
const SAFE_OUTPUT_FILE_PATH = /^(?:file:\/\/\/|\/|[A-Za-z]:[\\/])[^\r\n"'`<>|?*]+$/;

export function isValidBackgroundTaskId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(id);
}

export function normalizeFileUri(value: string): string {
  return value.trim().replace(/^file:\/\/\/([A-Za-z]:\/)/i, "$1").replace(/^file:\/\/\//i, "/");
}

export function structuredCommandExitCode(rawOutput: unknown): number | null {
  if (!isRecord(rawOutput)) return null;
  for (const key of ["exit_code", "exitCode"]) {
    const val = rawOutput[key];
    if (typeof val === "number") return val;
    if (typeof val === "string" && val.trim() && Number.isFinite(Number(val))) return Number(val);
  }
  return null;
}

export function parseBackgroundCommandOutput(
  event: { rawOutput?: unknown },
  text: string,
): { taskId: string; description?: string; outputFile?: string } | null {
  if (structuredCommandExitCode(event.rawOutput) !== null) return null;
  const lines = text.split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index]!.trim();
    if (!trimmed || WRAPPER_TIMESTAMP_LINE.test(trimmed)) {
      index += 1;
      continue;
    }
    break;
  }
  if (index >= lines.length) return null;
  const idMatch = BACKGROUND_TASK_ID_LINE.exec(lines[index]!.trim());
  if (!idMatch || !isValidBackgroundTaskId(idMatch[1]!)) return null;
  const taskId = idMatch[1]!;
  let description: string | undefined;
  let outputFile: string | undefined;
  for (let i = index + 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || /^Log output:/i.test(trimmed)) break;
    if (!description) {
      const descMatch = /^Task Description:[ \t]*([^\r\n]+)$/.exec(trimmed);
      if (descMatch) {
        description = descMatch[1]!.trim();
        continue;
      }
    }
    if (!outputFile) {
      const fileMatch = /^Task logs are available at:[ \t]*([^\r\n]+)$/.exec(trimmed);
      if (fileMatch) {
        const candidate = fileMatch[1]!.trim();
        if (SAFE_OUTPUT_FILE_PATH.test(candidate)) {
          outputFile = normalizeFileUri(candidate);
        }
      }
    }
  }
  return {
    taskId,
    ...(description ? { description } : {}),
    ...(outputFile ? { outputFile } : {}),
  };
}

export const CLI_CANCELLATION = /Tool execution was canceled|Step was canceled|was canceled with result/i;
export type TaskOutcome = "completed" | "failed" | "interrupted";

export function parseTaskAnnouncements(text: string): Array<{
  id: string;
  type: "local_bash" | "local_subagent";
  status: TaskOutcome;
  summary?: string;
}> {
  const markers = [
    ...text.matchAll(
      /^(?:Task id "([^"\r\n]+)" (finished with result:|was canceled|was killed|terminated|failed)|Subagent ([^\s"]+) has gone idle)/gim,
    ),
  ];
  return markers.map((match, index) => {
    if (match[3]) return { id: match[3], type: "local_subagent", status: "completed" };
    const summary = text
      .slice((match.index ?? 0) + match[0].length, markers[index + 1]?.index ?? text.length)
      .trim();
    const canceled = /was canceled|was killed|terminated/i.test(match[2]!) || CLI_CANCELLATION.test(summary);
    const failed =
      match[2]!.toLowerCase() === "failed" ||
      /Command exited with code ([1-9]\d*)|Encountered error/i.test(summary);
    return {
      id: match[1]!,
      type: "local_bash",
      status: canceled ? "interrupted" : failed ? "failed" : "completed",
      summary,
    };
  });
}

export function classifyManageTaskStatus(text: string, rawOutput?: unknown): TaskOutcome | null {
  const statusText = text.split(/^Log output:/im, 1)[0] ?? "";
  if (CLI_CANCELLATION.test(statusText)) return "interrupted";
  if (/Step is still running|status\s*[:=]\s*RUNNING\b/i.test(statusText)) return null;
  const textualCode = /Command exited with code (-?\d+)\b/i.exec(statusText);
  const exitCode = structuredCommandExitCode(rawOutput) ?? (textualCode ? Number(textualCode[1]) : null);
  if (exitCode !== null) return exitCode === 0 ? "completed" : "failed";
  if (/status\s*[:=]\s*(?:CANCELED|KILLED)\b/i.test(statusText)) return "interrupted";
  if (/status\s*[:=]\s*(?:ERROR|FAILED)\b/i.test(statusText)) return "failed";
  if (
    /SCHEDULE_FINISHED|status\s*[:=]\s*(?:DONE|COMPLETED|STOPPED)\b|not running|not found|unknown task|finished with result/i.test(
      statusText,
    )
  ) {
    return "completed";
  }
  return null;
}

export function subagentConversationId(rawOutput: unknown, text: string): string | undefined {
  const structured = isRecord(rawOutput) ? rawOutput["conversationId"] : undefined;
  const spawnedId = /\bSubagent spawned\b/i.test(text)
    ? /\bconversationId:[ \t]*([^\s,]+)/i.exec(text)?.[1]
    : undefined;
  return [structured, /"conversationId"\s*:\s*"([^"]+)"/.exec(text)?.[1], spawnedId].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
}

export function containsTaskToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_/-])${escaped}(?![A-Za-z0-9_/-])`).test(text);
}

export function parseSubagentList(rawOutput: unknown, text: string): (id: string) => boolean {
  const empty =
    /no active (?:direct )?subagents/i.test(text) ||
    /^\s*\[\s*\]\s*$/.test(text) ||
    (Array.isArray(rawOutput) && rawOutput.length === 0);
  const lines = text.split("\n");
  return (id: string): boolean => {
    if (empty) return true;
    const line = lines.find((l) => containsTaskToken(l, id));
    return line !== undefined && /\b(?:idle|done|completed|killed|stopped)\b/i.test(line);
  };
}

export function parseAntigravityCommandOutput(rawText: string): {
  cleanOutput: string;
  exitCode: number | null;
  isBackgrounded: boolean;
  backgroundTaskId: string | null;
  hadWrapperHeader: boolean;
} {
  if (typeof rawText !== "string" || !rawText) {
    return { cleanOutput: "", exitCode: null, isBackgrounded: false, backgroundTaskId: null, hadWrapperHeader: false };
  }

  const backgroundTaskId = parseBackgroundCommandOutput({}, rawText)?.taskId ?? null;

  const diagnosticLines: string[] = [];
  const body = rawText.replace(/^There were sandbox errors[^\r\n]*(?:\r?\n)?/gm, (line) => {
    diagnosticLines.push(line.replace(/\r?\n$/, ""));
    return "";
  });

  const noOutputRe =
    /^(?:(?:Created At:[^\r\n]*|Completed At:[^\r\n]*|(?:The c|C)ommand exited with code (-?\d+)\b[^\r\n]*|The user changed the command to be run to:[^\r\n]*|This command includes call\(s\) to[^\r\n]*|[ \t]*)\r?\n)*No output from the command\.\s*$/i;
  const noOutMatch = noOutputRe.exec(body);
  if (noOutMatch) {
    const codeMatch = body.match(/^(?:The c|C)ommand exited with code (-?\d+)\b\.?/m);
    const exitCode = codeMatch ? Number.parseInt(codeMatch[1]!, 10) : null;
    return {
      cleanOutput: diagnosticLines.length > 0 ? diagnosticLines.join("\n") : "",
      exitCode,
      isBackgrounded: backgroundTaskId !== null,
      backgroundTaskId,
      hadWrapperHeader: true,
    };
  }

  const headerSplitMatch = body.match(
    /^(?:(?:Created At:[^\r\n]*|Completed At:[^\r\n]*|(?:The c|C)ommand exited with code -?\d+\b[^\r\n]*|The user changed the command to be run to:[^\r\n]*|This command includes call\(s\) to[^\r\n]*|[ \t]*)\r?\n)*(?:Command output|Output):\r?\n/i,
  );
  const exitCodeMatch = (headerSplitMatch?.[0] ?? body).match(
    /^(?:The c|C)ommand exited with code (-?\d+)\b\.?/m,
  );
  const exitCode = exitCodeMatch ? Number.parseInt(exitCodeMatch[1]!, 10) : null;

  let cleanOutput: string;
  if (headerSplitMatch) {
    cleanOutput = body.slice(headerSplitMatch[0].length);
  } else {
    cleanOutput = body
      .replace(/^Created At:[^\r\n]*(?:\r?\n)?/gm, "")
      .replace(/^Completed At:[^\r\n]*(?:\r?\n)?/gm, "")
      .replace(/^(?:The c|C)ommand exited with code -?\d+\b\.?[^\r\n]*(?:\r?\n)?/gm, "")
      .replace(/^\r?\n+/, "");
  }

  if (diagnosticLines.length > 0) {
    cleanOutput = cleanOutput.trim() === ""
      ? diagnosticLines.join("\n")
      : `${diagnosticLines.join("\n")}\n${cleanOutput}`;
  }

  return {
    cleanOutput,
    exitCode,
    isBackgrounded: backgroundTaskId !== null,
    backgroundTaskId,
    hadWrapperHeader: Boolean(headerSplitMatch || exitCodeMatch || diagnosticLines.length > 0),
  };
}

export function commandOutputText(
  event: { rawOutput?: unknown; content?: unknown },
  contentText = extractEventOutputText({ content: event.content }),
): string {
  if (contentText) return contentText;
  const raw = event.rawOutput;
  if (isRecord(raw) && typeof raw["output"] === "string") return raw["output"];
  return extractEventOutputText({ rawOutput: raw });
}

export function normalizeAntigravityCommandEvent(
  event: AcpToolCallUpdateEvent,
  call?: AcpToolCallUpdateEvent,
): AcpToolCallUpdateEvent {
  const srcCall = call ?? event;
  const mergedInput = normalizeRawInput(event.rawInput ?? srcCall.rawInput);
  const identity = inferAntigravityToolIdentity(srcCall) ?? inferAntigravityToolIdentity(event);
  const contentText = extractEventOutputText({ content: event.content });
  const parsed = contentText ? parseAntigravityCommandOutput(contentText) : null;

  let nextTitle = event.title;
  const srcInput = isRecord(mergedInput) ? mergedInput : isRecord(event.rawInput) ? event.rawInput : undefined;
  const cmdStr = typeof srcInput?.["command"] === "string" ? srcInput["command"] : undefined;
  if (cmdStr && (!nextTitle || nextTitle.trim().toLowerCase() === "run_command")) {
    nextTitle = cmdStr;
  }

  if (!mergedInput && identity?.kind === undefined && !parsed?.hadWrapperHeader && nextTitle === event.title) {
    return event;
  }

  return {
    ...event,
    ...(nextTitle !== event.title && nextTitle ? { title: nextTitle } : {}),
    ...(event.kind === undefined && identity?.kind ? { kind: identity.kind } : {}),
    ...(mergedInput ? { rawInput: mergedInput } : {}),
    ...(parsed?.hadWrapperHeader
      ? { content: [{ type: "content" as const, content: { type: "text" as const, text: parsed.cleanOutput } }] }
      : {}),
  };
}

export function normalizeAntigravityToolCallEvent(
  event: AcpToolCallUpdateEvent,
  call: AcpToolCallUpdateEvent,
): AcpToolCallUpdateEvent {
  const mergedInput = normalizeRawInput(event.rawInput ?? call.rawInput);
  const identity = inferAntigravityToolIdentity(call) ?? inferAntigravityToolIdentity(event);
  if (!mergedInput && !identity) return event;

  const srcInput = isRecord(event.rawInput) ? event.rawInput : isRecord(call.rawInput) ? call.rawInput : undefined;
  const hasDiff = (event.content ?? []).some((c) => c.type === "diff");
  const filePath = nonBlankString(srcInput?.["Path"] ?? srcInput?.["path"]);
  const oldText = typeof srcInput?.["Target"] === "string" ? srcInput["Target"] : undefined;
  const newText =
    typeof srcInput?.["Replacement"] === "string"
      ? srcInput["Replacement"]
      : typeof srcInput?.["Content"] === "string"
        ? srcInput["Content"]
        : undefined;

  const extraDiff =
    !hasDiff && filePath && newText !== undefined && (identity?.name === "edit_file" || identity?.name === "write_file")
      ? [
          {
            type: "diff" as const,
            path: filePath,
            ...(oldText !== undefined ? { oldText } : {}),
            newText,
          },
        ]
      : undefined;

  return {
    ...event,
    ...(event.name === undefined && identity?.name ? { name: identity.name } : {}),
    ...(event.kind === undefined && identity?.kind ? { kind: identity.kind } : {}),
    ...(mergedInput ? { rawInput: mergedInput } : {}),
    ...(extraDiff ? { content: [...(event.content ?? []), ...extraDiff] } : {}),
  };
}

export function parseAntigravityCommandResult(
  event: AcpToolCallUpdateEvent,
): { exitCode?: number; output?: string } | undefined {
  const text = commandOutputText(event);
  const structuredCode = structuredCommandExitCode(event.rawOutput);
  if (!text && structuredCode === null) return undefined;
  const parsed = parseAntigravityCommandOutput(text);
  const exitCode = structuredCode ?? parsed.exitCode;
  if (!parsed.hadWrapperHeader && exitCode === null) return undefined;
  return {
    ...(exitCode !== null && Number.isFinite(exitCode) ? { exitCode } : {}),
    output: parsed.cleanOutput,
  };
}

function mapStepStatus(status: unknown): "pending" | "active" | "completed" | "failed" | undefined {
  switch (status) {
    case "done":
      return "completed";
    case "in_progress":
      return "active";
    case "failed":
      return "failed";
    case "pending":
    case "skipped":
      return "pending";
    default:
      return undefined;
  }
}

function delegationPresentation(label: string, detail?: string): DeltaPresentation {
  return {
    icon: { glyph: "Bot" },
    label: {
      pending: `Субагент: ${label}`.slice(0, 80),
      completed: `Субагент завершил: ${label}`.slice(0, 80),
    },
    title: label,
    ...(detail
      ? {
          detail: truncatePresentationDetail(detail),
          subtitle: detail,
        }
      : {}),
  };
}

export function applyThreadCommandDescriptionMessage(
  message: Record<string, unknown>,
  enabledByThread: ReadonlyMap<string, boolean>,
): boolean {
  const params = isRecord(message["params"]) ? message["params"] : null;
  if (
    message["method"] !== "thread/delta" ||
    typeof params?.["threadId"] !== "string" ||
    !Array.isArray(params["deltas"])
  ) {
    return false;
  }
  const enabled = enabledByThread.get(params["threadId"]) ?? true;
  if (enabled) return false;
  let modified = false;
  for (const delta of params["deltas"]) {
    if (!isRecord(delta) || !isRecord(delta["item"]) || !isRecord(delta["presentation"])) continue;
    const item = delta["item"];
    const pres = delta["presentation"];
    if (
      item["type"] === "command" &&
      typeof item["command"] === "string" &&
      item["command"].length > 0 &&
      (pres["subtitle"] === item["command"] || pres["detail"] === truncatePresentationDetail(item["command"]))
    ) {
      pres["title"] = item["command"];
      delete pres["subtitle"];
      delete pres["detail"];
      modified = true;
    }
  }
  return modified;
}

export function classifyAntigravityToolCall(
  event: AcpToolCallUpdateEvent,
): AcpClassifiedToolCall | undefined {
  notifyToolUpdate(event);
  const name = inferAntigravityToolName(event);
  const input = isRecord(event.rawInput) ? event.rawInput : undefined;
  if (!name) return undefined;

  if (name === "run_command") {
    const commandLine = nonBlankString(input?.["CommandLine"] ?? input?.["command"]);
    const toolSummary = nonBlankString(input?.["toolSummary"] ?? input?.["description"]);
    const bypassSandbox = input?.["BypassSandbox"] === true;
    const isBackgrounded = parseBackgroundCommandOutput(event, commandOutputText(event)) !== null;
    const useSummary = Boolean(toolSummary && toolSummary !== commandLine);

    const presentation: Record<string, unknown> = {
      label: {
        pending: "Выполнение команды",
        completed: isBackgrounded ? "Запущена фоновая команда" : "Команда выполнена",
      },
      icon: { glyph: "Terminal" },
      ...(useSummary
        ? {
            title: toolSummary!,
            ...(commandLine
              ? {
                  detail: truncatePresentationDetail(commandLine),
                  subtitle: commandLine,
                }
              : {}),
          }
        : {
            title: commandLine ?? nonBlankString(event.title) ?? "Команда",
          }),
      ...(bypassSandbox
        ? {
            badge: {
              glyph: "ShieldAlert",
              label: "Вне песочницы",
              hint: "Команда выполняется вне песочницы (BypassSandbox)",
              tone: "destructive",
            },
            badges: [{ label: "Вне песочницы", tone: "destructive" }],
          }
        : {}),
    };

    return {
      item: {
        type: "command",
        command: commandLine ?? "",
        cwd: "",
      },
      presentation: presentation as unknown as DeltaPresentation,
    };
  }

  if (name === "invoke_subagent") {
    const role = nonBlankString(input?.["Role"]);
    const typeName = nonBlankString(input?.["TypeName"]);
    const model = nonBlankString(input?.["Model"]);
    const workspace = nonBlankString(input?.["Workspace"]);
    const prompt = nonBlankString(input?.["Prompt"]);
    const convId = subagentConversationId(event.rawOutput, extractEventOutputText(event));
    const label = role ?? typeName ?? nonBlankString(event.title) ?? "Субагент";

    const metaParts: string[] = [];
    if (role && typeName && typeName !== role) metaParts.push(typeName);
    if (model && model !== "inherit") metaParts.push(model);
    if (workspace && workspace !== "inherit") metaParts.push(workspace);
    const detail = metaParts.length > 0 ? metaParts.join(" · ") : undefined;
    const presentation = delegationPresentation(label, detail);

    if (event.name === undefined && event.status === undefined) {
      return {
        item: { type: "tool", tool: "invoke_subagent", ...(input ? { args: input } : {}) },
        presentation,
      };
    }

    return {
      item: {
        type: "delegation",
        childRef: convId ?? event.toolCallId,
        label,
        ...(prompt ? { summary: prompt.slice(0, 280) } : detail ? { summary: detail } : {}),
        background: true,
      },
      presentation,
    };
  }

  if (name === "define_subagent") {
    const subName = nonBlankString(input?.["Name"]);
    const desc = nonBlankString(input?.["Description"]);
    return {
      item: { type: "tool", tool: "define_subagent", ...(input ? { args: input } : {}) },
      presentation: {
        ...toolPresentation("define_subagent"),
        icon: { glyph: "Bot" },
        label: { pending: "Создание субагента", completed: "Субагент создан" },
        title: subName ? `Субагент ${subName}` : "Создание субагента",
        ...(desc ? { detail: truncatePresentationDetail(desc) } : {}),
      },
    };
  }

  if (name === "manage_subagents") {
    const action = nonBlankString(input?.["Action"])?.toLowerCase();
    const ids = Array.isArray(input?.["ConversationIds"])
      ? input["ConversationIds"].filter((x): x is string => typeof x === "string" && x.trim() !== "").join(", ")
      : undefined;
    const isKill = action === "kill" || action === "kill_all";
    const isList = action === "list";
    return {
      item: { type: "tool", tool: "manage_subagents", ...(input ? { args: input } : {}) },
      presentation: {
        ...toolPresentation("manage_subagents"),
        icon: { glyph: "Bot" },
        label: {
          pending: isList ? "Список субагентов" : isKill ? "Остановка субагентов" : "Управление субагентами",
          completed: isList ? "Список субагентов получен" : isKill ? "Субагенты остановлены" : "Субагенты обновлены",
        },
        title: isList ? "Список субагентов" : isKill ? "Остановка субагентов" : "Управление субагентами",
        ...(ids ? { detail: truncatePresentationDetail(ids) } : {}),
      },
    };
  }

  if (name === "update_steps" && Array.isArray(input?.["steps"])) {
    const steps = input["steps"]
      .filter(isRecord)
      .map((s) => {
        const step = nonBlankString(s["title"]);
        const status = mapStepStatus(s["status"]);
        return step ? { step, ...(status ? { status } : {}) } : null;
      })
      .filter((s): s is { step: string; status?: "pending" | "active" | "completed" | "failed" } => s !== null);

    if (steps.length > 0) {
      return {
        item: { type: "planSteps", steps },
        presentation: planStepsPresentation(steps),
      };
    }
  }

  if (name === "search_web") {
    const query = nonBlankString(input?.["query"]);
    if (query) {
      return {
        item: { type: "webSearch", queries: [query] },
        presentation: webSearchPresentation(query),
      };
    }
  }

  if (name === "read_file" || name === "view_file") {
    const path = nonBlankString(input?.["Path"] ?? input?.["path"]);
    if (path) {
      return {
        item: { type: "fileRead", path },
        presentation: fileReadPresentation(path),
      };
    }
  }

  if (name === "send_message") {
    const recipient = nonBlankString(input?.["Recipient"]);
    const msgText = nonBlankString(input?.["Message"]);
    return {
      item: {
        type: "tool",
        tool: "send_message",
        ...(input ? { args: input } : {}),
      },
      presentation: {
        ...toolPresentation("send_message"),
        icon: { glyph: "Bot" },
        label: {
          pending: recipient ? `Сообщение агенту ${recipient.slice(0, 8)}` : "Отправка сообщения агенту",
          completed: recipient ? `Отправлено агенту ${recipient.slice(0, 8)}` : "Сообщение агенту отправлено",
        },
        title: recipient ? `Сообщение ${recipient.slice(0, 12)}` : "Сообщение субагенту",
        ...(msgText ? { detail: truncatePresentationDetail(msgText.slice(0, 140)) } : {}),
      },
    };
  }

  if (name === "manage_task") {
    const action = nonBlankString(input?.["Action"])?.toLowerCase();
    const taskId = nonBlankString(input?.["TaskId"]);
    let pending = "Управление фоновой задачей";
    let completed = "Фоновая задача обновлена";
    if (action === "list") {
      pending = "Список фоновых задач";
      completed = "Список задач получен";
    } else if (action === "status") {
      pending = "Проверка фоновой задачи";
      completed = "Статус задачи проверен";
    } else if (action === "kill") {
      pending = "Остановка фоновой задачи";
      completed = "Фоновая задача остановлена";
    } else if (action === "send_input") {
      pending = "Отправка ввода в задачу";
      completed = "Ввод отправлен в задачу";
    }
    return {
      item: { type: "tool", tool: "manage_task", ...(input ? { args: input } : {}) },
      presentation: {
        ...toolPresentation("manage_task"),
        icon: { glyph: "Terminal" },
        label: { pending, completed },
        title: taskId ? `${action ?? "задача"}: ${taskId}` : pending,
      },
    };
  }

  if (name === "schedule") {
    const duration = typeof input?.["DurationSeconds"] === "number" ? input["DurationSeconds"] : undefined;
    const cron = nonBlankString(input?.["CronExpression"]);
    const prompt = nonBlankString(input?.["Prompt"]);
    const desc = cron ? `cron: ${cron}` : duration !== undefined ? `таймер ${duration} с` : undefined;
    return {
      item: { type: "tool", tool: "schedule", ...(input ? { args: input } : {}) },
      presentation: {
        ...toolPresentation("schedule"),
        icon: { glyph: "Clock" },
        label: { pending: "Планирование задачи", completed: "Задача запланирована" },
        title: desc ? `Расписание (${desc})` : "Планирование задачи",
        ...(prompt ? { detail: truncatePresentationDetail(prompt.slice(0, 140)) } : {}),
      },
    };
  }

  if (name === "ask_question") {
    return {
      item: { type: "tool", tool: "ask_question", ...(input ? { args: input } : {}) },
      presentation: {
        ...toolPresentation("ask_question"),
        icon: { glyph: "HelpCircle" },
        label: { pending: "Вопрос пользователю", completed: "Вопрос задан" },
        title: "Вопрос пользователю",
      },
    };
  }

  if (name === "swarm") {
    const action = nonBlankString(input?.["action"])?.toLowerCase();
    const workerName = nonBlankString(input?.["name"]);
    const titleText = nonBlankString(input?.["title"]);
    const model = nonBlankString(input?.["model"]);
    const workspace = nonBlankString(input?.["workspace"]);
    const brief = nonBlankString(input?.["brief"]);
    const count = typeof input?.["n"] === "number" && Number.isFinite(input["n"]) ? input["n"] : undefined;
    const tasksCount = Array.isArray(input?.["tasks"]) ? input["tasks"].length : undefined;

    let pending = "Обновление роя";
    let completed = "Рой обновлён";
    let cardTitle = "Рой (Swarm)";
    let detailParts: string | undefined;
    let glyph = "Users";

    if (action === "title") {
      pending = "Название роя";
      completed = "Рой назван";
      cardTitle = titleText ?? "Название роя";
    } else if (action === "add") {
      pending = "Запуск агента роя";
      completed = "Агент добавлен в рой";
      glyph = "Bot";
      const shardCount = tasksCount ?? (count && count > 1 ? count : undefined);
      cardTitle = workerName
        ? shardCount
          ? `@${workerName} (${shardCount})`
          : `@${workerName}`
        : "Добавление агента в рой";
      const meta: string[] = [];
      if (model) meta.push(model);
      if (workspace && workspace !== "inherit") meta.push(workspace);
      if (brief) meta.push(brief.slice(0, 140));
      if (meta.length > 0) detailParts = meta.join(" · ");
    } else if (action === "kill") {
      pending = "Остановка агента роя";
      completed = "Агент роя остановлен";
      glyph = "Bot";
      cardTitle = workerName ? `Остановить @${workerName}` : "Остановка агента роя";
    } else if (action === "status") {
      pending = "Проверка статуса роя";
      completed = "Статус роя проверен";
      cardTitle = "Статус роя";
    } else if (action === "models") {
      pending = "Модели роя";
      completed = "Список моделей роя получен";
      cardTitle = "Доступные модели роя";
    } else if (action === "model") {
      pending = "Смена модели в рое";
      completed = "Модель в рое переключена";
      glyph = "Bot";
      cardTitle =
        workerName && model
          ? `@${workerName} → ${model}`
          : model
            ? `Модель → ${model}`
            : "Смена модели агента";
    }

    return {
      item: { type: "tool", tool: "swarm", ...(input ? { args: input } : {}) },
      presentation: {
        ...toolPresentation("swarm"),
        icon: { glyph },
        label: { pending, completed },
        title: cardTitle,
        ...(detailParts ? { detail: truncatePresentationDetail(detailParts) } : {}),
      },
    };
  }

  if (name === "post_message") {
    const text = nonBlankString(input?.["text"] ?? input?.["message"]);
    const channel = nonBlankString(input?.["channel"]);
    const firstLine = text ? text.split(/\r?\n/, 1)[0]?.trim() : undefined;
    const cardTitle = firstLine
      ? firstLine.length > 88
        ? `${firstLine.slice(0, 85)}...`
        : firstLine
      : channel
        ? `Запись в #${channel}`
        : "Запись на доску роя";

    return {
      item: { type: "tool", tool: "post_message", ...(input ? { args: input } : {}) },
      presentation: {
        ...toolPresentation("post_message"),
        icon: { glyph: "MessageSquare" },
        label: { pending: "Публикация на доске роя", completed: "Опубликовано на доске роя" },
        title: cardTitle,
        ...(text && text !== firstLine ? { detail: truncatePresentationDetail(text) } : {}),
      },
    };
  }

  if (name === "read_board") {
    const sinceSeq =
      typeof input?.["since_seq"] === "number" && Number.isInteger(input["since_seq"])
        ? input["since_seq"]
        : undefined;
    const channel = nonBlankString(input?.["channel"]);
    const parts: string[] = [];
    if (channel) parts.push(`#${channel}`);
    if (sinceSeq !== undefined) parts.push(`с #${sinceSeq}`);
    const suffix = parts.length > 0 ? ` (${parts.join(", ")})` : "";

    return {
      item: { type: "tool", tool: "read_board", ...(input ? { args: input } : {}) },
      presentation: {
        ...toolPresentation("read_board"),
        icon: { glyph: "MessageSquare" },
        label: { pending: "Чтение доски роя", completed: "Доска роя прочитана" },
        title: `Чтение доски роя${suffix}`,
      },
    };
  }

  if (name === "swarm_wait") {
    return {
      item: { type: "tool", tool: "swarm_wait", ...(input ? { args: input } : {}) },
      presentation: {
        ...toolPresentation("swarm_wait"),
        icon: { glyph: "Clock" },
        label: { pending: "Ожидание сообщений роя", completed: "Новые сообщения на доске роя" },
        title: "Ожидание обновлений роя",
      },
    };
  }

  return undefined;
}

export function presentAntigravityModel(model: AvailableModel): AvailableModel {
  const description =
    model.description.trim() !== ""
      ? model.description
      : (MODEL_DESCRIPTIONS[model.id] ?? "");

  const supportedReasoningEfforts = model.supportedReasoningEfforts.map((entry) => {
    if (entry.reasoningEffort === "xhigh" && (!entry.label || entry.label === "Extra")) {
      return { ...entry, label: "XHigh", description: "Повышенный бюджет рассуждений (XHigh)" };
    }
    if (entry.reasoningEffort === "max" && (!entry.label || entry.label.toLowerCase() === "max")) {
      return { ...entry, label: "Max", description: "Максимальный бюджет рассуждений (Max)" };
    }
    return entry;
  });

  return {
    ...model,
    description,
    supportedReasoningEfforts,
  };
}

export function createAntigravityDialect(
  getAgyExecutable?: () => string | undefined,
  getContributedEnv?: () => Record<string, string> | undefined,
): AcpDialect {
  return {
    id: ANTIGRAVITY_DIALECT_ID,
    toolIdentity: inferAntigravityToolIdentity,
    normalizeCommandEvent: normalizeAntigravityCommandEvent,
    normalizeToolCallEvent: normalizeAntigravityToolCallEvent,
    commandResult: parseAntigravityCommandResult,
    classifyToolCall: classifyAntigravityToolCall,
    presentModel: presentAntigravityModel,
    maintenance: {
      loginCommand: "agy acp --login",
      installer: () => ({
        command: getAgyExecutable?.() ?? "agy",
        args: ["update"],
        displayCommand: "agy update",
      }),
      readAccount: async () => {
        const env = getContributedEnv?.();
        if (process.env.GEMINI_API_KEY?.trim() || env?.["GEMINI_API_KEY"]?.trim()) {
          return { email: null };
        }
        const usage = await readAntigravityUsage({
          agyExecutable: getAgyExecutable?.(),
          env,
        });
        if (usage.supported && usage.usage.status === "unauthenticated") {
          return null;
        }
        return {
          email:
            usage.supported && usage.usage.status === "ok"
              ? usage.usage.accountEmail
              : null,
        };
      },
      readUsage: async () =>
        readAntigravityUsage({
          agyExecutable: getAgyExecutable?.(),
          env: getContributedEnv?.(),
        }),
    },
  };
}
