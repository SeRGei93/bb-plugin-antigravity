import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  experimental_defineProviderBridge,
  type ProviderBridgeContext,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  experimental_acpProviderBridge,
  experimental_registerAcpDialect,
} from "@get-bb/plugin-sdk/provider-bridge/acp";
import {
  ANTIGRAVITY_DIALECT_ID,
  DEFAULT_LIVE_MODES_DIR_REL,
  DEFAULT_LOG_DIR_REL,
  DEFAULT_SOCK_DIR_REL,
  antigravityBridgeSettingsSchema,
  antigravityHostContract,
  type AntigravityBridgeSettings,
} from "./contract.js";
import { createAntigravityDialect } from "./dialect.js";
import { inspectHooks, reconcileHooks, removeManagedHooks } from "./hooks.js";
import { defaultRuntimeDir, materializeRuntime, type RuntimePaths } from "./runtime/materialize.js";
import {
  discoverInstalledAgyOAuthCandidates,
  readAgyVersion,
  readAntigravityCredits,
  readAntigravityUsage,
  resolveAgyExecutable,
} from "./usage.js";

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

experimental_registerAcpDialect(
  createAntigravityDialect(
    () => lastConfiguredAgyExecutable,
    () => lastContributedEnv,
  ),
);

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

export function writeLivePermissionModeFile(
  homeDir: string,
  threadId: string,
  permissionMode: "accept-edits" | "auto" | "full",
): void {
  const safeId = threadId.replace(/[^A-Za-z0-9_-]/g, "_");
  if (!safeId) return;
  try {
    const dir = join(homeDir, DEFAULT_LIVE_MODES_DIR_REL);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, `${safeId}.json`);
    const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, JSON.stringify({ permissionMode, updatedAt: Date.now() }), "utf8");
    renameSync(tmp, target);
  } catch {
    // не роняем запуск/ход из-за файловой ошибки кэша
  }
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
): void {
  if (!settings.useProxy) return;
  if (!settings.autoInstallSubagentHook && !settings.autoInstallClaudeHooksBridge) return;
  const hooksPath = join(homeDir, ".gemini", "config", "hooks.json");
  const fingerprint = `${hooksPath}:${runtime.runtimeDir}:${settings.autoInstallSubagentHook}:${settings.autoInstallClaudeHooksBridge}`;
  if (lastHooksFingerprint === fingerprint) return;
  try {
    reconcileHooks({
      hooksPath,
      runtime,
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
  if (!SESSION_LAUNCH_METHODS.has(method) && !DIRECT_AGY_METHODS.has(method)) {
    return line;
  }

  const params = msg["params"];
  const home = options?.homeDir ?? homedir();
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
  const effectivePermMode: "accept-edits" | "auto" | "full" =
    rawPermMode === "accept-edits" || rawPermMode === "auto" || rawPermMode === "full"
      ? rawPermMode
      : "auto";
  if (
    resolvedThreadId &&
    (rawPermMode === "accept-edits" || rawPermMode === "auto" || rawPermMode === "full")
  ) {
    writeLivePermissionModeFile(home, resolvedThreadId, rawPermMode);
  }
  if (optionsContainer && optionsContainer["permissionMode"] === "auto") {
    // ACP-мост BB поддерживает только "accept-edits" (approvalReviewer: "user") и "full".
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
  const providerOptions = isRecord(rawProviderOptions)
    ? { ...rawProviderOptions }
    : {};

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

  lastConfiguredAgyExecutable = settings.agyExecutable || undefined;

  const resolveExec = options?.resolveExecutable ?? ((explicit) => resolveAgyExecutable(explicit, options?.homeDir));
  const resolvedAgy = await resolveExec(settings.agyExecutable);

  const baseLaunch = isRecord(providerOptions["acpLaunchSpec"])
    ? { ...providerOptions["acpLaunchSpec"] }
    : { displayName: "Antigravity", command: "agy", args: ["acp"], env: {} };
  const launchEnv = isRecord(baseLaunch["env"]) ? toStringRecord(baseLaunch["env"]) : {};
  const baseEnv: Record<string, string> = {
    ...launchEnv,
    ...requestEnvVars,
  };
  if (Object.keys(baseEnv).length > 0) {
    lastContributedEnv = baseEnv;
  }

  if (DIRECT_AGY_METHODS.has(method) || !settings.useProxy || !resolvedAgy) {
    providerOptions["acpDialect"] = ANTIGRAVITY_DIALECT_ID;
    providerOptions["acpLaunchSpec"] = {
      ...baseLaunch,
      displayName: typeof baseLaunch["displayName"] === "string" ? baseLaunch["displayName"] : "Antigravity",
      command: resolvedAgy ?? (settings.agyExecutable.trim() || "agy"),
      args: ["acp"],
      permissionCli: {
        full: ["--dangerously-skip-permissions"],
        insertAfterArgs: 1,
      },
      env: baseEnv,
    };
    return applyProviderOptions(providerOptions);
  }

  const runtime = ensureRuntime(options?.dataDir);
  ensureHooksForSession(settings, runtime, home);
  const proxyEnv: Record<string, string> = {
    ...baseEnv,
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
    args: [runtime.proxyScript, "--", resolvedAgy, "acp"],
    permissionCli: {
      full: ["--dangerously-skip-permissions"],
      insertAfterArgs: 4,
    },
    env: proxyEnv,
  };

  return applyProviderOptions(providerOptions);
}

// Последовательная очередь строк, чтобы асинхронное разрешение пути agy никогда не меняло порядок запросов JSON-RPC.
let lineChain: Promise<void> = Promise.resolve();

export const experimental_providerBridge = experimental_defineProviderBridge({
  start(context: ProviderBridgeContext) {
    bridgeDataDir = context.dataDir;
    ensureRuntime(context.dataDir);
    experimental_acpProviderBridge.start?.(context);
  },
  handleLine(line: string) {
    lineChain = lineChain
      .catch(() => {})
      .then(async () => {
        const rewritten = await rewriteBridgeRequestLine(line);
        experimental_acpProviderBridge.handleLine(rewritten);
      });
  },
  onClose() {
    experimental_acpProviderBridge.onClose?.();
  },
  onSigterm() {
    experimental_acpProviderBridge.onSigterm?.();
  },
  onSigint() {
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
  },
});
