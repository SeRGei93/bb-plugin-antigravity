import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { buildAccountCliCommands, formatAccountRow } from "./cli-accounts.js";
import type {
  HooksActionOutput,
  HostStatusOutput,
} from "./contract.js";
import type {
  AntigravityOAuthSessions,
  OAuthClientParams,
} from "./pool/oauth.js";
import type { AntigravityAccountPool, PooledAccountRecord } from "./pool/store.js";

export interface AntigravityCliDeps {
  bb: BbPluginApi;
  pool: AntigravityAccountPool;
  oauthSessions: AntigravityOAuthSessions;
  getSettingsSnapshot: () => Promise<{
    agyExecutable: string;
    serverRelayEnabled: boolean;
    poolRoutingEnabled: boolean;
    switchThresholdPercent: number;
    upstreamBaseUrl: string;
    autoInstallSubagentHook: boolean;
    autoInstallClaudeHooksBridge: boolean;
  }>;
  callHostStatus: (
    hostId: string,
    input: { agyExecutable?: string; includeUsage: boolean },
    signal?: AbortSignal,
  ) => Promise<HostStatusOutput>;
  callHostSetupHooks: (
    hostId: string,
    input: { subagentHook: boolean; claudeHooksBridge: boolean; force: boolean },
    signal?: AbortSignal,
  ) => Promise<HooksActionOutput>;
  callHostRemoveHooks: (
    hostId: string,
    signal?: AbortSignal,
  ) => Promise<HooksActionOutput>;
  callDiscoverOAuthClient: (
    hostId: string,
    agyExecutable?: string,
    signal?: AbortSignal,
  ) => Promise<OAuthClientParams | null>;
}

async function resolveTargetHost(
  bb: BbPluginApi,
  args: { machine?: string; threadId?: string },
): Promise<{ hostId: string; hostName: string }> {
  const hosts = await bb.sdk.hosts.list();
  if (args.machine && args.machine.trim() !== "") {
    const query = args.machine.trim().toLowerCase();
    const matched = hosts.find(
      (h) => h.id.toLowerCase() === query || h.name.toLowerCase() === query,
    );
    if (!matched) {
      throw new PluginCliError(`Unknown machine "${args.machine}".`, {
        code: "machine_not_found",
        hint: "Run `bb machine list` to inspect enrolled machine IDs and names.",
      });
    }
    return { hostId: matched.id, hostName: matched.name };
  }

  if (args.threadId) {
    try {
      const thread = await bb.sdk.threads.get({ threadId: args.threadId });
      if (thread.environmentId !== null) {
        const env = await bb.sdk.environments.get({ environmentId: thread.environmentId });
        const matched = hosts.find((h) => h.id === env.hostId);
        return { hostId: env.hostId, hostName: matched?.name ?? env.hostId };
      }
    } catch {
      // выберем подключённую машину ниже
    }
  }

  const connected = hosts.filter((h) => h.status === "connected");
  const chosen = connected[0] ?? hosts[0];
  if (!chosen) {
    throw new PluginCliError("No enrolled machines found.", {
      code: "no_machines",
      hint: "Enroll or connect a machine first, or check `bb machine list`.",
    });
  }
  return { hostId: chosen.id, hostName: chosen.name };
}

function formatStatusText(args: {
  hostName: string;
  hostId: string;
  status: HostStatusOutput;
  serverRelayEnabled: boolean;
  poolRoutingEnabled: boolean;
  accounts: PooledAccountRecord[];
}): string {
  const { hostName, hostId, status, serverRelayEnabled, poolRoutingEnabled, accounts } = args;
  const readyCount = accounts.filter((a) => a.status === "ready").length;
  const lines: string[] = [
    `Server Relay: ${serverRelayEnabled ? "enabled" : "disabled"} (/api/v1/plugins/antigravity/http/relay)`,
    `Account Pool: ${poolRoutingEnabled ? "enabled" : "disabled"} (${accounts.length} account(s), ${readyCount} ready)`,
    `Machine: ${hostName} (${hostId})`,
    `Executable: ${status.agyPath ?? "not found"}${status.agyVersion ? ` (v${status.agyVersion})` : ""}`,
    `Hooks file: ${status.hooksPath}`,
    `  Subagent approvals hook: ${status.subagentHook}`,
    `  Claude project hooks bridge: ${status.claudeHooksBridge}`,
  ];

  if (accounts.length > 0) {
    lines.push("Pooled accounts:");
    for (const acc of accounts) {
      lines.push(`  ${formatAccountRow(acc)}`);
    }
  } else if (status.usage.status === "ok") {
    lines.push(`Local machine usage${status.usage.planLabel ? ` (${status.usage.planLabel})` : ""}:`);
    for (const w of status.usage.windows) {
      const reset = w.resetsAt ? ` (resets ${w.resetsAt})` : " (unused)";
      lines.push(`  ${w.label}: ${w.usedPercent}% used${reset}`);
    }
  } else {
    lines.push(`Local machine usage: ${status.usage.status}`);
  }

  return lines.join("\n");
}

function formatHooksActionText(hostName: string, result: HooksActionOutput): string {
  return [
    `Machine: ${hostName}`,
    `Hooks file: ${result.hooksPath} (${result.changed ? "updated" : "unchanged"})`,
    `  Subagent approvals hook: ${result.subagentHook}`,
    `  Claude project hooks bridge: ${result.claudeHooksBridge}`,
  ].join("\n");
}

export function buildAntigravityCli(deps: AntigravityCliDeps) {
  const machineOption = {
    type: "string" as const,
    aliases: ["host"],
    description: "Target machine ID or name (defaults to the invoking thread's host)",
  };
  const jsonOption = {
    type: "boolean" as const,
    description: "Emit machine-readable JSON",
  };

  return defineCli({
    name: "antigravity",
    summary: "Manage Google Antigravity server relay, account pool, quota usage, and hooks",
    commands: {
      status: cliCommand({
        summary: "Show server relay, pooled accounts, target machine agy binary, hooks, and quota usage",
        options: {
          machine: machineOption,
          "no-usage": {
            type: "boolean",
            description: "Skip querying live local machine usage",
          },
          json: jsonOption,
        },
        async run(input, ctx) {
          const target = await resolveTargetHost(deps.bb, {
            machine: input.options.machine,
            threadId: ctx.threadId,
          });
          const cfg = await deps.getSettingsSnapshot();
          const accounts = deps.pool.listAccounts();
          const includeLocalUsage = input.options["no-usage"] !== true && accounts.length === 0;
          const result = await deps.callHostStatus(
            target.hostId,
            {
              ...(cfg.agyExecutable.trim() ? { agyExecutable: cfg.agyExecutable.trim() } : {}),
              includeUsage: includeLocalUsage,
            },
            ctx.signal,
          );

          if (input.options.json) {
            const agg =
              accounts.length > 0
                ? deps.pool.buildAggregatedUsageResult(cfg.switchThresholdPercent)
                : null;
            const mergedUsage =
              agg && agg.supported && agg.usage.status === "ok"
                ? {
                    status: "ok" as const,
                    planLabel: agg.usage.planLabel,
                    windows: agg.usage.windows,
                  }
                : result.usage;
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                serverRelayEnabled: cfg.serverRelayEnabled,
                poolRoutingEnabled: cfg.poolRoutingEnabled,
                accounts,
                hostId: target.hostId,
                hostName: target.hostName,
                ...result,
                usage: mergedUsage,
              }),
            };
          }

          return {
            exitCode: 0,
            stdout: formatStatusText({
              hostName: target.hostName,
              hostId: target.hostId,
              status: result,
              serverRelayEnabled: cfg.serverRelayEnabled,
              poolRoutingEnabled: cfg.poolRoutingEnabled,
              accounts,
            }),
          };
        },
      }),

      usage: cliCommand({
        summary: "Show pooled or machine Antigravity 5-hour and weekly quota windows",
        options: {
          machine: machineOption,
          json: jsonOption,
        },
        async run(input, ctx) {
          const cfg = await deps.getSettingsSnapshot();
          const enabledAccounts = deps.pool.listAccounts().filter((a) => a.enabled);
          if (cfg.poolRoutingEnabled && enabledAccounts.length > 0) {
            const agg = deps.pool.buildAggregatedUsageResult(cfg.switchThresholdPercent);
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, mode: "pool", ...agg }) };
            }
            if (!agg.supported || agg.usage.status !== "ok") {
              throw new PluginCliError("Pooled usage is currently unavailable.", {
                code: "pool_usage_unavailable",
                hint: "Run `bb antigravity account list --refresh` to inspect account errors.",
              });
            }
            const lines = [
              `Pool: ${agg.usage.planLabel ?? "Antigravity"}`,
              ...agg.usage.windows.map(
                (w) => `  ${w.label}: ${w.usedPercent}% used (${w.resetsAt ? `resets ${w.resetsAt}` : "unused"})`,
              ),
            ];
            return { exitCode: 0, stdout: lines.join("\n") };
          }

          const target = await resolveTargetHost(deps.bb, {
            machine: input.options.machine,
            threadId: ctx.threadId,
          });
          const result = await deps.callHostStatus(
            target.hostId,
            {
              ...(cfg.agyExecutable.trim() ? { agyExecutable: cfg.agyExecutable.trim() } : {}),
              includeUsage: true,
            },
            ctx.signal,
          );
          if (input.options.json) {
            return {
              exitCode: result.usage.status === "ok" ? 0 : 1,
              stdout: JSON.stringify({
                ok: result.usage.status === "ok",
                mode: "machine",
                hostId: target.hostId,
                usage: result.usage,
              }),
            };
          }
          if (result.usage.status !== "ok") {
            throw new PluginCliError(
              result.usage.message ?? `Antigravity usage is ${result.usage.status}.`,
              {
                code: `usage_${result.usage.status}`,
                hint: "Add an account via `bb antigravity account add` or run `agy acp --login` on the host.",
              },
            );
          }
          return {
            exitCode: 0,
            stdout: result.usage.windows
              .map((w) => `${w.label}: ${w.usedPercent}% used (${w.resetsAt ? `resets ${w.resetsAt}` : "unused"})`)
              .join("\n"),
          };
        },
      }),

      ...buildAccountCliCommands({
        pool: deps.pool,
        oauthSessions: deps.oauthSessions,
        getUpstreamBaseUrl: async () => (await deps.getSettingsSnapshot()).upstreamBaseUrl,
        resolveOAuthClient: async (ctx) => {
          const cfg = await deps.getSettingsSnapshot();
          const hosts = await deps.bb.sdk.hosts.list();
          const connected = hosts.filter((h) => h.status === "connected");
          const preferred = ctx.threadId
            ? await resolveTargetHost(deps.bb, { threadId: ctx.threadId }).catch(() => null)
            : null;
          const orderedIds = [
            ...(preferred ? [preferred.hostId] : []),
            ...connected.map((h) => h.id).filter((id) => id !== preferred?.hostId),
          ];
          for (const hostId of orderedIds) {
            const discovered = await deps.callDiscoverOAuthClient(
              hostId,
              cfg.agyExecutable.trim() || undefined,
              ctx.signal,
            );
            if (discovered) return discovered;
          }
          throw new PluginCliError(
            "Could not discover the Antigravity OAuth client from any connected machine.",
            {
              code: "oauth_client_not_found",
              hint: "Ensure `agy` is installed on at least one connected BB machine.",
            },
          );
        },
      }),

      "token rotate": cliCommand({
        summary: "Rotate a machine's relay hub authentication token (keeps previous token valid for 10m)",
        options: {
          machine: machineOption,
          json: jsonOption,
        },
        async run(input, ctx) {
          const target = await resolveTargetHost(deps.bb, {
            machine: input.options.machine,
            threadId: ctx.threadId,
          });
          await deps.pool.rotateHostToken(target.hostId);
          return {
            exitCode: 0,
            stdout: input.options.json
              ? JSON.stringify({ ok: true, hostId: target.hostId, hostName: target.hostName })
              : `Rotated relay token for ${target.hostName} (${target.hostId}).`,
          };
        },
      }),

      "hooks install": cliCommand({
        summary: "Install or update Antigravity PreToolUse hooks in ~/.gemini/config/hooks.json",
        options: {
          machine: machineOption,
          force: {
            type: "boolean",
            description: "Overwrite existing hook commands even if they point to an external script",
          },
          json: jsonOption,
        },
        async run(input, ctx) {
          const target = await resolveTargetHost(deps.bb, {
            machine: input.options.machine,
            threadId: ctx.threadId,
          });
          const cfg = await deps.getSettingsSnapshot();
          const result = await deps.callHostSetupHooks(
            target.hostId,
            {
              subagentHook: cfg.autoInstallSubagentHook,
              claudeHooksBridge: cfg.autoInstallClaudeHooksBridge,
              force: input.options.force === true,
            },
            ctx.signal,
          );
          if (input.options.json) {
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, ...result }) };
          }
          return { exitCode: 0, stdout: formatHooksActionText(target.hostName, result) };
        },
      }),

      "hooks remove": cliCommand({
        summary: "Remove plugin-managed PreToolUse hooks from ~/.gemini/config/hooks.json",
        options: {
          machine: machineOption,
          json: jsonOption,
        },
        async run(input, ctx) {
          const target = await resolveTargetHost(deps.bb, {
            machine: input.options.machine,
            threadId: ctx.threadId,
          });
          const result = await deps.callHostRemoveHooks(target.hostId, ctx.signal);
          if (input.options.json) {
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, ...result }) };
          }
          return { exitCode: 0, stdout: formatHooksActionText(target.hostName, result) };
        },
      }),
    },
  });
}
