import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  experimental_defineProviderBridge,
  type AvailableModel,
  type ProviderBridgeContext,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  experimental_acpProviderBridge,
  experimental_registerAcpDialect,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import {
  createBackgroundTaskTracker,
  defaultBackgroundTaskStatePath,
} from "./background-tasks.js";
import { createAutoCompactionTracker } from "./compaction.js";
import {
  ANTIGRAVITY_DIALECT_ID,
  DEFAULT_INSTRUCTIONS_DIR_REL,
  DEFAULT_LIVE_MODES_DIR_REL,
  DEFAULT_LOG_DIR_REL,
  DEFAULT_SOCK_DIR_REL,
  antigravityBridgeSettingsSchema,
  antigravityHostContract,
  type AntigravityBridgeSettings,
} from "./contract.js";
import {
  applyThreadCommandDescriptionMessage,
  createAntigravityDialect,
  onToolUpdate,
} from "./dialect.js";
import {
  inspectHooks,
  isElectronNodeRuntime,
  reconcileHooks,
  removeManagedHooks,
} from "./hooks.js";
export { isElectronNodeRuntime };
import {
  AGY_LOGIN_COMMAND,
  MINIMUM_SUPPORTED_AGY_VERSION,
  planAntigravityInstallationRun,
  readAntigravityHealth,
  readAntigravityInstallationStatus,
  sanitizeProbeEnv,
} from "./maintenance.js";
import { createQuotaLimitTracker, type GenericDelta } from "./quota-limit.js";
import { defaultRuntimeDir, materializeRuntime, type RuntimePaths } from "./runtime/materialize.js";
import {
  clearPendingInstructions,
  resolveAgyAppDataDir,
  writePendingInstructions,
} from "./runtime/scripts-fork.js";
import { readSwarmBoard, resolveAntigravityProfileArgsFromEnv } from "./swarm-board.js";
import {
  discoverInstalledAgyOAuthCandidates,
  readAgyVersion,
  readAntigravityCredits,
  readAntigravityUsage,
  resolveAgyExecutable,
} from "./usage.js";

const HOST_FILE = fileURLToPath(import.meta.url);
const ARTIFACT_DIGEST_RE = /^[a-f0-9]{64}$/u;
const PROXY_HOST_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const PROXY_HOST_TOUCH_MS = 24 * 60 * 60 * 1000;

let bridgeDataDir: string | null = null;
let cachedRuntime: RuntimePaths | null = null;
let lastConfiguredAgyExecutable: string | undefined;
let lastContributedEnv: Record<string, string> | undefined;
let lastHooksFingerprint: string | null = null;

function ensureRuntime(dataDir?: string | null): RuntimePaths {
  const dir = defaultRuntimeDir(dataDir ?? bridgeDataDir);
  if (cachedRuntime && cachedRuntime.runtimeDir === dir) {
    return cachedRuntime;
  }
  cachedRuntime = materializeRuntime(dir);
  return cachedRuntime;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value)) {
    if (typeof val === "string") out[key] = val;
  }
  return out;
}

// Стабильная копия host.js в dataDir, чтобы живые сессии и bb-bridge MCP переживали bb plugin reload / update.
function ensureStableHostFileCopy(hostFile: string, dataDir?: string | null): string | null {
  if (!dataDir) return null;
  const digest = basename(dirname(hostFile));
  if (!ARTIFACT_DIGEST_RE.test(digest)) return null;
  const cacheDir = join(resolve(dataDir), "host-cache");
  const target = join(cacheDir, digest, basename(hostFile));
  try {
    if (!existsSync(hostFile)) {
      return existsSync(target) && lstatSync(target).isFile() ? target : null;
    }
    let needCopy = true;
    if (existsSync(target) && lstatSync(target).isFile()) {
      const srcBuf = readFileSync(hostFile);
      const dstBuf = readFileSync(target);
      if (srcBuf.equals(dstBuf)) {
        needCopy = false;
        if (Date.now() - lstatSync(target).mtimeMs > PROXY_HOST_TOUCH_MS) {
          const now = new Date();
          utimesSync(target, now, now);
        }
      }
    }
    if (needCopy) {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temp, readFileSync(hostFile), { mode: 0o600 });
        renameSync(temp, target);
      } finally {
        rmSync(temp, { force: true });
      }
      // Удаляем устаревшие кэши старше 14 дней
      try {
        const cutoff = Date.now() - PROXY_HOST_RETENTION_MS;
        for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name === digest || !ARTIFACT_DIGEST_RE.test(entry.name)) continue;
          const oldDir = join(cacheDir, entry.name);
          if (statSync(oldDir).mtimeMs < cutoff) {
            rmSync(oldDir, { recursive: true, force: true });
          }
        }
      } catch {}
    }
    return target;
  } catch {
    return null;
  }
}

// Форматирование каталога скиллов BB (skills/configure) для инъекции в systemPrompt.append при resume/fork.
interface ConfiguredSkillRoot {
  path: string;
  skills: ReadonlyArray<{ name: string; description: string }>;
}

let configuredSkillRoots: ConfiguredSkillRoot[] | undefined;

function parseSkillRoots(roots: unknown): ConfiguredSkillRoot[] | undefined {
  if (!Array.isArray(roots)) return undefined;
  const parsed: ConfiguredSkillRoot[] = [];
  for (const root of roots) {
    if (!isRecord(root)) continue;
    const path = root["path"];
    const skills = root["skills"];
    if (typeof path !== "string" || !path || !Array.isArray(skills)) continue;
    const entries: Array<{ name: string; description: string }> = [];
    for (const s of skills) {
      if (!isRecord(s)) continue;
      if (typeof s["name"] === "string" && s["name"] && typeof s["description"] === "string") {
        entries.push({ name: s["name"], description: s["description"] });
      }
    }
    parsed.push({ path, skills: entries });
  }
  return parsed;
}

function composeSessionInstructions(
  baseInstructions: unknown,
  skillRoots?: readonly ConfiguredSkillRoot[],
): string | undefined {
  const base = typeof baseInstructions === "string" ? baseInstructions.trim() : "";
  if (!base) return undefined;
  if (!skillRoots || skillRoots.length === 0) return base;
  const lines = skillRoots.flatMap((root) =>
    root.skills.map((skill) => {
      const cleanDesc =
        skill.description.replace(/[\r\n]+/gu, " ").replace(/\s+/gu, " ").replace(/[<>]/gu, "").trim() ||
        "(description unavailable)";
      return `- ${skill.name}: ${cleanDesc} (SKILL.md: ${join(root.path, skill.name, "SKILL.md")})`;
    }),
  );
  if (lines.length === 0) return base;
  return [
    base,
    "",
    "bb skills are reusable instruction folders. When the current task matches a listed skill description, read that skill's SKILL.md at the absolute path before proceeding; you may read supporting files in the same skill directory that SKILL.md references. If a listed path does not exist, the list is stale and should be ignored.",
    "",
    "Available bb skills:",
    ...lines,
  ].join("\n");
}

// Состояние потоков, трекеров и доски роя
const commandDescriptionsThreads = new Map<string, boolean>();
const openAssistantStreams = new Set<string>();
const threadAppDataDirs = new Map<string, string>();
const providerThreadAppDataDirs = new Map<string, string>();

let downstreamStdoutWrite: typeof process.stdout.write | null = null;
let installedStdoutWrapper: typeof process.stdout.write | null = null;
let backgroundTracker: ReturnType<typeof createBackgroundTaskTracker> | null = null;
let compactionTracker: ReturnType<typeof createAutoCompactionTracker> | null = null;
let quotaTracker: ReturnType<typeof createQuotaLimitTracker> | null = null;

function emitRawJsonRpcLine(payload: Record<string, unknown>): void {
  const writer = downstreamStdoutWrite ?? process.stdout.write.bind(process.stdout);
  writer(`${JSON.stringify(payload)}\n`);
}

function getBackgroundTracker() {
  if (!backgroundTracker) {
    backgroundTracker = createBackgroundTaskTracker({
      persistPath: defaultBackgroundTaskStatePath(bridgeDataDir),
      onAsyncDeltas(threadId, deltas) {
        if (!deltas.length) return;
        emitRawJsonRpcLine({ jsonrpc: "2.0", method: "thread/delta", params: { threadId, deltas } });
      },
    });
  }
  return backgroundTracker;
}

function getCompactionTracker() {
  return (compactionTracker ??= createAutoCompactionTracker());
}

function getQuotaTracker() {
  return (quotaTracker ??= createQuotaLimitTracker());
}

experimental_registerAcpDialect(
  createAntigravityDialect(
    () => lastConfiguredAgyExecutable,
    () => lastContributedEnv,
  ),
);

onToolUpdate((event) => {
  const rawInput = isRecord(event.rawInput) ? event.rawInput : undefined;
  getBackgroundTracker().recordToolEvent({ ...event, rawInput });
});

// Скрываем сырой селектор mode из каталога моделей и bb/session-options (режимами управляют /plan и селектор прав BB).
function hideNativeMode(options: NonNullable<AvailableModel["sessionOptions"]>) {
  return options.filter((opt) => !(opt?.id === "mode" && opt.type === "select"));
}

function presentModeControlMessage(message: Record<string, unknown>): boolean {
  let modified = false;
  const result = isRecord(message["result"]) ? message["result"] : null;
  for (const catalog of [result?.["models"], result?.["selectedOnlyModels"]]) {
    if (!Array.isArray(catalog)) continue;
    for (const model of catalog) {
      if (!isRecord(model) || !Array.isArray(model["sessionOptions"])) continue;
      const filtered = hideNativeMode(model["sessionOptions"] as NonNullable<AvailableModel["sessionOptions"]>);
      if (filtered.length !== model["sessionOptions"].length) {
        model["sessionOptions"] = filtered;
        modified = true;
      }
    }
  }
  const params = isRecord(message["params"]) ? message["params"] : null;
  for (const delta of Array.isArray(params?.["deltas"]) ? params["deltas"] : []) {
    if (
      isRecord(delta) &&
      delta["kind"] === "extension.state" &&
      delta["extensionKind"] === "bb/session-options" &&
      isRecord(delta["payload"]) &&
      Array.isArray(delta["payload"]["options"])
    ) {
      const opts = delta["payload"]["options"] as NonNullable<AvailableModel["sessionOptions"]>;
      const filtered = hideNativeMode(opts);
      if (filtered.length !== opts.length) {
        delta["payload"]["options"] = filtered;
        modified = true;
      }
    }
  }
  return modified;
}

const assistantTextClose = {
  kind: "item.textClose",
  key: { channel: "assistant" },
  channel: "agentMessage",
} as const;

const STREAM_RESET_KINDS = new Set(["turn.boundary", "session.reset", "session.ended"]);
const STREAM_INTERRUPTING_KINDS = new Set(["input.accepted", "input.provider", "turn.open"]);

export function closeOpenAssistantStream<Delta extends GenericDelta>(
  threadId: string,
  deltas: readonly Delta[],
  openStreams: Set<string>,
): readonly (Delta | typeof assistantTextClose)[] {
  let ordered: (Delta | typeof assistantTextClose)[] | undefined;
  for (const [index, delta] of deltas.entries()) {
    const kind = delta?.kind;
    if (typeof kind === "string" && STREAM_RESET_KINDS.has(kind)) {
      openStreams.delete(threadId);
    } else if (delta?.channel === "agentMessage") {
      if (kind === "item.textDelta") openStreams.add(threadId);
      if (kind === "item.textClose") openStreams.delete(threadId);
    } else if (
      ((typeof kind === "string" && STREAM_INTERRUPTING_KINDS.has(kind)) ||
        (kind === "item.textDelta" && typeof delta.channel === "string" && delta.channel !== "agentMessage")) &&
      openStreams.delete(threadId)
    ) {
      ordered ??= deltas.slice(0, index);
      ordered.push(assistantTextClose);
    }
    ordered?.push(delta);
  }
  return ordered ?? deltas;
}

function recordProviderThreadBinding(message: Record<string, unknown>): void {
  const params = isRecord(message["params"]) ? message["params"] : null;
  const threadId = typeof params?.["threadId"] === "string" ? params["threadId"] : null;
  if (!threadId) return;
  const appDataDir = threadAppDataDirs.get(threadId);
  if (!appDataDir) return;

  if (
    (message["method"] === "thread/identity" || message["method"] === "session/replaced") &&
    typeof params?.["providerThreadId"] === "string"
  ) {
    providerThreadAppDataDirs.set(params["providerThreadId"], appDataDir);
  }
  if (message["method"] === "thread/delta" && Array.isArray(params?.["deltas"])) {
    for (const d of params["deltas"]) {
      if (isRecord(d) && d["kind"] === "thread.identity" && typeof d["providerThreadId"] === "string") {
        providerThreadAppDataDirs.set(d["providerThreadId"], appDataDir);
      }
    }
  }
}

function processBridgeOutputLine(line: string): string[] {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return [line];
  }
  if (!isRecord(message)) return [line];

  recordProviderThreadBinding(message);
  const modesChanged = presentModeControlMessage(message);
  const descriptionsChanged = applyThreadCommandDescriptionMessage(message, commandDescriptionsThreads);

  let tasksChanged = false;
  let streamChanged = false;
  const params = isRecord(message["params"]) ? message["params"] : null;
  if (
    message["method"] === "thread/delta" &&
    typeof params?.["threadId"] === "string" &&
    Array.isArray(params["deltas"])
  ) {
    tasksChanged = getBackgroundTracker().processStdoutMessage(message);
    const currentDeltas = params["deltas"] as GenericDelta[];
    const closedStream = closeOpenAssistantStream(params["threadId"], currentDeltas, openAssistantStreams);
    const quotaChecked = getQuotaTracker().processDeltas(params["threadId"], closedStream);
    streamChanged = quotaChecked !== currentDeltas;
    if (streamChanged) {
      params["deltas"] = quotaChecked as unknown[];
    }
  }

  const compactionChanged = getCompactionTracker().processStdoutMessage(message);
  return [
    modesChanged || descriptionsChanged || tasksChanged || streamChanged || compactionChanged
      ? JSON.stringify(message)
      : line,
  ];
}

function createJsonlTransform(transformLines: (line: string) => string[]) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const emit = (stream: Transform, line: string, trailingNewline: boolean) => {
    let lines: string[];
    try {
      lines = transformLines(line);
    } catch {
      lines = [line];
    }
    for (const out of lines) {
      stream.push(trailingNewline ? `${out}\n` : out);
    }
  };
  return new Transform({
    transform(chunk, _enc, done) {
      pending += decoder.write(chunk);
      let end: number;
      while ((end = pending.indexOf("\n")) !== -1) {
        emit(this, pending.slice(0, end), true);
        pending = pending.slice(end + 1);
      }
      done();
    },
    flush(done) {
      pending += decoder.end();
      if (pending) emit(this, pending, false);
      done();
    },
  });
}

function ensureStdoutFilterInstalled(): void {
  if (installedStdoutWrapper && process.stdout.write === installedStdoutWrapper) {
    return;
  }
  const currentWrite = process.stdout.write.bind(process.stdout);
  downstreamStdoutWrite = currentWrite;
  const stream = createJsonlTransform(processBridgeOutputLine);
  stream.on("data", (chunk) => {
    downstreamStdoutWrite?.(chunk);
  });
  const wrapper = ((chunk: unknown, encodingOrCb?: unknown, cb?: unknown) =>
    stream.write(chunk, encodingOrCb as BufferEncoding, cb as (error?: Error | null) => void)) as typeof process.stdout.write;
  installedStdoutWrapper = wrapper;
  process.stdout.write = wrapper;
}

export type PermissionModeValue = "accept-edits" | "auto" | "full";

interface LivePermissionModeRecord {
  permissionMode: PermissionModeValue;
  explicit: boolean;
  updatedAt: number;
}

function readLivePermissionModeRecord(
  homeDir: string,
  threadId: string,
): LivePermissionModeRecord | null {
  const safeId = threadId.replace(/[^A-Za-z0-9_-]/g, "_");
  if (!safeId) return null;
  const target = join(homeDir, DEFAULT_LIVE_MODES_DIR_REL, `${safeId}.json`);
  if (!existsSync(target)) return null;
  try {
    const parsed = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>;
    const mode = parsed?.["permissionMode"];
    if (mode !== "accept-edits" && mode !== "auto" && mode !== "full") return null;
    return {
      permissionMode: mode,
      explicit: parsed?.["explicit"] === true,
      updatedAt: typeof parsed?.["updatedAt"] === "number" ? parsed["updatedAt"] : 0,
    };
  } catch {
    return null;
  }
}

export function writeLivePermissionModeFile(
  homeDir: string,
  threadId: string,
  permissionMode: PermissionModeValue,
  explicit = true,
): void {
  const safeId = threadId.replace(/[^A-Za-z0-9_-]/g, "_");
  if (!safeId) return;
  try {
    const dir = join(homeDir, DEFAULT_LIVE_MODES_DIR_REL);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, `${safeId}.json`);
    const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(
      tmp,
      JSON.stringify({ permissionMode, explicit, updatedAt: Date.now() }),
      "utf8",
    );
    renameSync(tmp, target);
  } catch {
    // не роняем запуск/ход из-за файловой ошибки кэша
  }
}

function reconcileTurnPermissionMode(
  homeDir: string,
  threadId: string,
  rawPermMode: unknown,
): PermissionModeValue {
  const incoming: PermissionModeValue | null =
    rawPermMode === "accept-edits" || rawPermMode === "auto" || rawPermMode === "full"
      ? rawPermMode
      : null;

  if (!threadId) {
    return incoming ?? "auto";
  }

  // Если сам ход пришёл с full — фиксируем как явный выбор пользователя
  if (incoming === "full") {
    writeLivePermissionModeFile(homeDir, threadId, "full", true);
    return "full";
  }

  // Если пользователь уже явно выставил режим для этого треда через селектор BB (например, Full access посреди хода),
  // не даём унаследованному auto от формы GenUI или негидрированной вкладки перезатереть выбор.
  const existing = readLivePermissionModeRecord(homeDir, threadId);
  if (existing?.explicit) {
    return existing.permissionMode;
  }

  if (incoming) {
    writeLivePermissionModeFile(homeDir, threadId, incoming, false);
    return incoming;
  }

  return existing?.permissionMode ?? "auto";
}

const SESSION_LAUNCH_METHODS = new Set([
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
  "turn/steer",
  "model/list",
]);

const DIRECT_AGY_METHODS = new Set([
  "provider/health",
  "provider/usage",
  "provider/installation/status",
  "provider/installation/run",
]);

function ensureHooksForSession(
  settings: AntigravityBridgeSettings,
  runtime: RuntimePaths,
  homeDir: string,
  electronRunAsNode: boolean,
): void {
  if (!settings.useProxy) return;
  if (!settings.autoInstallSubagentHook && !settings.autoInstallClaudeHooksBridge) return;
  const hooksPath = join(homeDir, ".gemini", "config", "hooks.json");
  const fingerprint = `${hooksPath}:${runtime.runtimeDir}:${settings.autoInstallSubagentHook}:${settings.autoInstallClaudeHooksBridge}:${electronRunAsNode}`;
  if (lastHooksFingerprint === fingerprint) return;
  try {
    reconcileHooks({
      hooksPath,
      runtime,
      electronRunAsNode,
      enableSubagentHook: settings.autoInstallSubagentHook,
      enableClaudeHooksBridge: settings.autoInstallClaudeHooksBridge,
    });
    lastHooksFingerprint = fingerprint;
  } catch {
    // ошибка записи hooks.json не должна ронять запуск треда
  }
}

export async function rewriteBridgeRequestLine(
  line: string,
  options?: {
    dataDir?: string | null;
    homeDir?: string;
    isElectronRuntime?: boolean;
    resolveExecutable?: (explicit?: string) => Promise<string | null>;
  },
): Promise<string> {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return line;
  }
  if (!isRecord(msg) || typeof msg["method"] !== "string" || !isRecord(msg["params"])) {
    return line;
  }

  const method = msg["method"];
  const params = msg["params"];

  if (method === "skills/configure") {
    const roots = parseSkillRoots(params["roots"]);
    if (roots !== undefined) configuredSkillRoots = roots;
    return line;
  }

  if (method === "thread/stop" || method === "thread/discard") {
    const tid = typeof params["threadId"] === "string" ? params["threadId"] : "";
    if (tid) {
      commandDescriptionsThreads.delete(tid);
      openAssistantStreams.delete(tid);
      if (method === "thread/discard") {
        threadAppDataDirs.delete(tid);
        getQuotaTracker().forgetThread(tid);
      }
      const stateDir = options?.dataDir
        ? join(resolve(options.dataDir), "instructions")
        : join(options?.homeDir ?? homedir(), DEFAULT_INSTRUCTIONS_DIR_REL);
      clearPendingInstructions(stateDir, tid);
    }
    return line;
  }

  if (!SESSION_LAUNCH_METHODS.has(method) && !DIRECT_AGY_METHODS.has(method)) {
    return line;
  }

  const home = options?.homeDir ?? homedir();
  const effectiveDataDir = options?.dataDir ?? bridgeDataDir;
  const hasNestedOptions = SESSION_LAUNCH_METHODS.has(method) && isRecord(params["options"]);
  const optionsContainer = hasNestedOptions ? { ...(params["options"] as Record<string, unknown>) } : null;
  const requestEnvVars = isRecord(optionsContainer?.["envVars"])
    ? toStringRecord(optionsContainer["envVars"])
    : isRecord(params["envVars"])
      ? toStringRecord(params["envVars"])
      : {};
  const resolvedThreadId =
    typeof params["threadId"] === "string" && params["threadId"]
      ? params["threadId"]
      : requestEnvVars["BB_THREAD_ID"] || "";

  const rawPermMode = optionsContainer?.["permissionMode"];
  const effectivePermMode = reconcileTurnPermissionMode(home, resolvedThreadId, rawPermMode);

  if (optionsContainer && effectivePermMode === "full" && optionsContainer["permissionMode"] !== "full") {
    // Повышаем унаследованный режим хода до настоящего Full access, чтобы ACP-мост запустил agy с --dangerously-skip-permissions.
    optionsContainer["permissionMode"] = "full";
    optionsContainer["permissionScope"] = "full";
    optionsContainer["approvalReviewer"] = null;
    optionsContainer["permissionEscalation"] = null;
  } else if (optionsContainer && optionsContainer["permissionMode"] === "auto") {
    optionsContainer["permissionMode"] = "accept-edits";
    optionsContainer["permissionScope"] = "workspace";
    optionsContainer["approvalReviewer"] = "user";
    if (
      optionsContainer["permissionEscalation"] !== "ask" &&
      optionsContainer["permissionEscalation"] !== "deny"
    ) {
      optionsContainer["permissionEscalation"] = "ask";
    }
  }
  const rawProviderOptions = hasNestedOptions
    ? optionsContainer?.["providerOptions"]
    : params["providerOptions"];
  const providerOptions = isRecord(rawProviderOptions) ? { ...rawProviderOptions } : {};

  const applyProviderOptions = (nextProviderOptions: Record<string, unknown>): string =>
    JSON.stringify({
      ...msg,
      params: hasNestedOptions
        ? {
            ...params,
            options: {
              ...optionsContainer,
              providerOptions: nextProviderOptions,
            },
          }
        : {
            ...params,
            providerOptions: nextProviderOptions,
          },
    });

  const rawSettings = providerOptions["antigravitySettings"];
  const parsedSettings = antigravityBridgeSettingsSchema.safeParse(rawSettings ?? {});
  const settings: AntigravityBridgeSettings = parsedSettings.success
    ? parsedSettings.data
    : antigravityBridgeSettingsSchema.parse({});

  if (resolvedThreadId) {
    commandDescriptionsThreads.set(resolvedThreadId, settings.commandDescriptionsEnabled !== false);
  }

  lastConfiguredAgyExecutable = settings.agyExecutable || undefined;

  const resolveExec = options?.resolveExecutable ?? ((explicit) => resolveAgyExecutable(explicit, options?.homeDir));
  const resolvedAgy = await resolveExec(settings.agyExecutable);

  const baseLaunch = isRecord(providerOptions["acpLaunchSpec"])
    ? { ...providerOptions["acpLaunchSpec"] }
    : { displayName: "Antigravity", command: "agy", args: ["acp"], env: {} };
  const launchEnv = isRecord(baseLaunch["env"]) ? toStringRecord(baseLaunch["env"]) : {};
  const baseEnv: Record<string, string> = sanitizeProbeEnv({
    ...launchEnv,
    ...requestEnvVars,
  });
  if (Object.keys(baseEnv).length > 0) {
    lastContributedEnv = baseEnv;
  }

  const profileArgs = resolveAntigravityProfileArgsFromEnv({ ...process.env, ...baseEnv });
  const appDataDir = resolveAgyAppDataDir(profileArgs, home);
  if (resolvedThreadId) {
    threadAppDataDirs.set(resolvedThreadId, appDataDir);
    if (typeof params["providerThreadId"] === "string") {
      providerThreadAppDataDirs.set(params["providerThreadId"], appDataDir);
    }
  }

  if (DIRECT_AGY_METHODS.has(method) || !settings.useProxy || !resolvedAgy) {
    providerOptions["acpDialect"] = ANTIGRAVITY_DIALECT_ID;
    providerOptions["acpLaunchSpec"] = {
      ...baseLaunch,
      displayName: typeof baseLaunch["displayName"] === "string" ? baseLaunch["displayName"] : "Antigravity",
      command: resolvedAgy ?? (settings.agyExecutable.trim() || "agy"),
      args: ["acp", ...(settings.cliSandbox ? ["--sandbox"] : []), ...profileArgs],
      permissionCli: {
        full: ["--dangerously-skip-permissions"],
        insertAfterArgs: 1,
      },
      env: baseEnv,
    };
    return applyProviderOptions(providerOptions);
  }

  const electronRuntime = options?.isElectronRuntime ?? isElectronNodeRuntime();
  const runtime = ensureRuntime(effectiveDataDir);
  ensureHooksForSession(settings, runtime, home, electronRuntime);

  const instructionsDir = effectiveDataDir
    ? join(resolve(effectiveDataDir), "instructions")
    : join(home, DEFAULT_INSTRUCTIONS_DIR_REL);
  if (resolvedThreadId) {
    if (method === "thread/start") {
      clearPendingInstructions(instructionsDir, resolvedThreadId);
    } else if (method === "thread/resume" || method === "thread/fork") {
      const freshInstructions = composeSessionInstructions(
        optionsContainer?.["instructions"],
        configuredSkillRoots,
      );
      if (freshInstructions) {
        writePendingInstructions(instructionsDir, resolvedThreadId, freshInstructions);
      } else {
        clearPendingInstructions(instructionsDir, resolvedThreadId);
      }
    }
  }

  const stableHostCopy = ensureStableHostFileCopy(HOST_FILE, effectiveDataDir);
  const agySessionArgs = [
    "acp",
    "--disable-telemetry",
    "--process-per-session",
    ...(settings.cliSandbox ? ["--sandbox"] : []),
    ...profileArgs,
  ];

  const proxyEnv: Record<string, string> = {
    ...baseEnv,
    ...(electronRuntime ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    AGY_APP_DATA_DIR: appDataDir,
    AGY_PROXY_STATE_DIR: instructionsDir,
    ...(stableHostCopy ? { AGY_PROXY_STABLE_HOST_FILE: stableHostCopy } : {}),
    AGY_PROXY_MODE: settings.defaultSessionMode === "off" ? "" : settings.defaultSessionMode,
    AGY_PROXY_INIT_PERM_MODE: effectivePermMode,
    AGY_PROXY_IDLE_SEC: String(settings.idleHoldSec),
    AGY_PROXY_MAX_HOLD_SEC: String(settings.maxHoldSec),
    AGY_PROXY_AUTH_RETRIES: String(settings.authRetries),
    AGY_PROXY_SOCK_DIR: baseEnv["AGY_PROXY_SOCK_DIR"] ?? join(home, DEFAULT_SOCK_DIR_REL),
    AGY_PROXY_LIVE_MODES_DIR: baseEnv["AGY_PROXY_LIVE_MODES_DIR"] ?? join(home, DEFAULT_LIVE_MODES_DIR_REL),
    ...(resolvedThreadId ? { AGY_PROXY_BB_THREAD_ID: resolvedThreadId } : {}),
    AGY_PROXY_LOG: baseEnv["AGY_PROXY_LOG"] ?? join(home, DEFAULT_LOG_DIR_REL, "proxy.log"),
  };

  providerOptions["acpDialect"] = ANTIGRAVITY_DIALECT_ID;
  providerOptions["acpLaunchSpec"] = {
    ...baseLaunch,
    displayName: typeof baseLaunch["displayName"] === "string" ? baseLaunch["displayName"] : "Antigravity",
    command: process.execPath,
    args: [runtime.proxyScript, "--", resolvedAgy, ...agySessionArgs],
    permissionCli: {
      full: ["--dangerously-skip-permissions"],
      insertAfterArgs: 4,
    },
    env: proxyEnv,
  };

  return applyProviderOptions(providerOptions);
}

async function handleMaintenanceRpcIfApplicable(parsed: unknown): Promise<boolean> {
  if (!isRecord(parsed)) return false;
  const method = parsed["method"];
  if (
    method !== "provider/health" &&
    method !== "provider/installation/status" &&
    method !== "provider/installation/run"
  ) {
    return false;
  }
  const id = parsed["id"];
  if (typeof id !== "string" && typeof id !== "number") return false;
  const params = isRecord(parsed["params"]) ? parsed["params"] : {};
  const providerOptions = isRecord(params["providerOptions"]) ? params["providerOptions"] : {};
  const launchSpec = isRecord(providerOptions["acpLaunchSpec"]) ? providerOptions["acpLaunchSpec"] : {};
  const rawSettings = isRecord(providerOptions["antigravitySettings"])
    ? providerOptions["antigravitySettings"]
    : {};
  const agyExecutable =
    typeof rawSettings["agyExecutable"] === "string" && rawSettings["agyExecutable"].trim()
      ? rawSettings["agyExecutable"].trim()
      : typeof launchSpec["command"] === "string" && launchSpec["command"] !== "agy"
        ? launchSpec["command"]
        : undefined;
  const envVars = {
    ...toStringRecord(launchSpec["env"]),
    ...toStringRecord(params["envVars"]),
  };
  const probeOptions = {
    agyExecutable,
    cwd: typeof params["cwd"] === "string" ? params["cwd"] : undefined,
    env: sanitizeProbeEnv({ ...process.env, ...envVars }),
  };

  if (method === "provider/health") {
    try {
      const result = await readAntigravityHealth(probeOptions);
      emitRawJsonRpcLine({ jsonrpc: "2.0", id, result });
    } catch (error) {
      emitRawJsonRpcLine({
        jsonrpc: "2.0",
        id,
        result: {
          supported: true,
          health: {
            status: "unknown",
            statusMessage: error instanceof Error ? error.message : "Ошибка проверки CLI Antigravity.",
            accountEmail: null,
            planLabel: null,
            installedVersion: null,
            minimumSupportedVersion: MINIMUM_SUPPORTED_AGY_VERSION,
            canInstall: false,
            canUpdate: false,
            loginCommand: AGY_LOGIN_COMMAND,
            localLoginCommand: AGY_LOGIN_COMMAND,
          },
        },
      });
    }
    return true;
  }

  if (method === "provider/installation/status") {
    try {
      const checkUpdates = typeof params["checkUpdates"] === "boolean" ? params["checkUpdates"] : true;
      const result = await readAntigravityInstallationStatus({ ...probeOptions, checkUpdates });
      emitRawJsonRpcLine({ jsonrpc: "2.0", id, result });
    } catch (error) {
      emitRawJsonRpcLine({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : "Не удалось проверить установку Antigravity CLI.",
        },
      });
    }
    return true;
  }

  const action = params["action"] === "install" ? "install" : "update";
  try {
    const result = await planAntigravityInstallationRun(action, probeOptions);
    emitRawJsonRpcLine({ jsonrpc: "2.0", id, result });
  } catch (error) {
    emitRawJsonRpcLine({
      jsonrpc: "2.0",
      id,
      result: {
        available: false,
        message: error instanceof Error ? error.message : "Не удалось подготовить установку/обновление agy.",
      },
    });
  }
  return true;
}

function disposeBridgeTrackers(): void {
  backgroundTracker?.dispose();
  backgroundTracker = null;
  compactionTracker?.dispose();
  compactionTracker = null;
  quotaTracker?.dispose();
  quotaTracker = null;
  openAssistantStreams.clear();
}

// Последовательная очередь строк, чтобы асинхронное разрешение пути agy никогда не меняло порядок запросов JSON-RPC.
let lineChain: Promise<void> = Promise.resolve();

export const experimental_providerBridge = experimental_defineProviderBridge({
  start(context: ProviderBridgeContext) {
    bridgeDataDir = context.dataDir;
    ensureRuntime(context.dataDir);
    ensureStableHostFileCopy(HOST_FILE, context.dataDir);
    experimental_acpProviderBridge.start?.(context);
  },
  handleLine(line: string) {
    lineChain = lineChain
      .catch(() => {})
      .then(async () => {
        ensureStdoutFilterInstalled();
        const rewritten = await rewriteBridgeRequestLine(line);
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(rewritten);
        } catch {
          parsed = null;
        }
        if (await handleMaintenanceRpcIfApplicable(parsed)) {
          return;
        }
        if (isRecord(parsed)) {
          const tid = isRecord(parsed["params"]) && typeof parsed["params"]["threadId"] === "string"
            ? parsed["params"]["threadId"]
            : undefined;
          getCompactionTracker().handleInboundRequest(
            parsed,
            tid ? threadAppDataDirs.get(tid) : undefined,
          );
          const closeDeltas = getBackgroundTracker().handleInboundRequest(parsed);
          if (closeDeltas.length > 0 && tid) {
            emitRawJsonRpcLine({
              jsonrpc: "2.0",
              method: "thread/delta",
              params: { threadId: tid, deltas: closeDeltas },
            });
          }
        }
        experimental_acpProviderBridge.handleLine(rewritten);
      });
  },
  onClose() {
    disposeBridgeTrackers();
    experimental_acpProviderBridge.onClose?.();
  },
  onSigterm() {
    disposeBridgeTrackers();
    experimental_acpProviderBridge.onSigterm?.();
  },
  onSigint() {
    disposeBridgeTrackers();
    experimental_acpProviderBridge.onSigint?.();
  },
});

export default experimental_defineHostEntry({
  contract: antigravityHostContract,
  handlers: {
    status: async (input, context) => {
      const runtime = ensureRuntime(context.experimental_paths.dataDir);
      const hooks = inspectHooks({ runtime });
      const agyPath = await resolveAgyExecutable(input.agyExecutable);
      const agyVersion = agyPath ? await readAgyVersion(agyPath) : null;

      if (!input.includeUsage) {
        return {
          agyPath,
          agyVersion,
          runtimeDir: runtime.runtimeDir,
          hooksPath: hooks.hooksPath,
          subagentHook: hooks.subagentHook,
          claudeHooksBridge: hooks.claudeHooksBridge,
          credits: null,
          usage: agyPath
            ? { status: "ok" as const, planLabel: null, windows: [] }
            : { status: "not_installed" as const },
        };
      }

      const [usageResult, credits] = await Promise.all([
        readAntigravityUsage({ agyExecutable: input.agyExecutable, bypassCache: true }),
        agyPath ? readAntigravityCredits({ agyExecutable: input.agyExecutable }) : Promise.resolve(null),
      ]);

      const usage = !usageResult.supported
        ? { status: "error" as const, message: "Чтение usage не поддерживается." }
        : usageResult.usage.status === "ok"
          ? {
              status: "ok" as const,
              planLabel: usageResult.usage.planLabel,
              windows: usageResult.usage.windows.map((w) => ({
                label: w.label,
                usedPercent: w.usedPercent,
                resetsAt: w.resetsAt,
              })),
            }
          : usageResult.usage.status === "error"
            ? { status: "error" as const, message: usageResult.usage.message }
            : { status: usageResult.usage.status };

      return {
        agyPath,
        agyVersion,
        runtimeDir: runtime.runtimeDir,
        hooksPath: hooks.hooksPath,
        subagentHook: hooks.subagentHook,
        claudeHooksBridge: hooks.claudeHooksBridge,
        credits,
        usage,
      };
    },
    setupHooks: async (input, context) => {
      const runtime = ensureRuntime(context.experimental_paths.dataDir);
      return reconcileHooks({
        runtime,
        electronRunAsNode: isElectronNodeRuntime(),
        enableSubagentHook: input.subagentHook,
        enableClaudeHooksBridge: input.claudeHooksBridge,
        force: input.force,
      });
    },
    removeHooks: async (_input, context) => {
      const runtime = ensureRuntime(context.experimental_paths.dataDir);
      return removeManagedHooks({ runtime });
    },
    discoverOAuthClient: async (input) => {
      return discoverInstalledAgyOAuthCandidates({
        agyExecutable: input.agyExecutable,
      });
    },
    setLivePermissionMode: async (input) => {
      writeLivePermissionModeFile(homedir(), input.threadId, input.permissionMode);
      return { ok: true };
    },
    readSwarmBoard: async (input) => {
      const id = input.providerThreadId.trim();
      return readSwarmBoard(id, {
        appDataDir: providerThreadAppDataDirs.get(id),
      });
    },
  },
});
