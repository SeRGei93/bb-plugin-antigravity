import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  POOL_REALTIME_CHANNEL,
  antigravityAdminRpcContract,
} from "./admin-rpc-contract.js";
import {
  exchangeAuthorizationCode,
  fetchAccountProfileAndQuota,
  parseAuthCodeInput,
  type AntigravityOAuthSessions,
  type OAuthClientParams,
} from "./oauth.js";
import type { AntigravityAccountPool } from "./store.js";

export interface AdminRpcDeps {
  bb: BbPluginApi;
  pool: AntigravityAccountPool;
  oauthSessions: AntigravityOAuthSessions;
  getSettingsSnapshot: () => Promise<{
    serverRelayEnabled: boolean;
    poolRoutingEnabled: boolean;
    switchThresholdPercent: number;
    upstreamBaseUrl: string;
  }>;
  resolveOAuthClient: (signal?: AbortSignal) => Promise<OAuthClientParams>;
  setHostLivePermissionMode: (
    hostId: string,
    threadId: string,
    permissionMode: "accept-edits" | "auto" | "full",
  ) => Promise<void>;
}

export function registerAntigravityAdminRpc(deps: AdminRpcDeps): void {
  const notifyUpdated = () => {
    deps.bb.realtime.publish(POOL_REALTIME_CHANNEL, {});
  };

  deps.bb.rpc.register(antigravityAdminRpcContract, {
    async "pool.getState"(input) {
      if (input.refresh) {
        await deps.pool.refreshAllEnabledQuotas();
      }
      const cfg = await deps.getSettingsSnapshot();
      return {
        serverRelayEnabled: cfg.serverRelayEnabled,
        poolRoutingEnabled: cfg.poolRoutingEnabled,
        switchThresholdPercent: cfg.switchThresholdPercent,
        accounts: deps.pool.listAccounts(),
      };
    },

    async "pool.startOAuth"(input) {
      let defaultPriority = (deps.pool.listAccounts().length + 1) * 10;
      if (input.reloginAccountId) {
        const existing = deps.pool.listAccounts().find((a) => a.id === input.reloginAccountId);
        if (!existing) {
          throw new Error("Аккаунт для повторного входа не найден.");
        }
        defaultPriority = existing.priority;
      }
      const oauthClient = await deps.resolveOAuthClient();
      const session = deps.oauthSessions.start({
        oauthClient,
        label: input.label?.trim() || null,
        priority: input.priority ?? defaultPriority,
        reloginAccountId: input.reloginAccountId ?? null,
      });
      return {
        sessionId: session.sessionId,
        authorizeUrl: session.authUrl,
        expiresAt: session.expiresAt,
      };
    },

    async "pool.completeOAuth"(input) {
      const pending = deps.oauthSessions.consume(input.sessionId.trim());
      if (!pending) {
        throw new Error(
          "Сессия авторизации истекла или уже была использована. Нажмите «+ Добавить Google-аккаунт» ещё раз.",
        );
      }

      const authCode = parseAuthCodeInput(input.codeOrCallbackUrl, pending.state);
      const tokens = await exchangeAuthorizationCode({
        oauthClient: pending.oauthClient,
        code: authCode,
        codeVerifier: pending.codeVerifier,
      });

      const cfg = await deps.getSettingsSnapshot();
      const profile = await fetchAccountProfileAndQuota({
        accessToken: tokens.accessToken,
        upstreamBaseUrl: cfg.upstreamBaseUrl,
        includeEmail: true,
      });

      const account = await deps.pool.addOrUpdateOAuthAccount({
        reloginAccountId: pending.reloginAccountId,
        label: pending.label,
        priority: pending.priority,
        email: profile.email,
        project: profile.project,
        tierId: profile.tierId,
        tierLabel: profile.tierLabel,
        quota: profile.quota,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        oauthClient: pending.oauthClient,
      });

      notifyUpdated();
      return {
        account,
        accounts: deps.pool.listAccounts(),
      };
    },

    async "pool.refreshQuotas"(input) {
      if (input.accountId) {
        const existing = deps.pool.listAccounts().find((a) => a.id === input.accountId);
        if (!existing) {
          throw new Error("Аккаунт не найден.");
        }
        await deps.pool.refreshAccountQuota(existing.id, true);
      } else {
        await deps.pool.refreshAllEnabledQuotas();
      }
      notifyUpdated();
      return { accounts: deps.pool.listAccounts() };
    },

    async "pool.setEnabled"(input) {
      const updated = deps.pool.setEnabled(input.accountId, input.enabled);
      if (!updated) {
        throw new Error("Аккаунт не найден.");
      }
      notifyUpdated();
      return { accounts: deps.pool.listAccounts() };
    },

    async "pool.setPriority"(input) {
      const updated = deps.pool.setPriority(input.accountId, input.priority);
      if (!updated) {
        throw new Error("Аккаунт не найден.");
      }
      notifyUpdated();
      return { accounts: deps.pool.listAccounts() };
    },

    async "pool.removeAccount"(input) {
      const removed = await deps.pool.removeAccount(input.accountId);
      if (!removed) {
        throw new Error("Аккаунт не найден.");
      }
      notifyUpdated();
      return { accounts: deps.pool.listAccounts() };
    },

    async "session.setLivePermissionMode"(input) {
      const thread = await deps.bb.sdk.threads.get({ threadId: input.threadId });
      if (thread.environmentId !== null) {
        const env = await deps.bb.sdk.environments.get({ environmentId: thread.environmentId });
        await deps.setHostLivePermissionMode(env.hostId, input.threadId, input.permissionMode);
      }
      return { ok: true };
    },
  });
}
