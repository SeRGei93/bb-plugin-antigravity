import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { HookState, HooksActionOutput } from "./contract.js";
import type { RuntimePaths } from "./runtime/materialize.js";

export const SUBAGENT_HOOK_KEY = "agy-acp-proxy-permissions";
export const CLAUDE_BRIDGE_HOOK_KEY = "claude-project-guards";

export function defaultHooksPath(home = homedir()): string {
  return join(home, ".gemini", "config", "hooks.json");
}

export function isElectronNodeRuntime(
  versions: NodeJS.ProcessVersions = process.versions,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    Boolean((versions as Record<string, string | undefined>)["electron"]) ||
    env["ELECTRON_RUN_AS_NODE"] === "1"
  );
}

function quoteShellArg(arg: string): string {
  return /[\s"'\\]/.test(arg) ? `"${arg.replace(/(["\\])/g, "\\$1")}"` : arg;
}

export function buildHookCommand(
  nodeExecPath: string,
  scriptPath: string,
  options?: { electronRunAsNode?: boolean; platform?: NodeJS.Platform },
): string {
  const base = `${quoteShellArg(nodeExecPath)} ${quoteShellArg(scriptPath)}`;
  const platform = options?.platform ?? process.platform;
  if (options?.electronRunAsNode && platform !== "win32") {
    return `ELECTRON_RUN_AS_NODE=1 ${base}`;
  }
  return base;
}

function extractScriptFromCommand(command: string): string | null {
  const tokens = command.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\S+/g);
  if (!tokens || tokens.length < 2) return null;
  const candidate = tokens.at(-1) ?? "";
  return candidate.replace(/^['"]|['"]$/g, "").replace(/\\(["\\])/g, "$1");
}

function readCommandFromGroup(entry: unknown): string | null {
  if (!entry || typeof entry !== "object") return null;
  const preToolUse = (entry as Record<string, unknown>)["PreToolUse"];
  if (!Array.isArray(preToolUse) || preToolUse.length === 0) return null;
  const firstGroup = preToolUse[0];
  if (!firstGroup || typeof firstGroup !== "object") return null;
  const hooks = (firstGroup as Record<string, unknown>)["hooks"];
  if (!Array.isArray(hooks) || hooks.length === 0) return null;
  const firstHook = hooks[0];
  if (!firstHook || typeof firstHook !== "object") return null;
  const cmd = (firstHook as Record<string, unknown>)["command"];
  return typeof cmd === "string" && cmd.trim() !== "" ? cmd : null;
}

function classifyHookEntry(entry: unknown, expectedScriptPath: string, runtimeDir: string): HookState {
  const cmd = readCommandFromGroup(entry);
  if (!cmd) return "missing";
  const scriptPath = extractScriptFromCommand(cmd);
  if (!scriptPath) return "missing";
  if (scriptPath === expectedScriptPath && existsSync(expectedScriptPath)) {
    return "installed";
  }
  // Старый путь внутри управляемого runtime-каталога плагина — нужно обновить
  if (
    scriptPath.includes("/plugins/antigravity/runtime/") ||
    scriptPath.includes("/bb-antigravity/runtime/") ||
    scriptPath.startsWith(runtimeDir)
  ) {
    return existsSync(scriptPath) && scriptPath === expectedScriptPath ? "installed" : "missing";
  }
  return existsSync(scriptPath) ? "external" : "missing";
}

function readHooksDocument(hooksPath: string): Record<string, unknown> {
  if (!existsSync(hooksPath)) return {};
  const raw = readFileSync(hooksPath, "utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Ожидался JSON-объект в ${hooksPath}`);
  }
  return { ...(parsed as Record<string, unknown>) };
}

function writeHooksDocument(hooksPath: string, doc: Record<string, unknown>): void {
  mkdirSync(dirname(hooksPath), { recursive: true });
  const tmpPath = `${hooksPath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  renameSync(tmpPath, hooksPath);
}

export function inspectHooks(args: {
  hooksPath?: string;
  runtime: RuntimePaths;
}): {
  hooksPath: string;
  subagentHook: HookState;
  claudeHooksBridge: HookState;
} {
  const hooksPath = args.hooksPath ?? defaultHooksPath();
  let doc: Record<string, unknown> = {};
  try {
    doc = readHooksDocument(hooksPath);
  } catch {
    return { hooksPath, subagentHook: "missing", claudeHooksBridge: "missing" };
  }
  return {
    hooksPath,
    subagentHook: classifyHookEntry(
      doc[SUBAGENT_HOOK_KEY],
      args.runtime.permissionHookScript,
      args.runtime.runtimeDir,
    ),
    claudeHooksBridge: classifyHookEntry(
      doc[CLAUDE_BRIDGE_HOOK_KEY],
      args.runtime.claudeHooksBridgeScript,
      args.runtime.runtimeDir,
    ),
  };
}

function needsElectronPrefixUpgrade(
  entry: unknown,
  expectedScriptPath: string,
  electronRunAsNode: boolean,
  platform: NodeJS.Platform,
): boolean {
  if (!electronRunAsNode || platform === "win32") return false;
  const cmd = readCommandFromGroup(entry);
  if (!cmd) return false;
  const scriptPath = extractScriptFromCommand(cmd);
  if (scriptPath !== expectedScriptPath) return false;
  return !cmd.startsWith("ELECTRON_RUN_AS_NODE=1 ");
}

export function reconcileHooks(args: {
  hooksPath?: string;
  nodeExecPath?: string;
  electronRunAsNode?: boolean;
  platform?: NodeJS.Platform;
  runtime: RuntimePaths;
  enableSubagentHook: boolean;
  enableClaudeHooksBridge: boolean;
  force?: boolean;
}): HooksActionOutput {
  const hooksPath = args.hooksPath ?? defaultHooksPath();
  const nodeExec = args.nodeExecPath ?? process.execPath;
  const platform = args.platform ?? process.platform;
  const electronRunAsNode =
    args.electronRunAsNode ?? (args.nodeExecPath === undefined && isElectronNodeRuntime());
  const doc = readHooksDocument(hooksPath);
  const before = JSON.stringify(doc);

  const subagentState = classifyHookEntry(
    doc[SUBAGENT_HOOK_KEY],
    args.runtime.permissionHookScript,
    args.runtime.runtimeDir,
  );
  if (
    args.enableSubagentHook &&
    (args.force === true ||
      subagentState === "missing" ||
      (subagentState === "installed" &&
        needsElectronPrefixUpgrade(
          doc[SUBAGENT_HOOK_KEY],
          args.runtime.permissionHookScript,
          electronRunAsNode,
          platform,
        )))
  ) {
    doc[SUBAGENT_HOOK_KEY] = {
      PreToolUse: [
        {
          matcher: "run_command",
          hooks: [
            {
              type: "command",
              command: buildHookCommand(nodeExec, args.runtime.permissionHookScript, {
                electronRunAsNode,
                platform,
              }),
              timeout: 900,
            },
          ],
        },
      ],
    };
  }

  const claudeState = classifyHookEntry(
    doc[CLAUDE_BRIDGE_HOOK_KEY],
    args.runtime.claudeHooksBridgeScript,
    args.runtime.runtimeDir,
  );
  if (
    args.enableClaudeHooksBridge &&
    (args.force === true ||
      claudeState === "missing" ||
      (claudeState === "installed" &&
        needsElectronPrefixUpgrade(
          doc[CLAUDE_BRIDGE_HOOK_KEY],
          args.runtime.claudeHooksBridgeScript,
          electronRunAsNode,
          platform,
        )))
  ) {
    doc[CLAUDE_BRIDGE_HOOK_KEY] = {
      PreToolUse: [
        {
          matcher: "run_command|edit_file|write_file",
          hooks: [
            {
              type: "command",
              command: buildHookCommand(nodeExec, args.runtime.claudeHooksBridgeScript, {
                electronRunAsNode,
                platform,
              }),
              timeout: 15,
            },
          ],
        },
      ],
    };
  }

  const changed = JSON.stringify(doc) !== before;
  if (changed) {
    writeHooksDocument(hooksPath, doc);
  }

  const current = inspectHooks({ hooksPath, runtime: args.runtime });
  return {
    hooksPath,
    runtimeDir: args.runtime.runtimeDir,
    subagentHook: current.subagentHook,
    claudeHooksBridge: current.claudeHooksBridge,
    changed,
  };
}

export function removeManagedHooks(args: {
  hooksPath?: string;
  runtime: RuntimePaths;
}): HooksActionOutput {
  const hooksPath = args.hooksPath ?? defaultHooksPath();
  if (!existsSync(hooksPath)) {
    return {
      hooksPath,
      runtimeDir: args.runtime.runtimeDir,
      subagentHook: "missing",
      claudeHooksBridge: "missing",
      changed: false,
    };
  }
  const doc = readHooksDocument(hooksPath);
  const before = JSON.stringify(doc);
  if (
    classifyHookEntry(
      doc[SUBAGENT_HOOK_KEY],
      args.runtime.permissionHookScript,
      args.runtime.runtimeDir,
    ) === "installed"
  ) {
    delete doc[SUBAGENT_HOOK_KEY];
  }
  if (
    classifyHookEntry(
      doc[CLAUDE_BRIDGE_HOOK_KEY],
      args.runtime.claudeHooksBridgeScript,
      args.runtime.runtimeDir,
    ) === "installed"
  ) {
    delete doc[CLAUDE_BRIDGE_HOOK_KEY];
  }
  const changed = JSON.stringify(doc) !== before;
  if (changed) {
    writeHooksDocument(hooksPath, doc);
  }
  const current = inspectHooks({ hooksPath, runtime: args.runtime });
  return {
    hooksPath,
    runtimeDir: args.runtime.runtimeDir,
    subagentHook: current.subagentHook,
    claudeHooksBridge: current.claudeHooksBridge,
    changed,
  };
}
