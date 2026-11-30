import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ACTIVITY_MJS, DANGER_MJS, PERMISSION_MJS } from "./scripts-core.js";
import { FORK_MJS } from "./scripts-fork.js";
import { AGY_CLAUDE_HOOKS_BRIDGE_MJS, AGY_PERMISSION_HOOK_MJS } from "./scripts-hooks.js";
import { PROMPT_IMAGES_MJS } from "./scripts-images.js";
import { AGY_ACP_PROXY_MJS, POLICY_MJS } from "./scripts-policy.js";
import { PROXY_MJS } from "./scripts-proxy.js";
import { RELAY_BRIDGE_MJS } from "./scripts-relay.js";

export interface RuntimePaths {
  runtimeDir: string;
  proxyScript: string;
  permissionHookScript: string;
  claudeHooksBridgeScript: string;
}

const FILES: ReadonlyArray<{ name: string; content: string; executable?: boolean }> = [
  { name: "danger.mjs", content: DANGER_MJS },
  { name: "permission.mjs", content: PERMISSION_MJS },
  { name: "activity.mjs", content: ACTIVITY_MJS },
  { name: "fork.mjs", content: FORK_MJS },
  { name: "prompt-images.mjs", content: PROMPT_IMAGES_MJS },
  { name: "policy.mjs", content: POLICY_MJS },
  { name: "relay-bridge.mjs", content: RELAY_BRIDGE_MJS },
  { name: "proxy.mjs", content: PROXY_MJS },
  { name: "agy-acp-proxy.mjs", content: AGY_ACP_PROXY_MJS, executable: true },
  { name: "agy-permission-hook.mjs", content: AGY_PERMISSION_HOOK_MJS, executable: true },
  { name: "agy-claude-hooks-bridge.mjs", content: AGY_CLAUDE_HOOKS_BRIDGE_MJS, executable: true },
];

export function defaultRuntimeDir(dataDir?: string | null, home = homedir()): string {
  return dataDir ? join(dataDir, "runtime") : join(home, ".cache", "bb-antigravity", "runtime");
}

function writeAtomicIfChanged(filePath: string, content: string, executable = false): void {
  if (existsSync(filePath)) {
    try {
      if (readFileSync(filePath, "utf8") === content) {
        if (executable && process.platform !== "win32") chmodSync(filePath, 0o755);
        return;
      }
    } catch {
      // перезапишем ниже
    }
  }
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: executable ? 0o755 : 0o644 });
  renameSync(tmpPath, filePath);
}

export function materializeRuntime(runtimeDir: string): RuntimePaths {
  mkdirSync(runtimeDir, { recursive: true });
  for (const file of FILES) {
    writeAtomicIfChanged(join(runtimeDir, file.name), file.content, file.executable === true);
  }
  return {
    runtimeDir,
    proxyScript: join(runtimeDir, "agy-acp-proxy.mjs"),
    permissionHookScript: join(runtimeDir, "agy-permission-hook.mjs"),
    claudeHooksBridgeScript: join(runtimeDir, "agy-claude-hooks-bridge.mjs"),
  };
}
