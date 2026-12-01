import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { buildAntigravityCli } from "./src/cli.js";
import {
  ANTIGRAVITY_DIALECT_ID,
  ANTIGRAVITY_PROVIDER_ID,
  antigravityBridgeSettingsSchema,
  antigravityHostContract,
  antigravitySessionModeValues,
  antigravitySwarmRpcContract,
  emptySwarmBoardSnapshot,
  type AntigravityBridgeSettings,
} from "./src/contract.js";
import {
  AGY_DEFAULT_UPSTREAM_URL,
  AntigravityOAuthSessions,
  matchMatchingClientSecret,
  type OAuthClientParams,
} from "./src/pool/oauth.js";
import { registerAntigravityAdminRpc } from "./src/pool/admin-rpc.js";
import { POOL_REALTIME_CHANNEL } from "./src/pool/admin-rpc-contract.js";
import { AntigravityRelayHub } from "./src/pool/relay.js";
import { AntigravityAccountPool, POOL_MIGRATIONS } from "./src/pool/store.js";
import { registerAntigravityPoolUsageSource } from "./src/pool/usage-rpc.js";

const MAX_THREAD_IDENTITY_CACHE = 256;

interface CachedThreadTarget {
  providerThreadId: string;
  hostId: string;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    serverRelayEnabled: {
      type: "boolean",
      label: "Маршрутизировать запросы через BB-сервер (Server Relay)",
      description:
        "Туннелирует весь трафик Antigravity API (`CLOUD_CODE_URL`) с подключённых машин через этот BB-сервер без локального VPN на ноутбуках.",
      default: true,
    },
    poolRoutingEnabled: {
      type: "boolean",
      label: "Включить ротацию пула аккаунтов (Account Pooler)",
      description:
        "Подставляет OAuth-аккаунты пула на сервере, держит пин активной сессии для prompt-кэша и автоматически делает failover при 429 или исчерпании квот 5h/Weekly.",
      default: true,
    },
    switchThresholdPercent: {
      type: "number",
      label: "Порог переключения аккаунта (%)",
      description:
        "Переводить новые сессии на следующий аккаунт пула при достижении этого процента расхода 5h или недельной квоты.",
      default: 90,
      experimental_schema: z.number().int().min(10).max(100),
    },
    upstreamBaseUrl: {
      type: "string",
      label: "Upstream URL Cloud Code PA",
      description: "Целевой адрес Google Antigravity для серверного релея.",
      default: AGY_DEFAULT_UPSTREAM_URL,
      experimental_schema: z.string().url(),
    },
    agyExecutable: {
      type: "string",
      label: "Путь к исполняемому файлу agy",
      description:
        "Явный путь к бинарю `agy`. Оставьте пустым для автоматического поиска в `PATH` и `~/.local/bin/agy`.",
      default: "",
      experimental_schema: z.string().max(1024),
    },
    useProxy: {
      type: "boolean",
      label: "Встроенный прокси фоновых задач, форка и системных инструкций",
      description:
        "Удерживает ход открытым на фоновых задачах и субагентах, добавляет форк треда (`session/fork`), переносит `<system_instructions>` в `systemPrompt.append`, повторяет `401` и подчитывает локальные картинки.",
      default: true,
    },
    defaultSessionMode: {
      type: "select",
      label: "Режим сессии ACP по умолчанию",
      description:
        "Переключает сессии Antigravity в выбранный режим (`auto` предотвращает таймауты субагентов и выносит опасные команды на подтверждение в BB).",
      options: [...antigravitySessionModeValues],
      experimental_optionLabels: {
        auto: "Auto (рекомендуется)",
        "accept-edits": "Accept edits (правки в воркспейсе)",
        default: "Default (спрашивать всё)",
        plan: "Plan (планирование)",
        off: "Не переопределять",
      },
      default: "auto",
    },
    stickyPermissionMode: {
      type: "boolean",
      label: "Сохранять выбранный режим прав (Full access / Auto) между вкладками и тредами",
      description:
        "Не даёт селектору прав сбрасывать Full access при переключении вкладок тредов, отправке карточек GenUI и открытии новых тредов.",
      default: true,
    },
    autoOpenSwarmBoard: {
      type: "boolean",
      label: "Автоматически открывать вкладку «Рой» при старте /swarm",
      description:
        "Открывает боковую панель роя один раз при запуске `/swarm` в треде (не открывает повторно после закрытия вручную).",
      default: true,
    },
    commandDescriptionsEnabled: {
      type: "boolean",
      label: "Показывать краткие описания команд (toolSummary)",
      description:
        "Отображать понятное описание действия заголовком карточки `run_command`, а саму shell-команду — подзаголовком ниже.",
      default: true,
    },
    cliSandbox: {
      type: "boolean",
      label: "Принудительно включать песочницу CLI (--sandbox)",
      description:
        "Передавать флаг `--sandbox` при запуске `agy acp` в новых тредах вместо наследования настройки CLI по умолчанию.",
      default: false,
    },
    idleHoldSec: {
      type: "number",
      label: "Таймаут простоя фоновых задач (сек)",
      description: "Отпускать удерживаемый ход, если в фоновых задачах и транскрипте нет прогресса дольше этого времени.",
      default: 900,
      experimental_schema: z.number().int().min(10).max(86_400),
    },
    maxHoldSec: {
      type: "number",
      label: "Максимальное удержание одного хода (сек)",
      description: "Верхний предел удержания открытого хода при работе фоновых задач.",
      default: 14_400,
      experimental_schema: z.number().int().min(60).max(86_400),
    },
    authRetries: {
      type: "number",
      label: "Авто-повторы при истечении часового OAuth-токена (401)",
      description: "Количество автоматических продолжений хода при ошибке 401 посреди генерации.",
      default: 2,
      experimental_schema: z.number().int().min(0).max(10),
    },
    autoInstallSubagentHook: {
      type: "boolean",
      label: "Автоустановка хука опасных команд субагентов",
      description:
        "Поддерживать в `~/.gemini/config/hooks.json` перехват необратимых команд субагентов (`rm -rf`, `git push`, `BypassSandbox`) с кнопками подтверждения в BB.",
      default: true,
    },
    autoInstallClaudeHooksBridge: {
      type: "boolean",
      label: "Автоустановка моста проектных хуков `.claude/settings.json`",
      description:
        "Поддерживать в `~/.gemini/config/hooks.json` запуск проектных `PreToolUse`-гардов из `.claude/settings.json`.",
      default: true,
    },
    poolCredentialsJson: {
      type: "string",
      label: "Внутреннее хранилище OAuth-токенов пула (управляется автоматически)",
      description: "Хранится в защищённом `0600` хранилище секретов сервера. Не редактируйте вручную.",
      secret: true,
    },
    hostTokensJson: {
      type: "string",
      label: "Внутренние токены машин Server Relay (управляются автоматически)",
      description: "Хранится в защищённом `0600` хранилище секретов сервера.",
      secret: true,
    },
  });

  let currentSettings = await settings.get();
  settings.onChange((next) => {
    currentSettings = next;
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, POOL_MIGRATIONS);

  const pool = new AntigravityAccountPool(
    db,
    {
      readCredentials: async () => (await settings.get()).poolCredentialsJson,
      writeCredentials: async (json) => {
        await settings.experimental_set({ poolCredentialsJson: json });
      },
      readHostTokens: async () => (await settings.get()).hostTokensJson,
      writeHostTokens: async (json) => {
        await settings.experimental_set({ hostTokensJson: json });
      },
    },
    () => currentSettings.upstreamBaseUrl || AGY_DEFAULT_UPSTREAM_URL,
  );

  const oauthSessions = new AntigravityOAuthSessions();

  const relayHub = new AntigravityRelayHub({
    pool,
    getUpstreamUrl: () => currentSettings.upstreamBaseUrl || AGY_DEFAULT_UPSTREAM_URL,
    getSwitchThresholdPercent: () => currentSettings.switchThresholdPercent,
    isPoolRoutingEnabled: () => currentSettings.poolRoutingEnabled,
    onLog: (level, msg) => bb.log[level](msg),
  });

  bb.http.route("POST", "/relay", (c) => relayHub.handleRelay(c.req.raw), { auth: "none" });
  bb.http.route("GET", "/usage", (c) => relayHub.handleUsage(c.req.raw), { auth: "none" });
  registerAntigravityPoolUsageSource(bb, pool);

  bb.background.schedule("pool-quota-refresh", "*/5 * * * *", async () => {
    if (!currentSettings.poolRoutingEnabled) return;
    await pool.refreshAllEnabledQuotas();
    bb.realtime.publish(POOL_REALTIME_CHANNEL, {});
  });

  bb.providers.experimental_contributeEnv(ANTIGRAVITY_PROVIDER_ID, async (ctx) => {
    if (!currentSettings.serverRelayEnabled) return [];
    const hubToken = await pool.ensureHostToken(ctx.hostId);
    return [
      {
        name: "BB_AGY_RELAY_URL",
        value: { serverPath: `/api/v1/plugins/${bb.pluginId}/http/relay` },
        reason: "Маршрутизация трафика Antigravity Cloud Code PA через BB-сервер и пул аккаунтов",
      },
      {
        name: "BB_AGY_USAGE_URL",
        value: { serverPath: `/api/v1/plugins/${bb.pluginId}/http/usage` },
        reason: "Чтение агрегированных квот пула Antigravity с BB-сервера",
      },
      {
        name: "BB_AGY_HUB_TOKEN",
        value: hubToken,
        reason: "Аутентификация машины на серверном релее Antigravity",
      },
    ];
  });

  bb.providers.experimental_contributeEnvHealth(ANTIGRAVITY_PROVIDER_ID, async () => {
    if (!currentSettings.serverRelayEnabled || !currentSettings.poolRoutingEnabled) {
      return null;
    }
    if (!pool.hasEnabledAccounts()) return null;
    return {
      label: "Antigravity Pool",
      statusMessage: "Маршрутизация через серверный пул аккаунтов Antigravity",
    };
  });

  const host = bb.hosts.experimental_client({
    contract: antigravityHostContract,
  });

  // Кэш привязки threadId -> { providerThreadId, hostId } для живой доски роя (/swarm)
  const threadIdentityCache = new Map<string, CachedThreadTarget>();
  let threadEventsRevision = 0;

  const invalidateThreadTarget = (threadId: string) => {
    threadEventsRevision += 1;
    threadIdentityCache.delete(threadId);
  };

  const rememberThreadTarget = (threadId: string, target: CachedThreadTarget) => {
    if (threadIdentityCache.size >= MAX_THREAD_IDENTITY_CACHE) {
      const oldest = threadIdentityCache.keys().next().value;
      if (oldest) threadIdentityCache.delete(oldest);
    }
    threadIdentityCache.set(threadId, target);
  };

  const resolveThreadTarget = async (
    threadId: string,
    signal: AbortSignal,
  ): Promise<CachedThreadTarget | null> => {
    const cached = threadIdentityCache.get(threadId);
    if (cached) return cached;

    const revision = threadEventsRevision;
    let detail: Record<string, unknown>;
    try {
      detail = (await bb.sdk.threads.get({
        threadId,
        include: "environment",
        signal,
      })) as unknown as Record<string, unknown>;
    } catch {
      return null;
    }

    const thread = (detail["thread"] ?? detail) as Record<string, unknown> | null;
    if (!thread || thread["providerId"] !== ANTIGRAVITY_PROVIDER_ID) {
      return null;
    }

    const envInline = detail["environment"] as Record<string, unknown> | undefined;
    let hostId: string | null =
      typeof envInline?.["hostId"] === "string" && envInline["hostId"].length > 0
        ? envInline["hostId"]
        : null;

    if (!hostId && typeof thread["environmentId"] === "string" && thread["environmentId"].length > 0) {
      try {
        const envDetail = (await bb.sdk.environments.get({
          environmentId: thread["environmentId"],
          signal,
        })) as unknown as Record<string, unknown>;
        const envObj = (envDetail["environment"] ?? envDetail) as Record<string, unknown> | null;
        if (typeof envObj?.["hostId"] === "string" && envObj["hostId"].length > 0) {
          hostId = envObj["hostId"];
        }
      } catch {
        return null;
      }
    }

    if (!hostId) return null;

    let providerThreadId: string | null = null;
    try {
      const identityEvents = await bb.sdk.threads.events.list({
        threadId,
        types: ["thread/identity"],
        order: "desc",
        limit: "1",
        signal,
      });
      const first = identityEvents[0] as { data?: { providerThreadId?: unknown } } | undefined;
      if (
        typeof first?.data?.providerThreadId === "string" &&
        first.data.providerThreadId.length > 0
      ) {
        providerThreadId = first.data.providerThreadId;
      }
    } catch {
      return null;
    }

    if (!providerThreadId) return null;
    const target = { providerThreadId, hostId };
    if (revision === threadEventsRevision) rememberThreadTarget(threadId, target);
    return target;
  };

  bb.rpc.register(antigravitySwarmRpcContract, {
    async getSwarmBoard({ threadId }, context) {
      const target = await resolveThreadTarget(threadId, context.experimental_signal);
      if (!target) return emptySwarmBoardSnapshot(null);
      try {
        return await host.call(
          "readSwarmBoard",
          { providerThreadId: target.providerThreadId },
          { hostId: target.hostId, signal: context.experimental_signal },
        );
      } catch (err) {
        bb.log.debug(
          `readSwarmBoard failed for ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return emptySwarmBoardSnapshot(target.providerThreadId);
      }
    },
  });

  bb.events.on("experimental_thread.events", ({ thread }) => {
    if (thread.providerId === ANTIGRAVITY_PROVIDER_ID) {
      invalidateThreadTarget(thread.id);
      bb.rpc.experimental_invalidate([`swarm:${thread.id}`]);
    }
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    invalidateThreadTarget(thread.id);
  });

  const buildBridgeSettings = (promptMode?: string): AntigravityBridgeSettings => {
    const configuredMode = antigravityBridgeSettingsSchema.shape.defaultSessionMode
      .catch("auto")
      .parse(currentSettings.defaultSessionMode);
    return {
      agyExecutable: currentSettings.agyExecutable,
      useProxy: currentSettings.useProxy,
      defaultSessionMode: promptMode === "plan" ? "plan" : configuredMode,
      idleHoldSec: currentSettings.idleHoldSec,
      maxHoldSec: currentSettings.maxHoldSec,
      authRetries: currentSettings.authRetries,
      autoInstallSubagentHook: currentSettings.autoInstallSubagentHook,
      autoInstallClaudeHooksBridge: currentSettings.autoInstallClaudeHooksBridge,
      commandDescriptionsEnabled: currentSettings.commandDescriptionsEnabled,
      cliSandbox: currentSettings.cliSandbox,
    };
  };

  const providerReg = bb.providers.register({
    id: ANTIGRAVITY_PROVIDER_ID,
    displayName: "Antigravity",
    icon: "./icons/antigravity.svg",
    family: "antigravity",
    strings: {
      signInHint:
        "Добавьте аккаунт в пул (`bb antigravity account add`) или выполните `agy acp --login` на машине.",
      expiredHint:
        "Сессия Antigravity истекла. Выполните `bb antigravity account refresh` или `agy acp --login`, затем перезагрузите тред.",
      installUrl: "https://antigravity.google/docs/getting-started?tab=cli",
      planModeCopy: "Antigravity составит план и согласует его перед внесением правок.",
    },
    experimental_nativeSkillRoots: {
      user: [
        ".gemini/antigravity-cli/skills",
        ".gemini/skills",
        ".gemini/config/skills",
        ".agents/skills",
        ".claude/skills",
      ],
      project: [
        ".agents/skills",
        ".agent/skills",
        ".claude/skills",
        ".gemini/skills",
      ],
    },
    experimental_bridgeOptions: {
      acpDialect: ANTIGRAVITY_DIALECT_ID,
      acpLaunchSpec: {
        displayName: "Antigravity",
        command: currentSettings.agyExecutable.trim() || "agy",
        args: [
          "acp",
          "--disable-telemetry",
          ...(currentSettings.cliSandbox ? ["--sandbox"] : []),
        ],
        env: {},
      },
      antigravitySettings: buildBridgeSettings(),
    },
    maintenance: {
      health: true,
      usage: true,
      installation: true,
    },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: true,
      fork: "tip",
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["accept-edits", "auto", "full"],
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    },
    reasoningLevels: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "XHigh" },
      { id: "max", label: "Max" },
    ],
    composerActions: ["plan"],
    completedTurnDisplay: "flat",
    models: {
      fallback: [],
      scope: "host",
    },
    env: {
      passthrough: [
        "BB_ANTIGRAVITY_EXECUTABLE",
        "GEMINI_API_KEY",
        "BB_ANTIGRAVITY_GEMINI_DIR",
        "BB_ANTIGRAVITY_APP_DATA_DIR",
        "AGY_CLI_AUTO_COMPACT_OVERRIDE",
      ],
    },
    deriveProviderOptions(ctx) {
      return {
        acpDialect: ANTIGRAVITY_DIALECT_ID,
        acpLaunchSpec: {
          displayName: "Antigravity",
          command: currentSettings.agyExecutable.trim() || "agy",
          args: [
            "acp",
            "--disable-telemetry",
            "--process-per-session",
            ...(currentSettings.cliSandbox ? ["--sandbox"] : []),
          ],
          env: {},
        },
        antigravitySettings: buildBridgeSettings(ctx.promptMode),
      };
    },
  });

  bb.onDispose(() => {
    threadEventsRevision += 1;
    threadIdentityCache.clear();
    providerReg.dispose();
  });

  const discoverOAuthOnHost = async (
    hostId: string,
    agyExecutable?: string,
    signal?: AbortSignal,
  ): Promise<OAuthClientParams | null> => {
    const cached = await bb.storage.kv.get<OAuthClientParams>("oauth-client-params");
    if (cached?.clientId && cached?.clientSecret) return cached;
    const found = await host.call(
      "discoverOAuthClient",
      { ...(agyExecutable ? { agyExecutable } : {}) },
      { hostId, signal },
    );
    if (!found.found || !found.clientId || found.secretCandidates.length === 0) {
      return null;
    }
    const secret = await matchMatchingClientSecret({
      clientId: found.clientId,
      ...(found.redirectUri ? { redirectUri: found.redirectUri } : {}),
      secretCandidates: found.secretCandidates,
    });
    if (!secret) return null;
    const resolved: OAuthClientParams = {
      clientId: found.clientId,
      clientSecret: secret,
      ...(found.redirectUri ? { redirectUri: found.redirectUri } : {}),
      ...(found.scopes ? { scopes: found.scopes } : {}),
    };
    await bb.storage.kv.set("oauth-client-params", resolved);
    return resolved;
  };

  registerAntigravityAdminRpc({
    bb,
    pool,
    oauthSessions,
    getSettingsSnapshot: async () => {
      const s = await settings.get();
      return {
        serverRelayEnabled: s.serverRelayEnabled,
        poolRoutingEnabled: s.poolRoutingEnabled,
        switchThresholdPercent: s.switchThresholdPercent,
        upstreamBaseUrl: s.upstreamBaseUrl || AGY_DEFAULT_UPSTREAM_URL,
      };
    },
    resolveOAuthClient: async (signal) => {
      const cached = await bb.storage.kv.get<OAuthClientParams>("oauth-client-params");
      if (cached?.clientId && cached?.clientSecret) return cached;
      const s = await settings.get();
      const hosts = await bb.sdk.hosts.list();
      for (const h of hosts.filter((x) => x.status === "connected")) {
        const discovered = await discoverOAuthOnHost(h.id, s.agyExecutable.trim() || undefined, signal);
        if (discovered) return discovered;
      }
      throw new Error(
        "Не удалось обнаружить OAuth-клиент Antigravity ни на одной подключённой машине с установленным `agy`.",
      );
    },
    setHostLivePermissionMode: async (hostId, threadId, permissionMode) => {
      await host.call("setLivePermissionMode", { threadId, permissionMode }, { hostId });
    },
  });

  bb.cli.register(
    buildAntigravityCli({
      bb,
      pool,
      oauthSessions,
      getSettingsSnapshot: async () => {
        const s = await settings.get();
        return {
          agyExecutable: s.agyExecutable,
          serverRelayEnabled: s.serverRelayEnabled,
          poolRoutingEnabled: s.poolRoutingEnabled,
          switchThresholdPercent: s.switchThresholdPercent,
          upstreamBaseUrl: s.upstreamBaseUrl || AGY_DEFAULT_UPSTREAM_URL,
          autoInstallSubagentHook: s.autoInstallSubagentHook,
          autoInstallClaudeHooksBridge: s.autoInstallClaudeHooksBridge,
        };
      },
      callHostStatus: (hostId, input, signal) => host.call("status", input, { hostId, signal }),
      callHostSetupHooks: (hostId, input, signal) => host.call("setupHooks", input, { hostId, signal }),
      callHostRemoveHooks: (hostId, signal) => host.call("removeHooks", {}, { hostId, signal }),
      callDiscoverOAuthClient: discoverOAuthOnHost,
    }),
  );
}
