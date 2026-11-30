import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_LIVE_MODES_DIR_REL } from "./contract.js";
import { rewriteBridgeRequestLine, writeLivePermissionModeFile } from "./host.js";
import { registerAntigravityAdminRpc } from "./pool/admin-rpc.js";

describe("Сохранение режима Full access между ходами, GenUI-отправками и вкладками", () => {
  const tempDirs: string[] = [];
  const makeTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-agy-perm-repro-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("не сбрасывает явно включённый Full access обратно в auto, когда следующий ход (GenUI Form / вкладка) приходит с унаследованным auto, но позволяет явно переключить обратно в auto", async () => {
    const root = makeTmp();
    const homeDir = join(root, "home");
    const dataDir = join(root, "data");
    const threadId = "thr_ambbjss3jj";

    // 1. Тред стартует в режиме auto (первый ход)
    await rewriteBridgeRequestLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "thread/start",
        params: {
          threadId,
          cwd: root,
          options: {
            permissionMode: "auto",
            permissionScope: "workspace",
            approvalReviewer: "automatic",
            permissionEscalation: "ask",
            providerOptions: {
              antigravitySettings: {
                useProxy: true,
                autoInstallSubagentHook: false,
                autoInstallClaudeHooksBridge: false,
              },
            },
          },
        },
      }),
      { homeDir, dataDir, resolveExecutable: async () => "/usr/local/bin/agy" },
    );

    // 2. Посреди хода пользователь выбирает Full access в композере BB -> RPC setLivePermissionMode
    writeLivePermissionModeFile(homeDir, threadId, "full", true);

    // 3. Пользователь отправляет форму GenUI (или возвращается на вкладку треда до сохранения хода с full):
    // BB присылает turn/start со старым permissionMode: "auto" из первого хода.
    const turn2Raw = await rewriteBridgeRequestLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "turn/start",
        params: {
          threadId,
          options: {
            permissionMode: "auto",
            permissionScope: "workspace",
            approvalReviewer: "automatic",
            permissionEscalation: "ask",
            providerOptions: {
              antigravitySettings: {
                useProxy: true,
                autoInstallSubagentHook: false,
                autoInstallClaudeHooksBridge: false,
              },
            },
          },
        },
      }),
      { homeDir, dataDir, resolveExecutable: async () => "/usr/local/bin/agy" },
    );

    const liveFile = JSON.parse(
      readFileSync(join(homeDir, DEFAULT_LIVE_MODES_DIR_REL, `${threadId}.json`), "utf8"),
    ) as { permissionMode: string };
    expect(liveFile.permissionMode).toBe("full");

    const turn2 = JSON.parse(turn2Raw) as {
      params: {
        options: {
          permissionMode: string;
          permissionScope: string;
          approvalReviewer: unknown;
          permissionEscalation: unknown;
          providerOptions: {
            acpLaunchSpec: { env: Record<string, string> };
          };
        };
      };
    };

    // Запрос в ACP-мост должен быть повышен до настоящего full, чтобы мост перезапустил agy с --dangerously-skip-permissions!
    expect(turn2.params.options.permissionMode).toBe("full");
    expect(turn2.params.options.permissionScope).toBe("full");
    expect(turn2.params.options.approvalReviewer).toBeNull();
    expect(turn2.params.options.permissionEscalation).toBeNull();
    expect(turn2.params.options.providerOptions.acpLaunchSpec.env["AGY_PROXY_INIT_PERM_MODE"]).toBe("full");

    // 4. А если пользователь сам явно переключил селектор обратно на Auto -> режим действительно снижается до auto
    writeLivePermissionModeFile(homeDir, threadId, "auto", true);

    const turn3Raw = await rewriteBridgeRequestLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "turn/start",
        params: {
          threadId,
          options: {
            permissionMode: "auto",
            permissionScope: "workspace",
            approvalReviewer: "automatic",
            permissionEscalation: "ask",
            providerOptions: {
              antigravitySettings: {
                useProxy: true,
                autoInstallSubagentHook: false,
                autoInstallClaudeHooksBridge: false,
              },
            },
          },
        },
      }),
      { homeDir, dataDir, resolveExecutable: async () => "/usr/local/bin/agy" },
    );

    const turn3 = JSON.parse(turn3Raw) as {
      params: {
        options: {
          permissionMode: string;
          approvalReviewer: string;
          providerOptions: { acpLaunchSpec: { env: Record<string, string> } };
        };
      };
    };
    expect(turn3.params.options.permissionMode).toBe("accept-edits");
    expect(turn3.params.options.approvalReviewer).toBe("user");
    expect(turn3.params.options.providerOptions.acpLaunchSpec.env["AGY_PROXY_INIT_PERM_MODE"]).toBe("auto");
  });

  it("сохраняет в KV режим прав каждого треда и глобальный preferredMode для новых тредов через RPC", async () => {
    const kvStore = new Map<string, unknown>();
    const hostCalls: Array<{ hostId: string; threadId: string; permissionMode: string }> = [];
    let registeredHandlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {};

    registerAntigravityAdminRpc({
      bb: {
        realtime: { publish: () => {} },
        rpc: {
          register: (_contract: unknown, handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>>) => {
            registeredHandlers = handlers;
          },
        },
        storage: {
          kv: {
            get: async (key: string) => kvStore.get(key),
            set: async (key: string, val: unknown) => {
              kvStore.set(key, val);
            },
          },
        },
        sdk: {
          threads: {
            get: async ({ threadId }: { threadId: string }) => ({
              thread: { id: threadId, environmentId: "env_1" },
            }),
          },
          environments: {
            get: async () => ({ environment: { id: "env_1", hostId: "host_1" } }),
          },
        },
      } as never,
      pool: { listAccounts: () => [] } as never,
      oauthSessions: {} as never,
      getSettingsSnapshot: async () => ({
        serverRelayEnabled: true,
        poolRoutingEnabled: true,
        switchThresholdPercent: 90,
        upstreamBaseUrl: "https://daily-cloudcode-pa.googleapis.com",
      }),
      resolveOAuthClient: async () => ({ clientId: "id", clientSecret: "sec" }),
      setHostLivePermissionMode: async (hostId, threadId, permissionMode) => {
        hostCalls.push({ hostId, threadId, permissionMode });
      },
    });

    // Пользователь включает Full access в thr_1
    await registeredHandlers["session.setLivePermissionMode"]!({
      threadId: "thr_1",
      permissionMode: "full",
    });
    expect(hostCalls).toEqual([{ hostId: "host_1", threadId: "thr_1", permissionMode: "full" }]);

    // При повторном открытии вкладки thr_1 и при открытии нового треда (без threadId) возвращается full
    const stateThr1 = await registeredHandlers["session.getPermissionState"]!({ threadId: "thr_1" });
    expect(stateThr1).toEqual({ threadMode: "full", preferredMode: "full" });

    const stateNewThread = await registeredHandlers["session.getPermissionState"]!({});
    expect(stateNewThread).toEqual({ threadMode: null, preferredMode: "full" });

    // Другой старый тред thr_other без явного выбора не получает чужой threadMode, но видит preferredMode
    const stateOther = await registeredHandlers["session.getPermissionState"]!({ threadId: "thr_other" });
    expect(stateOther).toEqual({ threadMode: null, preferredMode: "full" });
  });
});
