import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const POOL_REALTIME_CHANNEL = "pool-updated";

export const quotaWindowSchema = z.object({
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
});

export const accountQuotaSnapshotSchema = z.object({
  gemini5h: quotaWindowSchema.nullable(),
  geminiWeekly: quotaWindowSchema.nullable(),
  claude5h: quotaWindowSchema.nullable(),
  claudeWeekly: quotaWindowSchema.nullable(),
  observedAt: z.number(),
});

export const pooledAccountSchema = z.object({
  id: z.string(),
  label: z.string(),
  email: z.string().nullable(),
  project: z.string(),
  tierId: z.string().nullable(),
  tierLabel: z.string().nullable(),
  priority: z.number(),
  enabled: z.boolean(),
  status: z.enum(["ready", "exhausted", "error", "disabled"]),
  errorMessage: z.string().nullable(),
  heldUntilGemini: z.number().nullable(),
  heldUntilClaude: z.number().nullable(),
  quota: accountQuotaSnapshotSchema.nullable(),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
});

export type AdminPooledAccount = z.infer<typeof pooledAccountSchema>;

export const antigravityAdminRpcContract = defineRpcContract({
  "pool.getState": {
    input: z.object({
      refresh: z.boolean().optional(),
    }),
    output: z.object({
      serverRelayEnabled: z.boolean(),
      poolRoutingEnabled: z.boolean(),
      switchThresholdPercent: z.number(),
      accounts: z.array(pooledAccountSchema),
    }),
  },
  "pool.startOAuth": {
    input: z.object({
      label: z.string().max(80).optional(),
      priority: z.number().int().min(1).max(10_000).optional(),
      reloginAccountId: z.string().min(1).optional(),
    }),
    output: z.object({
      sessionId: z.string(),
      authorizeUrl: z.string(),
      expiresAt: z.number(),
    }),
  },
  "pool.completeOAuth": {
    input: z.object({
      sessionId: z.string().min(1),
      codeOrCallbackUrl: z.string().min(1),
    }),
    output: z.object({
      account: pooledAccountSchema,
      accounts: z.array(pooledAccountSchema),
    }),
  },
  "pool.refreshQuotas": {
    input: z.object({
      accountId: z.string().min(1).optional(),
    }),
    output: z.object({
      accounts: z.array(pooledAccountSchema),
    }),
  },
  "pool.setEnabled": {
    input: z.object({
      accountId: z.string().min(1),
      enabled: z.boolean(),
    }),
    output: z.object({
      accounts: z.array(pooledAccountSchema),
    }),
  },
  "pool.setPriority": {
    input: z.object({
      accountId: z.string().min(1),
      priority: z.number().int().min(1).max(10_000),
    }),
    output: z.object({
      accounts: z.array(pooledAccountSchema),
    }),
  },
  "pool.removeAccount": {
    input: z.object({
      accountId: z.string().min(1),
    }),
    output: z.object({
      accounts: z.array(pooledAccountSchema),
    }),
  },
  "session.getPermissionState": {
    input: z.object({
      threadId: z.string().min(1).optional(),
    }),
    output: z.object({
      threadMode: z.enum(["accept-edits", "auto", "full"]).nullable(),
      preferredMode: z.enum(["accept-edits", "auto", "full"]).nullable(),
    }),
  },
  "session.setLivePermissionMode": {
    input: z.object({
      threadId: z.string().min(1).optional(),
      permissionMode: z.enum(["accept-edits", "auto", "full"]),
    }),
    output: z.object({
      ok: z.boolean(),
    }),
  },
});
