import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { ANTIGRAVITY_PROVIDER_ID } from "../contract.js";
import type { AntigravityAccountPool, PooledAccountRecord } from "./store.js";

const usagePlanSchema = z.object({
  id: z.string().min(1),
  multiplier: z.number().int().positive().nullable(),
});

const usageIdentityFields = {
  plan: usagePlanSchema.nullable().default(null),
  accountEmail: z.string().nullable(),
  planLabel: z.string().nullable(),
};

const usageWindowKindSchema = z.enum(["five-hour", "daily", "weekly", "custom"]);

const usageWindowSchema = z.object({
  kind: usageWindowKindSchema.default("custom"),
  id: z.string().min(1),
  label: z.string().min(1),
  usedPercent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
  model: z.string().nullable(),
  cost: z
    .object({
      usedUsdCents: z.number().nonnegative(),
      limitUsdCents: z.number().positive(),
    })
    .nullable(),
});

const resourceUsageSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    ...usageIdentityFields,
    windows: z.array(usageWindowSchema),
  }),
  z.object({ status: z.literal("not_installed"), ...usageIdentityFields }),
  z.object({ status: z.literal("unauthenticated"), ...usageIdentityFields }),
  z.object({ status: z.literal("expired"), ...usageIdentityFields }),
  z.object({
    status: z.literal("error"),
    ...usageIdentityFields,
    message: z.string(),
  }),
]);

const accountKeySchema = z.string().min(1).nullable().default(null);

const usageResourceSchema = z.object({
  id: z.string().min(1),
  accountKey: accountKeySchema,
  providerId: z.string().min(1),
  label: z.string().min(1),
  scope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("shared") }),
    z.object({
      kind: z.literal("host"),
      hostId: z.string().min(1),
      hostName: z.string().min(1),
    }),
  ]),
});

const LIST_RESOURCES_METHOD = "provider-usage.v1.listResources" as const;
const GET_RESOURCE_METHOD = "provider-usage.v1.getResource" as const;

export const antigravityUsageSourceContract = defineRpcContract({
  [LIST_RESOURCES_METHOD]: {
    input: z.object({}),
    output: z.object({
      label: z.string().min(1).optional(),
      resources: z.array(usageResourceSchema),
    }),
    experimental_description:
      "Список пуллированных аккаунтов Antigravity для витрины Settings → Usage.",
  },
  [GET_RESOURCE_METHOD]: {
    input: z.object({
      resourceId: z.string().min(1),
      refresh: z.boolean(),
    }),
    output: z.object({
      accountKey: accountKeySchema,
      observedAt: z.number().int().nonnegative().nullable(),
      usage: resourceUsageSchema,
    }),
    experimental_description:
      "Квоты конкретного аккаунта в пуле Antigravity с поддержкой принудительного обновления.",
  },
});

export function formatPooledAccountResourceUsage(acc: PooledAccountRecord): z.infer<
  (typeof antigravityUsageSourceContract)[typeof GET_RESOURCE_METHOD]["output"]
> {
  const plan = acc.tierId ? { id: acc.tierId, multiplier: null } : null;
  const meta = {
    plan,
    accountEmail: acc.email,
    planLabel: acc.tierLabel ?? acc.label,
  };

  if (acc.errorMessage) {
    return {
      accountKey: null,
      observedAt: acc.quota?.observedAt ?? null,
      usage: {
        status: "error",
        ...meta,
        message: acc.errorMessage,
      },
    };
  }

  if (!acc.quota) {
    return {
      accountKey: null,
      observedAt: null,
      usage: {
        status: "error",
        ...meta,
        message: "Квоты для этого аккаунта ещё не были прочитаны. Нажмите Refresh.",
      },
    };
  }

  const windows: Array<z.infer<typeof usageWindowSchema>> = [];
  const q = acc.quota;
  if (q.gemini5h) {
    windows.push({
      kind: "five-hour",
      id: "gemini-5h",
      label: "Gemini · 5h",
      usedPercent: q.gemini5h.usedPercent,
      resetsAt: q.gemini5h.resetsAt,
      model: "gemini",
      cost: null,
    });
  }
  if (q.geminiWeekly) {
    windows.push({
      kind: "weekly",
      id: "gemini-weekly",
      label: "Gemini · Weekly",
      usedPercent: q.geminiWeekly.usedPercent,
      resetsAt: q.geminiWeekly.resetsAt,
      model: "gemini",
      cost: null,
    });
  }
  if (q.claude5h) {
    windows.push({
      kind: "five-hour",
      id: "claude-5h",
      label: "Claude & GPT · 5h",
      usedPercent: q.claude5h.usedPercent,
      resetsAt: q.claude5h.resetsAt,
      model: "claude",
      cost: null,
    });
  }
  if (q.claudeWeekly) {
    windows.push({
      kind: "weekly",
      id: "claude-weekly",
      label: "Claude & GPT · Weekly",
      usedPercent: q.claudeWeekly.usedPercent,
      resetsAt: q.claudeWeekly.resetsAt,
      model: "claude",
      cost: null,
    });
  }

  return {
    accountKey: null,
    observedAt: q.observedAt,
    usage: {
      status: "ok",
      ...meta,
      windows,
    },
  };
}

export function registerAntigravityPoolUsageSource(
  bb: BbPluginApi,
  pool: AntigravityAccountPool,
): void {
  bb.rpc.register(
    antigravityUsageSourceContract,
    {
      async [LIST_RESOURCES_METHOD]() {
        const accounts = pool.listAccounts();
        if (accounts.length === 0) {
          return { resources: [] };
        }
        return {
          label: "Antigravity Pool",
          resources: accounts.map((acc) => ({
            id: acc.id,
            accountKey: null,
            providerId: ANTIGRAVITY_PROVIDER_ID,
            label: acc.email ? `${acc.label} (${acc.email})` : acc.label,
            scope: { kind: "shared" as const },
          })),
        };
      },
      async [GET_RESOURCE_METHOD]({ resourceId, refresh }) {
        let acc = pool.listAccounts().find((a) => a.id === resourceId);
        if (!acc) {
          throw new Error("Usage resource no longer exists.");
        }
        if (refresh || acc.quota === null) {
          try {
            acc = (await pool.refreshAccountQuota(resourceId)) ?? acc;
          } catch {
            acc = pool.listAccounts().find((a) => a.id === resourceId) ?? acc;
          }
        }
        return formatPooledAccountResourceUsage(acc);
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Квоты пуллированных подписочных аккаунтов Google Antigravity на BB-сервере.",
    },
  );
}
