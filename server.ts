import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { buildAntigravityCli } from "./src/cli.js";
import {
  ANTIGRAVITY_DIALECT_ID,
  ANTIGRAVITY_PROVIDER_ID,
  antigravityBridgeSettingsSchema,
  antigravityHostContract,
  antigravitySessionModeValues,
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

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    serverRelayEnabled: {
      type: "boolean",
      label: "Route requests through BB Server (Server Relay)",
      description:
        "Send all Antigravity API traffic (`CLOUD_CODE_URL`) from enrolled machines through this BB server so client machines do not need a local VPN.",
      default: true,
    },
    poolRoutingEnabled: {
      type: "boolean",
      label: "Enable Account Pooler rotation",
      description:
        "When accounts are added via `bb antigravity account add`, inject pooled OAuth credentials on the server and automatically fail over across accounts on 429 or exhausted 5h/weekly quotas.",
      default: true,
    },
    switchThresholdPercent: {
      type: "number",
      label: "Account switch threshold (%)",
      description:
        "Prefer routing new conversations to the next account once Gemini or Claude 5h/weekly usage reaches this percentage.",
      default: 90,
      experimental_schema: z.number().int().min(10).max(100),
    },
    upstreamBaseUrl: {
      type: "string",
      label: "Cloud Code PA upstream URL",
      description: "Upstream Google Antigravity endpoint used by the BB server relay.",
      default: AGY_DEFAULT_UPSTREAM_URL,
      experimental_schema: z.string().url(),
    },
    agyExecutable: {
      type: "string",
      label: "Path to agy executable",
      description:
        "Optional explicit path to the `agy` binary. Leave empty to resolve `agy` on PATH or `~/.local/bin/agy`.",
      default: "",
      experimental_schema: z.string().max(1024),
    },
    useProxy: {
      type: "boolean",
      label: "Background-task & subagent hold proxy",
      description:
        "Keep BB turns open while Antigravity background commands or subagents are still working, auto-retry mid-turn 401 OAuth expirations, and inline local image attachments.",
      default: true,
    },
    defaultSessionMode: {
      type: "select",
      label: "Default ACP session mode",
      description:
        "Switch new and resumed Antigravity sessions into this mode (`auto` prevents subagent permission timeouts while routing dangerous commands to BB via PreToolUse).",
      options: [...antigravitySessionModeValues],
      experimental_optionLabels: {
        auto: "Auto (recommended)",
        "accept-edits": "Accept edits",
        default: "Default (ask before edits & commands)",
        plan: "Plan",
        off: "Do not override",
      },
      default: "auto",
    },
    idleHoldSec: {
      type: "number",
      label: "Background idle timeout (seconds)",
      description: "Release a held turn if no background or transcript progress occurs for this long.",
      default: 900,
      experimental_schema: z.number().int().min(10).max(86_400),
    },
    maxHoldSec: {
      type: "number",
      label: "Maximum held turn duration (seconds)",
      description: "Upper ceiling for holding one turn open while background work runs.",
      default: 14_400,
      experimental_schema: z.number().int().min(60).max(86_400),
    },
    authRetries: {
      type: "number",
      label: "Mid-turn 401 OAuth retries",
      description: "Automatic continuation retries when the hourly Google OAuth token expires mid-turn.",
      default: 2,
      experimental_schema: z.number().int().min(0).max(10),
    },
    autoInstallSubagentHook: {
      type: "boolean",
      label: "Auto-install subagent dangerous-command hook",
      description:
        "Ensure `~/.gemini/config/hooks.json` routes irreversible subagent commands (`rm -rf`, `git push`, `BypassSandbox`, etc.) to BB approval buttons.",
      default: true,
    },
    autoInstallClaudeHooksBridge: {
      type: "boolean",
      label: "Auto-install `.claude/settings.json` project hooks bridge",
      description:
        "Ensure `~/.gemini/config/hooks.json` runs project-level `.claude/settings.json` `PreToolUse` guards for Antigravity tool calls.",
      default: true,
    },
    poolCredentialsJson: {
      type: "string",
      label: "Internal pooled OAuth credentials (managed by `bb antigravity account`)",
      description: "Managed automatically in encrypted/0600 server secret storage. Do not edit manually.",
      secret: true,
    },
    hostTokensJson: {
      type: "string",
      label: "Internal per-machine relay tokens (managed automatically)",
      description: "Managed automatically in 0600 server secret storage.",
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
        reason: "Route Antigravity Cloud Code PA traffic through the BB server relay and account pool",
      },
      {
        name: "BB_AGY_USAGE_URL",
        value: { serverPath: `/api/v1/plugins/${bb.pluginId}/http/usage` },
        reason: "Read aggregated Antigravity pool quota windows from the BB server",
      },
      {
        name: "BB_AGY_HUB_TOKEN",
        value: hubToken,
        reason: "Authenticate this machine with the Antigravity server relay hub",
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
      statusMessage: "Routed through BB server Antigravity account pool",
    };
  });

  const host = bb.hosts.experimental_client({
    contract: antigravityHostContract,
  });

  const providerReg = bb.providers.register({
    id: ANTIGRAVITY_PROVIDER_ID,
    displayName: "Antigravity",
    icon: "./icons/antigravity.svg",
    family: "antigravity",
    strings: {
      signInHint:
        "Add a pooled account with `bb antigravity account add` or run `agy acp --login` on the machine.",
      expiredHint:
        "Your Antigravity session expired. Run `bb antigravity account refresh` or `agy acp --login`, then reload.",
      installUrl: "https://antigravity.google/docs/getting-started",
      planModeCopy: "Antigravity will plan before executing changes.",
    },
    experimental_nativeSkillRoots: {
      user: [".agents/skills", ".claude/skills", ".gemini/skills"],
      project: [".agents/skills", ".claude/skills", ".gemini/skills"],
    },
    experimental_bridgeOptions: {
      acpDialect: ANTIGRAVITY_DIALECT_ID,
      acpLaunchSpec: {
        displayName: "Antigravity",
        command: "agy",
        args: ["acp"],
        env: {},
      },
    },
    maintenance: {
      health: true,
      usage: true,
      installation: false,
    },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["accept-edits", "auto", "full"],
      reasoningLevels: ["low", "medium", "high", "xhigh"],
    },
    reasoningLevels: [
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "XHigh" },
    ],
    composerActions: ["plan"],
    completedTurnDisplay: "flat",
    models: {
      fallback: [],
      scope: "host",
    },
    env: {
      passthrough: ["BB_ANTIGRAVITY_EXECUTABLE", "GEMINI_API_KEY"],
    },
    deriveProviderOptions(ctx) {
      const configuredMode = antigravityBridgeSettingsSchema.shape.defaultSessionMode
        .catch("auto")
        .parse(currentSettings.defaultSessionMode);
      const bridgeSettings: AntigravityBridgeSettings = {
        agyExecutable: currentSettings.agyExecutable,
        useProxy: currentSettings.useProxy,
        defaultSessionMode: ctx.promptMode === "plan" ? "plan" : configuredMode,
        idleHoldSec: currentSettings.idleHoldSec,
        maxHoldSec: currentSettings.maxHoldSec,
        authRetries: currentSettings.authRetries,
        autoInstallSubagentHook: currentSettings.autoInstallSubagentHook,
        autoInstallClaudeHooksBridge: currentSettings.autoInstallClaudeHooksBridge,
      };
      return {
        acpDialect: ANTIGRAVITY_DIALECT_ID,
        acpLaunchSpec: {
          displayName: "Antigravity",
          command: currentSettings.agyExecutable.trim() || "agy",
          args: ["acp"],
          env: {},
        },
        antigravitySettings: bridgeSettings,
      };
    },
  });

  bb.onDispose(() => {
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
