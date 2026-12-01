import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLAUDE_BRIDGE_HOOK_KEY,
  SUBAGENT_HOOK_KEY,
  buildHookCommand,
  inspectHooks,
  reconcileHooks,
  removeManagedHooks,
} from "./hooks.js";
import { materializeRuntime } from "./runtime/materialize.js";

describe("PreToolUse hooks management & Claude project bridge", () => {
  const tempDirs: string[] = [];
  const makeTmp = () => {
    const d = mkdtempSync(join(tmpdir(), "bb-agy-hooks-"));
    tempDirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("устанавливает, бережно сохраняет внешние и удаляет управляемые хуки в hooks.json", () => {
    const dir = makeTmp();
    const runtime = materializeRuntime(join(dir, "runtime"));
    const hooksPath = join(dir, ".gemini", "config", "hooks.json");

    expect(inspectHooks({ hooksPath, runtime })).toEqual({
      hooksPath,
      subagentHook: "missing",
      claudeHooksBridge: "missing",
    });

    const installed = reconcileHooks({
      hooksPath,
      runtime,
      enableSubagentHook: true,
      enableClaudeHooksBridge: true,
    });
    expect(installed.changed).toBe(true);
    expect(installed.subagentHook).toBe("installed");
    expect(installed.claudeHooksBridge).toBe("installed");

    // Внешний существующий скрипт не затирается без force: true
    const externalScript = join(dir, "custom-hook.mjs");
    writeFileSync(externalScript, "// external\n", "utf8");
    const doc = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    doc["user-custom-group"] = { PreToolUse: [] };
    doc[SUBAGENT_HOOK_KEY] = {
      PreToolUse: [
        {
          matcher: "run_command",
          hooks: [{ type: "command", command: `node ${externalScript}`, timeout: 900 }],
        },
      ],
    };
    writeFileSync(hooksPath, JSON.stringify(doc, null, 2), "utf8");

    const passive = reconcileHooks({
      hooksPath,
      runtime,
      enableSubagentHook: true,
      enableClaudeHooksBridge: true,
      force: false,
    });
    expect(passive.subagentHook).toBe("external");
    expect(passive.claudeHooksBridge).toBe("installed");

    // Удаление трогает только управляемый плагином хук, оставляя external и user-custom-group
    const removed = removeManagedHooks({ hooksPath, runtime });
    expect(removed.subagentHook).toBe("external");
    expect(removed.claudeHooksBridge).toBe("missing");
    const afterDoc = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    expect(afterDoc["user-custom-group"]).toEqual({ PreToolUse: [] });

    // С force: true внешний путь заменяется на встроенный runtime плагина
    const forced = reconcileHooks({
      hooksPath,
      runtime,
      enableSubagentHook: true,
      enableClaudeHooksBridge: true,
      force: true,
    });
    expect(forced.subagentHook).toBe("installed");
    expect(forced.claudeHooksBridge).toBe("installed");
  });

  it("мост agy-claude-hooks-bridge блокирует запрещённые команды по .claude/settings.json", () => {
    const dir = makeTmp();
    const runtime = materializeRuntime(join(dir, "runtime"));
    const projectDir = join(dir, "project");
    mkdirSync(join(projectDir, ".claude"), { recursive: true });

    const guardScript = join(projectDir, ".claude", "guard.sh");
    writeFileSync(
      guardScript,
      `#!/bin/sh
INPUT=$(cat)
echo "$INPUT" | grep -q "forbidden-cmd" && { echo "Команда запрещена правилом проекта" >&2; exit 2; }
exit 0
`,
      "utf8",
    );
    chmodSync(guardScript, 0o755);

    writeFileSync(
      join(projectDir, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: guardScript, timeout: 5 }],
            },
          ],
        },
      }),
      "utf8",
    );

    const denyRun = spawnSync(process.execPath, [runtime.claudeHooksBridgeScript], {
      input: JSON.stringify({
        conversationId: "conv-12345678",
        cwd: projectDir,
        toolCall: { name: "run_command", args: { CommandLine: "echo forbidden-cmd" } },
      }),
      env: { ...process.env, AGY_HOOK_LOG: join(dir, "hook.log") },
      encoding: "utf8",
    });
    expect(JSON.parse(denyRun.stdout)).toEqual({
      decision: "deny",
      reason: "Команда запрещена правилом проекта",
    });

    const allowRun = spawnSync(process.execPath, [runtime.claudeHooksBridgeScript], {
      input: JSON.stringify({
        conversationId: "conv-12345678",
        cwd: projectDir,
        toolCall: { name: "run_command", args: { CommandLine: "echo safe-cmd" } },
      }),
      env: { ...process.env, AGY_HOOK_LOG: join(dir, "hook.log") },
      encoding: "utf8",
    });
    expect(JSON.parse(allowRun.stdout)).toEqual({ decision: "ask" });
  });

  it("buildHookCommand добавляет ELECTRON_RUN_AS_NODE=1 только на POSIX при electronRunAsNode", () => {
    expect(
      buildHookCommand("/Applications/bb.app/Contents/MacOS/bb", "/tmp/hook.mjs", {
        electronRunAsNode: true,
        platform: "darwin",
      }),
    ).toBe("ELECTRON_RUN_AS_NODE=1 /Applications/bb.app/Contents/MacOS/bb /tmp/hook.mjs");

    expect(
      buildHookCommand("C:/Program Files/bb/bb.exe", "C:/tmp/hook.mjs", {
        electronRunAsNode: true,
        platform: "win32",
      }),
    ).toBe('"C:/Program Files/bb/bb.exe" C:/tmp/hook.mjs');

    expect(
      buildHookCommand("/usr/local/bin/node", "/tmp/hook.mjs", {
        electronRunAsNode: false,
        platform: "darwin",
      }),
    ).toBe("/usr/local/bin/node /tmp/hook.mjs");
  });

  it("reconcileHooks автоматически обновляет управляемые Electron-хуки без ELECTRON_RUN_AS_NODE=1, не трогая external", () => {
    const dir = makeTmp();
    const runtime = materializeRuntime(join(dir, "runtime"));
    const hooksPath = join(dir, ".gemini", "config", "hooks.json");
    const externalScript = join(dir, "external-guard.mjs");
    writeFileSync(externalScript, "// external\n", "utf8");

    mkdirSync(join(dir, ".gemini", "config"), { recursive: true });
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          [SUBAGENT_HOOK_KEY]: {
            PreToolUse: [
              {
                matcher: "run_command",
                hooks: [
                  {
                    type: "command",
                    command: `/Applications/bb.app/Contents/MacOS/bb ${runtime.permissionHookScript}`,
                    timeout: 900,
                  },
                ],
              },
            ],
          },
          [CLAUDE_BRIDGE_HOOK_KEY]: {
            PreToolUse: [
              {
                matcher: "run_command|edit_file|write_file",
                hooks: [
                  {
                    type: "command",
                    command: `node ${externalScript}`,
                    timeout: 15,
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const upgraded = reconcileHooks({
      hooksPath,
      nodeExecPath: "/Applications/bb.app/Contents/MacOS/bb",
      electronRunAsNode: true,
      platform: "darwin",
      runtime,
      enableSubagentHook: true,
      enableClaudeHooksBridge: true,
      force: false,
    });
    expect(upgraded.changed).toBe(true);
    expect(upgraded.subagentHook).toBe("installed");
    expect(upgraded.claudeHooksBridge).toBe("external");

    const doc = JSON.parse(readFileSync(hooksPath, "utf8")) as Record<string, any>;
    expect(doc[SUBAGENT_HOOK_KEY].PreToolUse[0].hooks[0].command).toBe(
      `ELECTRON_RUN_AS_NODE=1 /Applications/bb.app/Contents/MacOS/bb ${runtime.permissionHookScript}`,
    );
    expect(doc[CLAUDE_BRIDGE_HOOK_KEY].PreToolUse[0].hooks[0].command).toBe(
      `node ${externalScript}`,
    );

    expect(inspectHooks({ hooksPath, runtime })).toEqual({
      hooksPath,
      subagentHook: "installed",
      claudeHooksBridge: "external",
    });

    const idempotent = reconcileHooks({
      hooksPath,
      nodeExecPath: "/Applications/bb.app/Contents/MacOS/bb",
      electronRunAsNode: true,
      platform: "darwin",
      runtime,
      enableSubagentHook: true,
      enableClaudeHooksBridge: true,
      force: false,
    });
    expect(idempotent.changed).toBe(false);

    const removed = removeManagedHooks({ hooksPath, runtime });
    expect(removed.subagentHook).toBe("missing");
    expect(removed.claudeHooksBridge).toBe("external");
  });
});
