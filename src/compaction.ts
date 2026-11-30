// Отслеживание ручного /compact и автоматического сжатия контекста Antigravity CLI
// по инкрементальным записям CHECKPOINT в transcript.jsonl (без фоновых таймеров).

import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveAgyAppDataDir } from "./runtime/scripts-fork.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_MAX_READ_BYTES = 256 * 1024;
const MAX_SEEN_STEPS = 256;

const COMPACTION_LABEL = {
  pending: "Сжатие контекста",
  completed: "Контекст сжат",
} as const;

const COMPACTION_ICON = { glyph: "Archive" } as const;
const AUTO_COMPACTION_PREFIX = "agy-auto-compact:";
const MISSING_CHECKPOINT_MESSAGE =
  "Antigravity не записал новую контрольную точку сжатия. Проверьте сессию и повторите /compact после обычного хода.";

export interface AutoCompactionCheckpoint {
  stepIndex: number;
  beforeTokens: number | null;
  summaryTokens: number | null;
}

export interface AutoCompactionTrackerOptions {
  maxReadBytes?: number;
  resolveTranscriptPath?: (providerThreadId: string, appDataDir: string) => string;
  home?: string;
}

interface ManualCompaction {
  open: Record<string, unknown> | null;
  checkpoint: AutoCompactionCheckpoint | undefined;
  postUsedTokens: number | null;
}

interface ThreadCompactionState {
  appDataDir: string;
  providerThreadId: string | null;
  transcriptPath: string | null;
  offset: number;
  manual: ManualCompaction | null;
  seenSteps: Set<number>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compactionItemKey(delta: Record<string, unknown>): string | null {
  const item = isRecord(delta["item"]) ? delta["item"] : null;
  if (item?.["type"] !== "compaction") return null;
  const key = isRecord(delta["key"]) ? delta["key"] : null;
  const providerItemId = key?.["providerItemId"];
  if (typeof providerItemId === "string") {
    return providerItemId.startsWith(AUTO_COMPACTION_PREFIX) ? null : `id:${providerItemId}`;
  }
  const channel = key?.["channel"];
  return typeof channel === "string" ? `channel:${channel}` : null;
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1)}k`;
  }
  return String(Math.round(tokens));
}

export function formatCompactionDetail(
  checkpoint: AutoCompactionCheckpoint,
  postUsedTokens: number | null,
): string | undefined {
  const before = checkpoint.beforeTokens;
  if (before !== null && postUsedTokens !== null && postUsedTokens < before) {
    return `${formatCompactTokens(before)} → ${formatCompactTokens(postUsedTokens)} токенов`;
  }
  if (before !== null && checkpoint.summaryTokens !== null) {
    return `${formatCompactTokens(before)} токенов → ${formatCompactTokens(checkpoint.summaryTokens)} сводка`;
  }
  if (before !== null) {
    return `сжато с ${formatCompactTokens(before)} токенов`;
  }
  return undefined;
}

function defaultTranscriptPath(providerThreadId: string, appDataDir: string): string {
  return join(appDataDir, "brain", providerThreadId, ".system_generated", "logs", "transcript.jsonl");
}

function fileSizeOrZero(path: string): number {
  if (!existsSync(path)) return 0;
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    return fstatSync(fd).size;
  } catch {
    return 0;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function parseCheckpointLine(line: string): AutoCompactionCheckpoint | null {
  if (!line.includes('"CHECKPOINT"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed["type"] !== "CHECKPOINT") return null;
  if (parsed["status"] !== undefined && parsed["status"] !== "DONE") return null;
  const stepIndex =
    typeof parsed["step_index"] === "number" &&
    Number.isInteger(parsed["step_index"]) &&
    parsed["step_index"] >= 0
      ? parsed["step_index"]
      : null;
  if (stepIndex === null) return null;

  const input =
    typeof parsed["input_tokens"] === "number" && Number.isFinite(parsed["input_tokens"])
      ? parsed["input_tokens"]
      : 0;
  const cacheRead =
    typeof parsed["cache_read_tokens"] === "number" && Number.isFinite(parsed["cache_read_tokens"])
      ? parsed["cache_read_tokens"]
      : 0;
  const totalBefore = input + cacheRead;
  const summaryTokens =
    typeof parsed["output_tokens"] === "number" &&
    Number.isFinite(parsed["output_tokens"]) &&
    parsed["output_tokens"] > 0
      ? parsed["output_tokens"]
      : null;

  return {
    stepIndex,
    beforeTokens: totalBefore > 0 ? totalBefore : null,
    summaryTokens,
  };
}

function buildAutoCompactionDeltas(
  checkpoint: AutoCompactionCheckpoint,
  postUsedTokens: number | null,
): Record<string, unknown>[] {
  const key = { providerItemId: `${AUTO_COMPACTION_PREFIX}${checkpoint.stepIndex}` };
  const detail = formatCompactionDetail(checkpoint, postUsedTokens);
  const presentation = {
    label: COMPACTION_LABEL,
    icon: COMPACTION_ICON,
    ...(detail ? { detail } : {}),
  };
  return [
    {
      kind: "item.open",
      key,
      item: { type: "compaction" },
      presentation,
    },
    {
      kind: "item.close",
      key,
      status: "completed",
      item: { type: "compaction" },
      presentation,
    },
    {
      kind: "context.compacted",
    },
  ];
}

export function createAutoCompactionTracker(options?: AutoCompactionTrackerOptions) {
  const maxReadBytes = Math.max(4096, options?.maxReadBytes ?? DEFAULT_MAX_READ_BYTES);
  const resolveTranscriptPath = options?.resolveTranscriptPath ?? defaultTranscriptPath;
  const home = options?.home ?? homedir();
  const threads = new Map<string, ThreadCompactionState>();

  function getOrCreateState(threadId: string, appDataDir?: string): ThreadCompactionState {
    let state = threads.get(threadId);
    if (!state) {
      state = {
        appDataDir: appDataDir ?? resolveAgyAppDataDir([], home),
        providerThreadId: null,
        transcriptPath: null,
        offset: 0,
        manual: null,
        seenSteps: new Set<number>(),
      };
      threads.set(threadId, state);
    } else if (appDataDir) {
      state.appDataDir = appDataDir;
    }
    return state;
  }

  function rememberSeenStep(state: ThreadCompactionState, stepIndex: number): void {
    if (state.seenSteps.size >= MAX_SEEN_STEPS) {
      const oldest = state.seenSteps.values().next().value;
      if (oldest !== undefined) state.seenSteps.delete(oldest);
    }
    state.seenSteps.add(stepIndex);
  }

  function bindProviderThread(state: ThreadCompactionState, providerThreadId: string): void {
    if (!UUID_PATTERN.test(providerThreadId)) return;
    if (state.providerThreadId === providerThreadId && state.transcriptPath) return;
    state.providerThreadId = providerThreadId;
    state.transcriptPath = resolveTranscriptPath(providerThreadId, state.appDataDir);
    state.offset = fileSizeOrZero(state.transcriptPath);
    state.seenSteps.clear();
  }

  function beginManualCompaction(state: ThreadCompactionState, open: Record<string, unknown> | null): void {
    if (state.transcriptPath) state.offset = fileSizeOrZero(state.transcriptPath);
    state.manual = { open, checkpoint: undefined, postUsedTokens: null };
  }

  function scanNewCheckpoints(state: ThreadCompactionState): AutoCompactionCheckpoint[] {
    const transcriptPath = state.transcriptPath;
    if (!transcriptPath || !existsSync(transcriptPath)) return [];

    let fd: number | null = null;
    try {
      fd = openSync(transcriptPath, "r");
      const size = fstatSync(fd).size;
      if (size < state.offset) {
        state.offset = size;
        return [];
      }
      if (size <= state.offset) return [];

      let startOffset = state.offset;
      let droppedLeadingPartial = false;
      if (size - startOffset > maxReadBytes) {
        startOffset = size - maxReadBytes;
        droppedLeadingPartial = true;
      }

      const length = size - startOffset;
      const buf = Buffer.allocUnsafe(length);
      const bytesRead = readSync(fd, buf, 0, length, startOffset);
      if (bytesRead <= 0) return [];

      const slice = buf.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        if (droppedLeadingPartial) state.offset = startOffset + bytesRead;
        return [];
      }

      const completeChunk = slice.subarray(0, lastNewline);
      state.offset = startOffset + lastNewline + 1;

      const text = completeChunk.toString("utf8");
      const lines = text.split(/\r?\n/);
      const startIndex = droppedLeadingPartial && startOffset > 0 ? 1 : 0;

      const found: AutoCompactionCheckpoint[] = [];
      for (let i = startIndex; i < lines.length; i += 1) {
        const checkpoint = parseCheckpointLine(lines[i] ?? "");
        if (!checkpoint || state.seenSteps.has(checkpoint.stepIndex)) continue;
        rememberSeenStep(state, checkpoint.stepIndex);
        found.push(checkpoint);
      }
      return found;
    } catch {
      return [];
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {}
      }
    }
  }

  function handleInboundRequest(parsed: unknown, appDataDir?: string): void {
    if (!isRecord(parsed)) return;
    const method = typeof parsed["method"] === "string" ? parsed["method"] : "";
    const params = isRecord(parsed["params"]) ? parsed["params"] : null;
    const threadId = typeof params?.["threadId"] === "string" ? params["threadId"] : null;
    if (!threadId) return;

    if (method === "thread/stop" || method === "thread/discard") {
      threads.delete(threadId);
      return;
    }

    if (method === "thread/start" || method === "thread/resume" || method === "thread/fork") {
      const state = getOrCreateState(threadId, appDataDir);
      const providerThreadId = params?.["providerThreadId"];
      if (typeof providerThreadId === "string") {
        bindProviderThread(state, providerThreadId);
      }
      return;
    }

    if (method === "turn/start") {
      const state = threads.get(threadId);
      if (state?.manual?.open === null) state.manual = null;
      return;
    }

    if (method === "thread/compact") {
      const state = getOrCreateState(threadId, appDataDir);
      if (!state.manual) beginManualCompaction(state, null);
    }
  }

  function processStdoutMessage(message: Record<string, unknown>): boolean {
    const params = isRecord(message["params"]) ? message["params"] : null;
    if (
      (message["method"] === "thread/identity" || message["method"] === "session/replaced") &&
      typeof params?.["threadId"] === "string" &&
      typeof params?.["providerThreadId"] === "string"
    ) {
      const state = getOrCreateState(params["threadId"]);
      bindProviderThread(state, params["providerThreadId"]);
      return false;
    }
    if (
      message["method"] !== "thread/delta" ||
      typeof params?.["threadId"] !== "string" ||
      !Array.isArray(params["deltas"])
    ) {
      return false;
    }

    const threadId = params["threadId"];
    const deltas = params["deltas"] as Record<string, unknown>[];
    let state = threads.get(threadId);
    let hasTriggerDelta = false;
    let hasBridgeCompacted = false;
    let turnBoundary: Record<string, unknown> | undefined;
    let postUsedTokens: number | null = null;
    let manualClose: Record<string, unknown> | undefined;

    for (const delta of deltas) {
      if (!isRecord(delta)) continue;
      if (delta["kind"] === "thread.identity" && typeof delta["providerThreadId"] === "string") {
        state = getOrCreateState(threadId);
        bindProviderThread(state, delta["providerThreadId"]);
      } else if (delta["kind"] === "item.open") {
        const key = compactionItemKey(delta);
        if (key !== null) {
          state ??= getOrCreateState(threadId);
          if (state.manual?.open === null) state.manual.open = delta;
          else if (!state.manual?.open || compactionItemKey(state.manual.open) !== key) {
            beginManualCompaction(state, delta);
          }
        }
      } else if (delta["kind"] === "item.close" && state?.manual?.open) {
        if (compactionItemKey(delta) === compactionItemKey(state.manual.open)) {
          manualClose = delta;
        }
      } else if (delta["kind"] === "context.compacted") {
        hasBridgeCompacted = true;
      } else if (delta["kind"] === "contextWindow") {
        hasTriggerDelta = true;
        const used = delta["used"];
        if (typeof used === "number" && Number.isFinite(used) && used >= 0) {
          postUsedTokens = used;
        }
      } else if (delta["kind"] === "turn.boundary") {
        hasTriggerDelta = true;
        turnBoundary = delta;
      }
    }

    if (!state) return false;

    const manual = state.manual;
    if (manual) {
      let addedClose = false;
      if (!manualClose && manual.open && turnBoundary) {
        const status =
          turnBoundary["status"] === "completed"
            ? hasBridgeCompacted
              ? "completed"
              : "interrupted"
            : turnBoundary["status"] === "failed"
              ? "failed"
              : "interrupted";
        manualClose = {
          kind: "item.close",
          key: manual.open["key"],
          item: manual.open["item"],
          presentation: manual.open["presentation"],
          status,
        };
        const compactedIndex = deltas.findIndex((d) => isRecord(d) && d["kind"] === "context.compacted");
        deltas.splice(compactedIndex >= 0 ? compactedIndex : deltas.indexOf(turnBoundary), 0, manualClose);
        addedClose = true;
      }
      if (postUsedTokens !== null) manual.postUsedTokens = postUsedTokens;
      if (hasTriggerDelta || manualClose || hasBridgeCompacted) {
        manual.checkpoint = scanNewCheckpoints(state).at(-1) ?? manual.checkpoint;
      }
      if (manualClose || turnBoundary || (manual.open === null && hasBridgeCompacted)) {
        state.manual = null;
      }
      if (manualClose?.["status"] !== "completed" || !state.transcriptPath) return addedClose;
      if (manual.checkpoint) {
        const detail = formatCompactionDetail(manual.checkpoint, manual.postUsedTokens);
        if (detail === undefined) return addedClose;
        const prevPres = isRecord(manualClose["presentation"]) ? manualClose["presentation"] : {};
        manualClose["presentation"] = { ...prevPres, detail };
        return true;
      }
      manualClose["status"] = "failed";
      const prevPres = isRecord(manualClose["presentation"]) ? manualClose["presentation"] : {};
      manualClose["presentation"] = { ...prevPres, detail: MISSING_CHECKPOINT_MESSAGE };
      params["deltas"] = deltas
        .filter((d) => !(isRecord(d) && d["kind"] === "context.compacted"))
        .map((d) =>
          isRecord(d) && d["kind"] === "turn.boundary" && d["status"] === "completed"
            ? { ...d, status: "failed", error: { message: MISSING_CHECKPOINT_MESSAGE } }
            : d,
        );
      return true;
    }

    if (hasBridgeCompacted) {
      scanNewCheckpoints(state);
      return false;
    }

    if (!hasTriggerDelta || !state.transcriptPath) return false;
    const checkpoints = scanNewCheckpoints(state);
    if (checkpoints.length === 0) return false;

    const injected = checkpoints.flatMap((cp) => buildAutoCompactionDeltas(cp, postUsedTokens));
    params["deltas"] = [...injected, ...deltas];
    return true;
  }

  return {
    handleInboundRequest,
    processStdoutMessage,
    dispose() {
      threads.clear();
    },
  };
}
