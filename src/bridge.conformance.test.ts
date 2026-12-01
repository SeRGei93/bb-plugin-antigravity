import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  experimental_captureBridgeJsonRpcOutput as captureBridgeJsonRpcOutput,
  experimental_formatConformanceReport as formatConformanceReport,
  experimental_runBridgeConformance as runBridgeConformance,
  type CapturedBridgeJsonRpcOutput,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import { ANTIGRAVITY_PROVIDER_ID } from "./contract.js";
import { experimental_providerBridge, rewriteBridgeRequestLine } from "./host.js";

const SCRIPTED_AGY_AGENT = `#!/usr/bin/env node
import { createInterface } from 'node:readline';

let seq = 0;
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');

if (process.argv.includes('--version')) {
  process.stdout.write('1.5.20\\n');
  process.exit(0);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, fork: {} },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    seq += 1;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'agy-sess-' + seq,
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      },
    });
    return;
  }

  if (msg.method === 'session/load' || msg.method === 'session/resume') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: msg.params?.sessionId ?? ('agy-resumed-' + (++seq)),
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }] },
      },
    });
    return;
  }

  if (msg.method === 'session/fork') {
    seq += 1;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'agy-fork-' + seq },
    });
    return;
  }

  if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option' || msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId;
    const text = msg.params?.prompt?.[0]?.text ?? '';
    if (text !== '/noop') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'hello from antigravity' },
          },
        },
      });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (msg.method === 'session/cancel') {
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
  }
});
`;

describe("Antigravity Provider Bridge & Conformance", () => {
  let tempRoot: string;
  let workspaceDir: string;
  let output: CapturedBridgeJsonRpcOutput | null = null;
  const prevExecEnv = process.env.BB_ANTIGRAVITY_EXECUTABLE;
  const prevSettleEnv = process.env.AGY_PROXY_SETTLE_SEC;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "bb-agy-conformance-"));
    workspaceDir = join(tempRoot, "ws");
    mkdirSyncSafe(workspaceDir);
  });

  afterEach(() => {
    output?.restore();
    output = null;
    if (prevExecEnv === undefined) delete process.env.BB_ANTIGRAVITY_EXECUTABLE;
    else process.env.BB_ANTIGRAVITY_EXECUTABLE = prevExecEnv;
    if (prevSettleEnv === undefined) delete process.env.AGY_PROXY_SETTLE_SEC;
    else process.env.AGY_PROXY_SETTLE_SEC = prevSettleEnv;
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it("переписывает acpLaunchSpec на встроенный прокси для сессий и прямой agy для maintenance/model-list", async () => {
    const dataDir = join(tempRoot, "data");
    const homeDir = join(tempRoot, "home");
    const startLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "thread/start",
      params: {
        cwd: workspaceDir,
        options: {
          permissionMode: "auto",
          permissionScope: "workspace",
          approvalReviewer: "automatic",
          permissionEscalation: "ask",
          providerOptions: {
            antigravitySettings: {
              useProxy: true,
              defaultSessionMode: "auto",
              autoInstallSubagentHook: false,
              autoInstallClaudeHooksBridge: false,
            },
          },
        },
      },
    });

    const rewrittenStart = JSON.parse(
      await rewriteBridgeRequestLine(startLine, {
        dataDir,
        homeDir,
        resolveExecutable: async () => "/usr/local/bin/agy",
      }),
    ) as {
      params: {
        options: {
          permissionMode: string;
          providerOptions: {
            acpDialect: string;
            acpLaunchSpec: { command: string; args: string[]; env: Record<string, string> };
          };
        };
      };
    };

    expect(rewrittenStart.params.options.permissionMode).toBe("accept-edits");
    expect((rewrittenStart.params.options as unknown as Record<string, unknown>)["approvalReviewer"]).toBe("user");
    expect(rewrittenStart.params.options.providerOptions.acpDialect).toBe("antigravity");
    expect(rewrittenStart.params.options.providerOptions.acpLaunchSpec.command).toBe(process.execPath);
    expect(rewrittenStart.params.options.providerOptions.acpLaunchSpec.args.slice(1)).toEqual([
      "--",
      "/usr/local/bin/agy",
      "acp",
      "--disable-telemetry",
      "--process-per-session",
    ]);
    expect(rewrittenStart.params.options.providerOptions.acpLaunchSpec.env["AGY_PROXY_MODE"]).toBe("auto");

    const healthLine = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "provider/health",
      params: {
        envVars: {
          BB_AGY_RELAY_URL: "http://127.0.0.1:57646/api/v1/plugins/antigravity/http/relay",
          BB_AGY_USAGE_URL: "http://127.0.0.1:57646/api/v1/plugins/antigravity/http/usage",
          BB_AGY_HUB_TOKEN: "agyhub_test_token_123456",
        },
        providerOptions: {},
      },
    });
    const rewrittenHealth = JSON.parse(
      await rewriteBridgeRequestLine(healthLine, {
        dataDir,
        homeDir,
        resolveExecutable: async () => "/usr/local/bin/agy",
      }),
    ) as {
      params: {
        providerOptions: {
          acpLaunchSpec: { command: string; args: string[]; env: Record<string, string> };
        };
      };
    };
    expect(rewrittenHealth.params.providerOptions.acpLaunchSpec.command).toBe("/usr/local/bin/agy");
    expect(rewrittenHealth.params.providerOptions.acpLaunchSpec.args).toEqual(["acp"]);
    expect(rewrittenHealth.params.providerOptions.acpLaunchSpec.env["BB_AGY_USAGE_URL"]).toContain(
      "/api/v1/plugins/antigravity/http/usage",
    );
  });

  it("передаёт ELECTRON_RUN_AS_NODE=1 только в Electron runtime для thread/start и model/list", async () => {
    const dataDir = join(tempRoot, "data-electron");
    const homeDir = join(tempRoot, "home-electron");

    const antigravitySettings = {
      useProxy: true,
      autoInstallSubagentHook: false,
      autoInstallClaudeHooksBridge: false,
    };

    const makeRequest = (method: "thread/start" | "model/list") =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: method,
        method,
        params:
          method === "thread/start"
            ? {
                cwd: workspaceDir,
                options: {
                  permissionMode: "accept-edits",
                  providerOptions: { antigravitySettings },
                },
              }
            : {
                cwd: workspaceDir,
                providerOptions: { antigravitySettings },
              },
      });

    const extractLaunchEnv = (
      method: "thread/start" | "model/list",
      raw: string,
    ): Record<string, string> => {
      const parsed = JSON.parse(raw) as {
        params: {
          options?: { providerOptions: { acpLaunchSpec: { env: Record<string, string> } } };
          providerOptions?: { acpLaunchSpec: { env: Record<string, string> } };
        };
      };
      return method === "thread/start"
        ? parsed.params.options!.providerOptions.acpLaunchSpec.env
        : parsed.params.providerOptions!.acpLaunchSpec.env;
    };

    for (const method of ["thread/start", "model/list"] as const) {
      const electronEnv = extractLaunchEnv(
        method,
        await rewriteBridgeRequestLine(makeRequest(method), {
          dataDir,
          homeDir,
          isElectronRuntime: true,
          resolveExecutable: async () => "/usr/local/bin/agy",
        }),
      );
      expect(electronEnv["ELECTRON_RUN_AS_NODE"]).toBe("1");

      const nodeEnv = extractLaunchEnv(
        method,
        await rewriteBridgeRequestLine(makeRequest(method), {
          dataDir,
          homeDir,
          isElectronRuntime: false,
          resolveExecutable: async () => "/usr/local/bin/agy",
        }),
      );
      expect(nodeEnv["ELECTRON_RUN_AS_NODE"]).toBeUndefined();
    }
  });

  it("проходит канонический набор проверок runBridgeConformance через реальный прокси", async () => {
    const fakeAgy = join(tempRoot, "fake-agy.mjs");
    writeFileSync(fakeAgy, SCRIPTED_AGY_AGENT, "utf8");
    chmodSync(fakeAgy, 0o755);

    process.env.BB_ANTIGRAVITY_EXECUTABLE = fakeAgy;
    process.env.AGY_PROXY_SETTLE_SEC = "0.05";

    experimental_providerBridge.start?.({
      pluginId: ANTIGRAVITY_PROVIDER_ID,
      dataDir: join(tempRoot, "bridge-data"),
      tempDir: join(tempRoot, "bridge-tmp"),
    });

    output = captureBridgeJsonRpcOutput();

    const sendWithIsolatedSettings = (line: string) => {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed["params"] && typeof parsed["params"] === "object") {
          const params = parsed["params"] as Record<string, unknown>;
          const injectedSettings = {
            agyExecutable: fakeAgy,
            useProxy: true,
            defaultSessionMode: "auto",
            autoInstallSubagentHook: false,
            autoInstallClaudeHooksBridge: false,
          };
          if (params["options"] && typeof params["options"] === "object") {
            const opts = params["options"] as Record<string, unknown>;
            opts["providerOptions"] = {
              ...(typeof opts["providerOptions"] === "object" && opts["providerOptions"] !== null
                ? (opts["providerOptions"] as Record<string, unknown>)
                : {}),
              antigravitySettings: injectedSettings,
            };
          } else {
            params["providerOptions"] = {
              ...(typeof params["providerOptions"] === "object" && params["providerOptions"] !== null
                ? (params["providerOptions"] as Record<string, unknown>)
                : {}),
              antigravitySettings: injectedSettings,
            };
          }
          experimental_providerBridge.handleLine(JSON.stringify(parsed));
          return;
        }
      } catch {
        // передаём non-JSON строку как есть для проверки rpc/non-json-ignored
      }
      experimental_providerBridge.handleLine(line);
    };

    const report = await runBridgeConformance({
      transport: {
        send: sendWithIsolatedSettings,
        takeMessages: output.takeMessages,
      },
      providerId: ANTIGRAVITY_PROVIDER_ID,
      session: {
        cwd: workspaceDir,
        promptInput: [{ type: "text", text: "say hello", mentions: [] }],
        zeroWorkPromptInput: [{ type: "text", text: "/noop", mentions: [] }],
      },
      timeoutMs: 15_000,
    });

    if (!report.passed) {
      console.error(formatConformanceReport(report));
    }

    expect(report.passed).toBe(true);
  }, 60_000);
});

function mkdirSyncSafe(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".keep"), "", "utf8");
}
