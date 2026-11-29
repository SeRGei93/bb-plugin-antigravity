import { PluginCliError, cliCommand } from "@get-bb/plugin-sdk";
import {
  AntigravityOAuthSessions,
  exchangeAuthorizationCode,
  fetchAccountProfileAndQuota,
  parseAuthCodeInput,
  type OAuthClientParams,
} from "./pool/oauth.js";
import type { AntigravityAccountPool, PooledAccountRecord } from "./pool/store.js";

export function formatAccountRow(acc: PooledAccountRecord): string {
  const g5 = acc.quota?.gemini5h ? `${acc.quota.gemini5h.usedPercent}%` : "—";
  const gw = acc.quota?.geminiWeekly ? `${acc.quota.geminiWeekly.usedPercent}%` : "—";
  const cw = acc.quota?.claudeWeekly ? `${acc.quota.claudeWeekly.usedPercent}%` : "—";
  const emailPart = acc.email ? ` <${acc.email}>` : "";
  const tierPart = acc.tierLabel ? ` [${acc.tierLabel}]` : "";
  const errPart = acc.errorMessage ? ` — ${acc.errorMessage}` : "";
  return `${acc.id}  prio=${acc.priority}  ${acc.status}  ${acc.label}${emailPart}${tierPart}  Gemini(5h=${g5}, wk=${gw})  Claude(wk=${cw})${errPart}`;
}

export function buildAccountCliCommands(deps: {
  pool: AntigravityAccountPool;
  oauthSessions: AntigravityOAuthSessions;
  getUpstreamBaseUrl: () => Promise<string>;
  resolveOAuthClient: (ctx: { threadId?: string; signal?: AbortSignal }) => Promise<OAuthClientParams>;
}) {
  const jsonOption = {
    type: "boolean" as const,
    description: "Emit machine-readable JSON",
  };

  return {
    "account add": cliCommand({
      summary: "Start a Google OAuth PKCE login session to add an account to the server pool",
      options: {
        label: { type: "string", description: "Display label for this account" },
        priority: {
          type: "integer",
          min: 0,
          max: 10_000,
          description: "Routing priority (lower numbers are used first, default 10, 20, ...)",
        },
        json: jsonOption,
      },
      async run(input, ctx) {
        const oauthClient = await deps.resolveOAuthClient(ctx);
        const defaultPrio = (deps.pool.listAccounts().length + 1) * 10;
        const started = deps.oauthSessions.start({
          oauthClient,
          label: input.options.label,
          priority: input.options.priority ?? defaultPrio,
        });
        if (input.options.json) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, ...started }) };
        }
        return {
          exitCode: 0,
          stdout: [
            "1. Open this URL in any browser and sign in to Google:",
            `   ${started.authUrl}`,
            "",
            "2. Copy the final URL (https://antigravity.google/oauth-callback?code=...) or authorization code and run:",
            `   printf '%s\\n' '<PASTE_URL_OR_CODE>' | bb antigravity account login-complete --session ${started.sessionId} --code-stdin`,
          ].join("\n"),
        };
      },
    }),

    "account login": cliCommand({
      summary: "Start a Google OAuth PKCE session to re-authenticate an existing pooled account",
      positionals: [{ name: "id", description: "Account ID to renew", required: true }],
      options: { json: jsonOption },
      async run(input, ctx) {
        const existing = deps.pool.listAccounts().find((a) => a.id === input.positionals.id);
        if (!existing) {
          throw new PluginCliError(`Account "${input.positionals.id}" not found.`, {
            code: "account_not_found",
            hint: "Run `bb antigravity account list` to view account IDs.",
          });
        }
        const oauthClient = await deps.resolveOAuthClient(ctx);
        const started = deps.oauthSessions.start({
          oauthClient,
          label: existing.label,
          priority: existing.priority,
          reloginAccountId: existing.id,
        });
        if (input.options.json) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, accountId: existing.id, ...started }) };
        }
        return {
          exitCode: 0,
          stdout: [
            `Re-authenticating account ${existing.label}${existing.email ? ` (${existing.email})` : ""}:`,
            `  ${started.authUrl}`,
            "",
            "Complete with:",
            `  printf '%s\\n' '<PASTE_URL_OR_CODE>' | bb antigravity account login-complete --session ${started.sessionId} --code-stdin`,
          ].join("\n"),
        };
      },
    }),

    "account login-complete": cliCommand({
      summary: "Complete a pending Google OAuth PKCE session with the callback URL or code",
      options: {
        session: { type: "string", required: true, description: "Session ID from `account add` or `account login`" },
        code: {
          type: "string",
          required: true,
          stdin: true,
          description: "Callback URL or authorization code (prefer `--code-stdin`)",
        },
        json: jsonOption,
      },
      async run(input) {
        const pending = deps.oauthSessions.consume(input.options.session);
        if (!pending) {
          throw new PluginCliError(`Login session "${input.options.session}" was not found or expired.`, {
            code: "session_expired",
            hint: "Start a fresh session with `bb antigravity account add`.",
          });
        }
        let authCode: string;
        try {
          authCode = parseAuthCodeInput(input.options.code, pending.state);
        } catch (err) {
          throw new PluginCliError(err instanceof Error ? err.message : String(err), {
            code: "invalid_code",
          });
        }

        const upstreamBaseUrl = await deps.getUpstreamBaseUrl();
        const tokens = await exchangeAuthorizationCode({
          oauthClient: pending.oauthClient,
          code: authCode,
          codeVerifier: pending.codeVerifier,
        });
        const profile = await fetchAccountProfileAndQuota({
          accessToken: tokens.accessToken,
          upstreamBaseUrl,
          includeEmail: true,
        });
        const saved = await deps.pool.addOrUpdateOAuthAccount({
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

        if (input.options.json) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, account: saved }) };
        }
        return { exitCode: 0, stdout: `Added/updated account:\n  ${formatAccountRow(saved)}` };
      },
    }),

    "account list": cliCommand({
      summary: "List pooled Antigravity accounts and their 5-hour / weekly quota usage",
      options: {
        refresh: { type: "boolean", description: "Refresh live quotas from Google before listing" },
        json: jsonOption,
      },
      async run(input) {
        if (input.options.refresh) {
          await deps.pool.refreshAllEnabledQuotas();
        }
        const accounts = deps.pool.listAccounts();
        if (input.options.json) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, accounts }) };
        }
        if (accounts.length === 0) {
          return {
            exitCode: 0,
            stdout:
              "No accounts in pool (running in transparent Server Relay mode). Add one with `bb antigravity account add`.",
          };
        }
        return { exitCode: 0, stdout: accounts.map(formatAccountRow).join("\n") };
      },
    }),

    "account refresh": cliCommand({
      summary: "Refresh OAuth token and quota windows for one account or all enabled accounts",
      positionals: [{ name: "id", description: "Optional account ID (omit to refresh all)", required: false }],
      options: { json: jsonOption },
      async run(input) {
        if (input.positionals.id) {
          const refreshed = await deps.pool.refreshAccountQuota(input.positionals.id, true);
          if (!refreshed) {
            throw new PluginCliError(`Account "${input.positionals.id}" not found.`, {
              code: "account_not_found",
            });
          }
          if (input.options.json) {
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, account: refreshed }) };
          }
          return { exitCode: 0, stdout: formatAccountRow(refreshed) };
        }

        await deps.pool.refreshAllEnabledQuotas();
        const accounts = deps.pool.listAccounts();
        if (input.options.json) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, accounts }) };
        }
        return {
          exitCode: 0,
          stdout: accounts.length ? accounts.map(formatAccountRow).join("\n") : "No accounts in pool.",
        };
      },
    }),

    "account enable": cliCommand({
      summary: "Enable a pooled account",
      positionals: [{ name: "id", description: "Account ID", required: true }],
      options: { json: jsonOption },
      async run(input) {
        const updated = deps.pool.setEnabled(input.positionals.id, true);
        if (!updated) {
          throw new PluginCliError(`Account "${input.positionals.id}" not found.`, { code: "account_not_found" });
        }
        return {
          exitCode: 0,
          stdout: input.options.json ? JSON.stringify({ ok: true, account: updated }) : formatAccountRow(updated),
        };
      },
    }),

    "account disable": cliCommand({
      summary: "Disable a pooled account without deleting its credentials",
      positionals: [{ name: "id", description: "Account ID", required: true }],
      options: { json: jsonOption },
      async run(input) {
        const updated = deps.pool.setEnabled(input.positionals.id, false);
        if (!updated) {
          throw new PluginCliError(`Account "${input.positionals.id}" not found.`, { code: "account_not_found" });
        }
        return {
          exitCode: 0,
          stdout: input.options.json ? JSON.stringify({ ok: true, account: updated }) : formatAccountRow(updated),
        };
      },
    }),

    "account priority": cliCommand({
      summary: "Set routing priority for a pooled account (lower numbers are preferred)",
      positionals: [
        { name: "id", description: "Account ID", required: true },
        { name: "priority", description: "Integer priority (0..10000)", required: true },
      ],
      options: { json: jsonOption },
      async run(input) {
        const prio = Number.parseInt(input.positionals.priority, 10);
        if (!Number.isFinite(prio) || prio < 0 || prio > 10_000) {
          throw new PluginCliError("Priority must be an integer between 0 and 10000.", { code: "invalid_priority" });
        }
        const updated = deps.pool.setPriority(input.positionals.id, prio);
        if (!updated) {
          throw new PluginCliError(`Account "${input.positionals.id}" not found.`, { code: "account_not_found" });
        }
        return {
          exitCode: 0,
          stdout: input.options.json ? JSON.stringify({ ok: true, account: updated }) : formatAccountRow(updated),
        };
      },
    }),

    "account remove": cliCommand({
      summary: "Remove a pooled account and delete its stored tokens",
      positionals: [{ name: "id", description: "Account ID", required: true }],
      options: { json: jsonOption },
      async run(input) {
        const removed = await deps.pool.removeAccount(input.positionals.id);
        if (!removed) {
          throw new PluginCliError(`Account "${input.positionals.id}" not found.`, { code: "account_not_found" });
        }
        return {
          exitCode: 0,
          stdout: input.options.json
            ? JSON.stringify({ ok: true, removedId: input.positionals.id })
            : `Removed account ${input.positionals.id}.`,
        };
      },
    }),
  };
}
