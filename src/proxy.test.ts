import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { materializeRuntime } from "./runtime/materialize.js";
import { writeLivePermissionModeFile } from "./host.js";
import { DEFAULT_LIVE_MODES_DIR_REL } from "./contract.js";

const FAKE_ACP_AGENT = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const scenario = process.env.FAKE_SCENARIO ?? 'plain';
const brainDir = process.env.AGY_BRAIN_DIR;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
let mode = 'default';
let calls = 0;

function writeSteps(sid, steps) {
  const dir = join(brainDir, sid, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  for (const s of steps) appendFileSync(join(dir, 'transcript_full.jsonl'), JSON.stringify(s) + '\\n');
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 's1',
        modes: { currentModeId: mode, availableModes: [{ id: 'default' }, { id: 'auto' }] },
        configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'default' }, { value: 'auto' }] }],
      },
    });
    return;
  }
  if (msg.method === 'session/resume') {
    globalThis.__lastResumeMeta = msg.params?._meta ?? null;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: msg.params?.sessionId,
        configOptions: [
          {
            id: 'mode',
            category: 'mode',
            type: 'select',
            currentValue: mode,
            options: [{ value: 'default' }, { value: 'accept-edits' }, { value: 'auto' }, { value: 'plan' }],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    mode = msg.params.modeId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    calls += 1;
    const sid = msg.params.sessionId;
    if (scenario === 'mode') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mode:' + mode } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'echo-prompt') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: JSON.stringify(
                process.env.ECHO_WITH_META === '1'
                  ? { prompt: msg.params.prompt, meta: globalThis.__lastResumeMeta ?? null }
                  : msg.params.prompt,
              ),
            },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'busy-and-question') {
      send({
        jsonrpc: '2.0',
        id: 'elic-1',
        method: 'elicitation/create',
        params: { mode: 'form', message: 'The agent has a question.', schema: { type: 'object' } },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'executor has not processed the previous input yet' },
      });
      return;
    }
    if (scenario === 'fake-compact') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Я не умею сжимать' } },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'auth401' && calls === 1) {
      writeSteps(sid, [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: 'hi' },
        { step_index: 1, type: 'GENERIC', status: 'DONE', created_at: new Date().toISOString(), content: 'tool ok' },
      ]);
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ UNAUTHENTICATED (code 401): token expired' } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'auth401' && calls > 1) {
      writeSteps(sid, [{ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date().toISOString(), content: 'ok' }]);
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered:' + calls } } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'background') {
      const now = new Date().toISOString();
      writeSteps(sid, [
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: now, tool_calls: [{ name: 'run_command', args: {} }] },
        { step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: now, content: 'Tool is running as a background task with task id: t1\\nTask Description: build' },
        { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: now, content: 'started' },
      ]);
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      setTimeout(() => {
        writeSteps(sid, [
          { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date().toISOString(), content: 'Task id "t1" finished with result: ok' },
          { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date().toISOString(), content: 'done' },
        ]);
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'background-done' } } } });
      }, 250);
      return;
    }
    if (scenario === 'resume-and-check-ui') {
      send({
        jsonrpc: '2.0',
        id: 'perm-ui-1',
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: {
            toolCallId: 'tc-ui',
            title: 'Call check_ui',
            kind: 'other',
            rawInput: { language: 'ui', spec: 'Card("Demo", [])', toolSummary: 'Validate UI block' },
          },
          options: [
            { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      send({
        jsonrpc: '2.0',
        id: 'perm-edit-1',
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: {
            toolCallId: 'tc-edit',
            title: 'Edit README.md',
            kind: 'edit',
            rawInput: { Path: process.env.RESUME_EXPECTED_EDIT_PATH, Content: '# Updated' },
          },
          options: [
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      globalThis.__pendingPromptId = msg.id;
      globalThis.__pendingSid = sid;
      globalThis.__permAnswers = [];
      return;
    }
    if (scenario === 'denied-tool-abort') {
      const now = new Date().toISOString();
      writeSteps(sid, [
        {
          step_index: 85,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: now,
          tool_calls: [{ name: 'run_command', args: {} }, { name: 'mcp_bb-bridge_check_ui', args: {} }],
        },
        { step_index: 86, type: 'GENERIC', status: 'DONE', created_at: now, content: 'Command exited with code 1.' },
        {
          step_index: 87,
          type: 'GENERIC',
          status: 'ERROR',
          created_at: now,
          error: 'permission check failed for mcp "bb-bridge/check_ui": user denied permission for mcp(bb-bridge/check_ui)',
          content: 'Encountered error in step execution: permission check failed for mcp "bb-bridge/check_ui": user denied permission for mcp(bb-bridge/check_ui)',
        },
      ]);
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'stalled-step-no-bg') {
      const now = new Date().toISOString();
      writeSteps(sid, [
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: now, tool_calls: [{ name: 'read_file', args: {} }] },
        { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: now, content: 'file content' },
      ]);
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
  if (msg.method === undefined && (msg.id === 'perm-ui-1' || msg.id === 'perm-edit-1')) {
    globalThis.__permAnswers.push({ id: msg.id, mode, optionId: msg.result?.outcome?.optionId });
    if (globalThis.__permAnswers.length === 2) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: globalThis.__pendingSid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: JSON.stringify(globalThis.__permAnswers) },
          },
        },
      });
      send({ jsonrpc: '2.0', id: globalThis.__pendingPromptId, result: { stopReason: 'end_turn' } });
    }
  }
});
`;

describe("Встроенный agy-acp-proxy и хук субагентов", () => {
  const tempDirs: string[] = [];
  const makeTmp = () => {
    const d = mkdtempSync(join(tmpdir(), "bb-agy-proxy-"));
    tempDirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function startTestClient(scenario: string, extraEnv: Record<string, string> = {}) {
    const dir = makeTmp();
    const runtime = materializeRuntime(join(dir, "runtime"));
    const fakeAgent = join(dir, "fake-agent.mjs");
    writeFileSync(fakeAgent, FAKE_ACP_AGENT, "utf8");
    chmodSync(fakeAgent, 0o755);

    const brainDir = join(dir, "brain");
    const sockDir = join(dir, "sock");
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(sockDir, { recursive: true });

    const proc = spawn(
      process.execPath,
      [runtime.proxyScript, "--", process.execPath, fakeAgent],
      {
        env: {
          ...process.env,
          FAKE_SCENARIO: scenario,
          AGY_BRAIN_DIR: brainDir,
          AGY_PROXY_SOCK_DIR: sockDir,
          AGY_PROXY_LIVE_MODES_DIR: join(dir, "live-modes"),
          AGY_PROXY_BB_THREAD_ID: "test-thr",
          AGY_PROXY_LOG: join(dir, "proxy.log"),
          AGY_PROXY_POLL_SEC: "0.08",
          AGY_PROXY_SETTLE_SEC: "0.08",
          AGY_PROXY_QUIET_SEC: "0.2",
          AGY_PROXY_AUTH_RETRY_SEC: "0.08",
          ...extraEnv,
        },
        stdio: ["pipe", "pipe", "inherit"],
      },
    );

    const seen: Record<string, unknown>[] = [];
    const waiters: Array<{
      match: (m: Record<string, unknown>) => boolean;
      resolve: (m: Record<string, unknown>) => void;
    }> = [];

    createInterface({ input: proc.stdout }).on("line", (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      seen.push(msg);
      if (msg["method"] === "session/request_permission") {
        proc.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg["id"],
            result: { outcome: { outcome: "selected", optionId: "allow" } },
          })}\n`,
        );
      }
      for (const w of [...waiters]) {
        if (w.match(msg)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(msg);
        }
      }
    });

    const until = (match: (m: Record<string, unknown>) => boolean) => {
      const existing = seen.find(match);
      if (existing) return Promise.resolve(existing);
      return new Promise<Record<string, unknown>>((resolve) => waiters.push({ match, resolve }));
    };

    const send = (msg: Record<string, unknown>) =>
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);

    const texts = () =>
      seen
        .filter((m) => {
          const p = m["params"] as Record<string, unknown> | undefined;
          const u = p?.["update"] as Record<string, unknown> | undefined;
          return u?.["sessionUpdate"] === "agent_message_chunk";
        })
        .map((m) => {
          const p = m["params"] as { update: { content: { text: string } } };
          return p.update.content.text;
        });

    return { proc, runtime, brainDir, sockDir, seen, until, send, texts, close: () => proc.stdin.end() };
  }

  it("удерживает ход открытым до завершения фоновой задачи в brain", async () => {
    const c = startTestClient("background");
    c.send({ id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [] } });
    const done = await c.until((m) => m["id"] === 3 && Boolean(m["result"]));
    const doneIdx = c.seen.indexOf(done);
    const chunkIdx = c.seen.findIndex(
      (m) => ((m["params"] as { update?: { content?: { text?: string } } })?.update?.content?.text) === "background-done",
    );
    expect(chunkIdx).toBeGreaterThanOrEqual(0);
    expect(chunkIdx).toBeLessThan(doneIdx);
    c.close();
  });

  it("переводит сессию в auto, вырезает дублирующий селектор mode из ответа клиенту и не сбивает Full access вызовом set_mode(auto)", async () => {
    const c = startTestClient("mode");
    c.send({ id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } });
    const opened = (await c.until((m) => m["id"] === 2)) as {
      result: {
        modes?: unknown;
        configOptions: Array<{ id: string; currentValue: string }>;
      };
    };
    expect(opened.result.modes).toBeUndefined();
    expect(opened.result.configOptions).toEqual([]);

    c.send({ id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [] } });
    await c.until((m) => m["id"] === 3 && Boolean(m["result"]));
    expect(c.texts()).toEqual(["mode:auto"]);
    c.close();

    // В режиме Full access (--dangerously-skip-permissions) прокси НЕ должен слать set_mode("auto"),
    // иначе agy сбрасывает турбо-режим и возвращает песочницу Seatbelt
    const cFull = startTestClient("mode", { AGY_PROXY_INIT_PERM_MODE: "full" });
    cFull.send({ id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } });
    const openedFull = (await cFull.until((m) => m["id"] === 2)) as {
      result: {
        modes?: unknown;
        configOptions: Array<{ id: string; currentValue: string }>;
      };
    };
    expect(openedFull.result.modes).toBeUndefined();
    expect(openedFull.result.configOptions).toEqual([]);

    cFull.send({ id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [] } });
    await cFull.until((m) => m["id"] === 3 && Boolean(m["result"]));
    expect(cFull.texts()).toEqual(["mode:default"]);
    cFull.close();
  });

  it("автоматически восстанавливает ход после протухания OAuth 401", async () => {
    const c = startTestClient("auth401");
    c.send({ id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "go" }] } });
    await c.until((m) => m["id"] === 3 && Boolean(m["result"]));
    expect(c.texts()).toEqual(["recovered:2"]);
    c.close();
  });

  it("пробрасывает опасную команду субагента из хука в session/request_permission и подчитывает картинки в base64", async () => {
    const c = startTestClient("echo-prompt");
    const subDir = join(c.brainDir, "s1", ".system_generated", "subagents");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(subDir, "sub1.json"),
      JSON.stringify({ conversationId: "sub1", state: "SUBAGENT_STATE_ALIVE" }),
      "utf8",
    );

    const imgDir = makeTmp();
    const imgFile = join(imgDir, "pic.png");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    writeFileSync(imgFile, pngBytes);

    c.send({ id: 2, method: "session/new", params: { cwd: imgDir, mcpServers: [] } });
    await c.until((m) => m["id"] === 2);

    c.send({
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "s1",
        prompt: [
          { type: "text", text: "check" },
          { type: "localImage", path: "pic.png" },
        ],
      },
    });

    const hookDecision = await new Promise<{ decision: string }>((resolve) => {
      const h = spawn(process.execPath, [c.runtime.permissionHookScript], {
        env: {
          ...process.env,
          AGY_PROXY_SOCK_DIR: c.sockDir,
          AGY_HOOK_LOG: join(imgDir, "hook.log"),
        },
      });
      let out = "";
      h.stdout.on("data", (d) => (out += String(d)));
      h.on("close", () => resolve(JSON.parse(out) as { decision: string }));
      h.stdin.end(
        JSON.stringify({
          conversationId: "sub1",
          hookEventName: "PreToolUse",
          toolCall: { id: "tc1", name: "run_command", args: { CommandLine: "rm -rf dist" } },
        }),
      );
    });
    expect(hookDecision.decision).toBe("allow");

    // Завершаем субагента, чтобы прокси отпустил ход
    writeFileSync(
      join(subDir, "sub1.json"),
      JSON.stringify({ conversationId: "sub1", state: "SUBAGENT_STATE_KILLED" }),
      "utf8",
    );

    await c.until((m) => m["id"] === 3 && Boolean(m["result"]));
    const echoed = JSON.parse(c.texts()[0]!) as Array<Record<string, string>>;
    expect(echoed[1]).toEqual({
      type: "image",
      mimeType: "image/png",
      data: pngBytes.toString("base64"),
    });
    c.close();
  });

  it("в режиме auto сам одобряет безопасные чтения/ls вне воркспейса, спрашивает про git push/rm -rf и подхватывает Full access на лету", async () => {
    const root = makeTmp();
    const runtime = materializeRuntime(join(root, "runtime"));
    const policy = (await import(join(runtime.runtimeDir, "policy.mjs"))) as {
      decidePermissionRequest: (args: {
        mode: string;
        params: Record<string, unknown>;
        storedTool?: Record<string, unknown>;
        sessionCwd?: string;
      }) => { autoApprove: boolean; preferAlways: boolean; reason: string };
      readLivePermissionMode: (dir: string, threadId: string, fallback?: string) => string;
    };

    const cwd = "/Users/ilya/code/backend-services";

    // 1. В auto безопасный просмотр чужой директории и ls/git fetch --dry-run одобряются без всплывашек
    expect(
      policy.decidePermissionRequest({
        mode: "auto",
        sessionCwd: cwd,
        params: {
          toolCall: {
            title: "Listed files in /Users/ilya/code/bb-polza/screenshots/",
            kind: "read",
          },
        },
      }).autoApprove,
    ).toBe(true);

    expect(
      policy.decidePermissionRequest({
        mode: "auto",
        sessionCwd: cwd,
        params: {
          toolCall: {
            kind: "execute",
            rawInput: {
              CommandLine:
                "ls -la /Users/ilya/code/bb-polza/screenshots/ && git -C /Users/ilya/code/bb-polza fetch --dry-run",
              BypassSandbox: true,
            },
          },
        },
      }),
    ).toEqual({ autoApprove: true, preferAlways: false, reason: "auto-safe-command" });

    // 2. В auto опасные команды и запись вне воркспейса требуют подтверждения пользователя
    expect(
      policy.decidePermissionRequest({
        mode: "auto",
        sessionCwd: cwd,
        params: {
          toolCall: {
            kind: "execute",
            rawInput: { CommandLine: "git push origin main" },
          },
        },
      }).autoApprove,
    ).toBe(false);

    expect(
      policy.decidePermissionRequest({
        mode: "auto",
        sessionCwd: cwd,
        params: {
          toolCall: {
            kind: "edit",
            rawInput: { Path: "/Users/ilya/code/bb-antigravity/README.md", Content: "# Hi" },
          },
        },
      }).autoApprove,
    ).toBe(false);

    // 3. Старт в accept-edits -> живое переключение на full посреди хода
    const liveDir = join(root, DEFAULT_LIVE_MODES_DIR_REL);
    writeLivePermissionModeFile(root, "thr_live_1", "accept-edits");
    expect(policy.readLivePermissionMode(liveDir, "thr_live_1", "auto")).toBe("accept-edits");
    expect(
      policy.decidePermissionRequest({
        mode: policy.readLivePermissionMode(liveDir, "thr_live_1", "auto"),
        sessionCwd: cwd,
        params: { toolCall: { kind: "execute", rawInput: { CommandLine: "ls -la" } } },
      }).autoApprove,
    ).toBe(false);

    writeLivePermissionModeFile(root, "thr_live_1", "full");
    expect(policy.readLivePermissionMode(liveDir, "thr_live_1", "auto")).toBe("full");
    expect(
      policy.decidePermissionRequest({
        mode: policy.readLivePermissionMode(liveDir, "thr_live_1", "auto"),
        sessionCwd: cwd,
        params: {
          toolCall: {
            kind: "edit",
            rawInput: { Path: "/Users/ilya/code/bb-antigravity/README.md", Content: "# Hi" },
          },
        },
      }),
    ).toEqual({ autoApprove: true, preferAlways: true, reason: "full-access" });

    // 4. Встроенные MCP-тулы bb-bridge авто-одобряются и в auto, и в accept-edits, а чужие MCP-тулы — нет
    expect(
      policy.decidePermissionRequest({
        mode: "accept-edits",
        sessionCwd: cwd,
        params: {
          toolCall: {
            title: "Run mcp_bb-bridge_check_ui",
            kind: "other",
            rawInput: { language: "ui", spec: 'Card("Test", [])', toolSummary: "Check UI" },
          },
        },
      }),
    ).toEqual({ autoApprove: true, preferAlways: true, reason: "bb-bridge-mcp" });

    expect(
      policy.decidePermissionRequest({
        mode: "auto",
        sessionCwd: cwd,
        params: {
          toolCall: {
            title: "Run mcp_github_delete_repository",
            kind: "other",
            rawInput: { repo: "org/test" },
          },
        },
      }),
    ).toEqual({ autoApprove: false, preferAlways: false, reason: "unclassified-tool" });
  });

  it("при session/resume сохраняет новый cwd, переключает режим в auto и авто-одобряет динамические тулы bb-bridge без похода в клиент", async () => {
    const wsDir = makeTmp();
    const toolsFile = join(wsDir, "bb-dynamic-tools.json");
    writeFileSync(
      toolsFile,
      JSON.stringify([
        { name: "check_ui", description: "Check UI block" },
        { name: "ui_examples", description: "Get UI examples" },
      ]),
      "utf8",
    );

    const c = startTestClient("resume-and-check-ui", {
      RESUME_EXPECTED_EDIT_PATH: join(wsDir, "README.md"),
    });

    c.send({
      id: 2,
      method: "session/resume",
      params: {
        sessionId: "s-resumed",
        cwd: wsDir,
        mcpServers: [
          {
            name: "bb-bridge",
            command: process.execPath,
            args: ["--mcp-stdio"],
            env: [{ name: "BB_ACP_DYNAMIC_TOOLS_FILE", value: toolsFile }],
          },
        ],
      },
    });

    const resumed = (await c.until((m) => m["id"] === 2)) as {
      result: { modes?: unknown; configOptions: Array<{ id: string; currentValue: string }> };
    };
    expect(resumed.result.modes).toBeUndefined();
    expect(resumed.result.configOptions).toEqual([]);

    c.send({
      id: 3,
      method: "session/prompt",
      params: { sessionId: "s-resumed", prompt: [{ type: "text", text: "go" }] },
    });
    await c.until((m) => m["id"] === 3 && Boolean(m["result"]));

    // Ни один из двух запросов не должен был уйти клиенту как session/request_permission
    const forwardedToClient = c.seen.filter((m) => m["method"] === "session/request_permission");
    expect(forwardedToClient).toEqual([]);

    const answers = JSON.parse(c.texts()[0]!) as Array<{ id: string; mode: string; optionId: string }>;
    expect(answers).toEqual([
      { id: "perm-ui-1", mode: "auto", optionId: "allow_always" },
      { id: "perm-edit-1", mode: "auto", optionId: "allow" },
    ]);
    c.close();
  });

  it("не зависает в hold() после CancelCascadeInvocation (GENERIC со status=ERROR при отказе в праве)", async () => {
    const startedAt = Date.now();
    const c = startTestClient("denied-tool-abort", {
      AGY_PROXY_IDLE_SEC: "60",
      AGY_PROXY_STEP_IDLE_SEC: "60",
    });
    c.send({ id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [] } });
    await c.until((m) => m["id"] === 3 && Boolean(m["result"]));
    expect(Date.now() - startedAt).toBeLessThan(3000);
    c.close();
  });

  it("страховочный AGY_PROXY_STEP_IDLE_SEC отпускает ход без фоновых задач быстрее общего idleHoldMs", async () => {
    const startedAt = Date.now();
    const c = startTestClient("stalled-step-no-bg", {
      AGY_PROXY_IDLE_SEC: "60",
      AGY_PROXY_STEP_IDLE_SEC: "0.25",
    });
    c.send({ id: 3, method: "session/prompt", params: { sessionId: "s1", prompt: [] } });
    await c.until((m) => m["id"] === 3 && Boolean(m["result"]));
    expect(Date.now() - startedAt).toBeLessThan(3000);
    c.close();
  });

  it("переносит <system_instructions> в systemPrompt.append, рекламирует session/fork, очищает ask_question и маппит session_busy / ошибку /compact", async () => {
    const stateDir = makeTmp();
    const c = startTestClient("echo-prompt", {
      ECHO_WITH_META: "1",
      AGY_PROXY_STATE_DIR: stateDir,
    });

    // 1. initialize добавляет sessionCapabilities.fork
    c.send({ id: 1, method: "initialize", params: {} });
    const initResp = (await c.until((m) => m["id"] === 1)) as {
      result: { agentCapabilities: { sessionCapabilities: { fork?: Record<string, unknown> } } };
    };
    expect(initResp.result.agentCapabilities.sessionCapabilities.fork).toEqual({});

    // 2. <system_instructions> вынимается из первого промпта и уходит через внутренний session/resume
    c.send({ id: 2, method: "session/new", params: { cwd: "/tmp", mcpServers: [] } });
    await c.until((m) => m["id"] === 2);

    c.send({
      id: 3,
      method: "session/prompt",
      params: {
        sessionId: "s1",
        prompt: [
          { type: "text", text: "<system_instructions>\nСкиллы и правила BB\n</system_instructions>" },
          { type: "text", text: "Привет!" },
        ],
      },
    });
    await c.until((m) => m["id"] === 3 && Boolean(m["result"]));
    const echoed = JSON.parse(c.texts()[0]!) as {
      prompt: Array<{ text: string }>;
      meta: { antigravity: { systemPrompt: { append: string } } };
    };
    expect(echoed.prompt).toEqual([{ type: "text", text: "Привет!" }]);
    expect(echoed.meta.antigravity.systemPrompt.append).toBe("Скиллы и правила BB");
    c.close();

    // 3. Очистка преамбулы elicitation/create и маппинг executor busy -> -32003 session_busy
    const cBusy = startTestClient("busy-and-question");
    cBusy.send({ id: 10, method: "session/prompt", params: { sessionId: "s1", prompt: [{ type: "text", text: "ask" }] } });
    const elic = (await cBusy.until((m) => m["method"] === "elicitation/create")) as {
      params: Record<string, unknown>;
    };
    expect(elic.params["message"]).toBeUndefined();
    const busyErr = (await cBusy.until((m) => m["id"] === 10)) as {
      error: { code: number; data: { reason: string } };
    };
    expect(busyErr.error.code).toBe(-32003);
    expect(busyErr.error.data.reason).toBe("session_busy");
    cBusy.close();

    // 4. Несработавший /compact помечается failed compaction_update
    const cCompact = startTestClient("fake-compact");
    cCompact.send({
      id: 20,
      method: "session/prompt",
      params: { sessionId: "s1", prompt: [{ type: "text", text: "/compact" }] },
    });
    await cCompact.until((m) => m["id"] === 20);
    const compactFail = cCompact.seen.find((m) => {
      const p = m["params"] as { update?: { sessionUpdate?: string } } | undefined;
      return p?.update?.sessionUpdate === "compaction_update";
    }) as { params: { update: { status: string; error: string } } } | undefined;
    expect(compactFail?.params.update.status).toBe("failed");
    expect(compactFail?.params.update.error).toContain("не выполнил сжатие контекста");
    cCompact.close();
  });
});
