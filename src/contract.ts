import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const ANTIGRAVITY_PROVIDER_ID = "antigravity";
export const ANTIGRAVITY_DIALECT_ID = "antigravity";
export const DEFAULT_SOCK_DIR_REL = ".cache/agy-acp-proxy/sock";
export const DEFAULT_LOG_DIR_REL = ".cache/agy-acp-proxy";
export const DEFAULT_LIVE_MODES_DIR_REL = ".cache/agy-acp-proxy/live-modes";
export const DEFAULT_INSTRUCTIONS_DIR_REL = ".cache/agy-acp-proxy/instructions";

export const antigravitySessionModeValues = ["auto", "accept-edits", "default", "plan", "off"] as const;
export type AntigravitySessionMode = (typeof antigravitySessionModeValues)[number];

export const antigravityBridgeSettingsSchema = z.object({
  agyExecutable: z.string().default(""),
  useProxy: z.boolean().default(true),
  defaultSessionMode: z.enum(antigravitySessionModeValues).default("auto"),
  idleHoldSec: z.number().int().min(10).max(86_400).default(900),
  maxHoldSec: z.number().int().min(60).max(86_400).default(14_400),
  authRetries: z.number().int().min(0).max(10).default(2),
  autoInstallSubagentHook: z.boolean().default(true),
  autoInstallClaudeHooksBridge: z.boolean().default(true),
  commandDescriptionsEnabled: z.boolean().default(true),
  cliSandbox: z.boolean().default(false),
});

export type AntigravityBridgeSettings = z.infer<typeof antigravityBridgeSettingsSchema>;

export const hookStateSchema = z.enum(["installed", "external", "missing"]);
export type HookState = z.infer<typeof hookStateSchema>;

export const usageBucketWindowSchema = z.object({
  label: z.string(),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
});

export const hostStatusOutputSchema = z.object({
  agyPath: z.string().nullable(),
  agyVersion: z.string().nullable(),
  runtimeDir: z.string(),
  hooksPath: z.string(),
  subagentHook: hookStateSchema,
  claudeHooksBridge: hookStateSchema,
  credits: z
    .object({
      remainingCredits: z.number(),
      upgradeUri: z.string().nullable(),
    })
    .nullable(),
  usage: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("ok"),
      planLabel: z.string().nullable(),
      windows: z.array(usageBucketWindowSchema),
    }),
    z.object({
      status: z.enum(["not_installed", "unauthenticated", "expired", "error"]),
      message: z.string().optional(),
    }),
  ]),
});

export type HostStatusOutput = z.infer<typeof hostStatusOutputSchema>;

export const hooksActionOutputSchema = z.object({
  hooksPath: z.string(),
  runtimeDir: z.string(),
  subagentHook: hookStateSchema,
  claudeHooksBridge: hookStateSchema,
  changed: z.boolean(),
});

export type HooksActionOutput = z.infer<typeof hooksActionOutputSchema>;

export const swarmMemberSchema = z
  .object({
    name: z.string(),
    role: z.string(),
    phase: z.string(),
    model: z.string().nullable(),
    workspaceMode: z.string().nullable(),
    killed: z.boolean(),
    lastReadSeq: z.number().int().nullable(),
  })
  .strict();

export type SwarmMember = z.infer<typeof swarmMemberSchema>;

export const swarmMessageSchema = z
  .object({
    seq: z.number().int(),
    agent: z.string(),
    text: z.string(),
    time: z.string().nullable(),
    kind: z.string().nullable(),
    channel: z.string().nullable(),
  })
  .strict();

export type SwarmMessage = z.infer<typeof swarmMessageSchema>;

export function swarmMentionPattern(agent: string): RegExp {
  const escaped = agent.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  return new RegExp(String.raw`(?<![\p{L}\p{N}_@-])@${escaped}(?![\p{L}\p{N}_-])`, "u");
}

export const swarmPlanThreadSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    goal: z.string().nullable(),
    tasks: z.array(z.string()),
  })
  .strict();

export const swarmPlanSchema = z
  .object({
    goalTitle: z.string().nullable(),
    goalLine: z.string().nullable(),
    tasks: z.record(z.string(), z.string()),
    threads: z.array(swarmPlanThreadSchema),
  })
  .strict();

export type SwarmPlan = z.infer<typeof swarmPlanSchema>;

export const swarmBoardSnapshotSchema = z
  .object({
    exists: z.boolean(),
    providerThreadId: z.string().nullable(),
    title: z.string().nullable(),
    swarmId: z.string().nullable(),
    createdAt: z.string().nullable(),
    plan: swarmPlanSchema.nullable(),
    members: z.array(swarmMemberSchema),
    messages: z.array(swarmMessageSchema),
    totalMessages: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();

export type SwarmBoardSnapshot = z.infer<typeof swarmBoardSnapshotSchema>;

export function emptySwarmBoardSnapshot(providerThreadId: string | null = null): SwarmBoardSnapshot {
  return {
    exists: false,
    providerThreadId,
    title: null,
    swarmId: null,
    createdAt: null,
    plan: null,
    members: [],
    messages: [],
    totalMessages: 0,
    truncated: false,
  };
}

export const antigravitySwarmRpcContract = defineRpcContract({
  getSwarmBoard: {
    input: z
      .object({
        threadId: z.string().min(1),
      })
      .strict(),
    output: swarmBoardSnapshotSchema,
    tags: ({ threadId }: { threadId: string }) => [`swarm:${threadId}`],
  },
});

export const antigravityHostContract = defineRpcContract({
  status: {
    input: z
      .object({
        agyExecutable: z.string().optional(),
        includeUsage: z.boolean().default(true),
      })
      .strict(),
    output: hostStatusOutputSchema,
    experimental_retryable: true,
  },
  setupHooks: {
    input: z
      .object({
        subagentHook: z.boolean().default(true),
        claudeHooksBridge: z.boolean().default(true),
        force: z.boolean().default(false),
      })
      .strict(),
    output: hooksActionOutputSchema,
  },
  removeHooks: {
    input: z.object({}).strict(),
    output: hooksActionOutputSchema,
  },
  discoverOAuthClient: {
    input: z
      .object({
        agyExecutable: z.string().optional(),
      })
      .strict(),
    output: z.object({
      found: z.boolean(),
      clientId: z.string().nullable(),
      redirectUri: z.string().nullable(),
      scopes: z.string().nullable(),
      secretCandidates: z.array(z.string()),
    }),
    experimental_retryable: true,
  },
  setLivePermissionMode: {
    input: z
      .object({
        threadId: z.string().min(1),
        permissionMode: z.enum(["accept-edits", "auto", "full"]),
      })
      .strict(),
    output: z.object({
      ok: z.boolean(),
    }),
  },
  readSwarmBoard: {
    input: z
      .object({
        providerThreadId: z.string().min(1),
      })
      .strict(),
    output: swarmBoardSnapshotSchema,
    experimental_retryable: true,
  },
});
