import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ProviderUsageResult, ProviderUsageWindow } from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import type { PooledAccountRecord } from "./store.js";

const hostTokenEntrySchema = z.object({
  token: z.string().min(16),
  previousToken: z.string().optional(),
  previousValidUntil: z.number().optional(),
  mintedAt: z.number(),
});

const hostTokensMapSchema = z.record(z.string(), hostTokenEntrySchema);
const PREVIOUS_HOST_TOKEN_GRACE_MS = 10 * 60_000;

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export class HostTokenStore {
  constructor(
    private readonly readRaw: () => Promise<string | undefined>,
    private readonly writeRaw: (json: string) => Promise<void>,
  ) {}

  private async loadMap(): Promise<z.infer<typeof hostTokensMapSchema>> {
    const raw = await this.readRaw();
    if (!raw || !raw.trim()) return {};
    try {
      const parsed = hostTokensMapSchema.safeParse(JSON.parse(raw));
      return parsed.success ? { ...parsed.data } : {};
    } catch {
      return {};
    }
  }

  async ensure(hostId: string): Promise<string> {
    const map = await this.loadMap();
    const existing = map[hostId];
    if (existing) return existing.token;
    const token = `agyhub_${randomBytes(24).toString("base64url")}`;
    map[hostId] = { token, mintedAt: Date.now() };
    await this.writeRaw(JSON.stringify(map));
    return token;
  }

  async rotate(hostId: string): Promise<string> {
    const map = await this.loadMap();
    const prev = map[hostId];
    const token = `agyhub_${randomBytes(24).toString("base64url")}`;
    map[hostId] = {
      token,
      ...(prev
        ? {
            previousToken: prev.token,
            previousValidUntil: Date.now() + PREVIOUS_HOST_TOKEN_GRACE_MS,
          }
        : {}),
      mintedAt: Date.now(),
    };
    await this.writeRaw(JSON.stringify(map));
    return token;
  }

  async verify(token: string | null | undefined): Promise<string | null> {
    if (!token) return null;
    const map = await this.loadMap();
    const now = Date.now();
    for (const [hostId, entry] of Object.entries(map)) {
      if (safeEqual(entry.token, token)) return hostId;
      if (
        entry.previousToken &&
        entry.previousValidUntil &&
        entry.previousValidUntil > now &&
        safeEqual(entry.previousToken, token)
      ) {
        return hostId;
      }
    }
    return null;
  }
}

export function formatPoolAggregatedUsage(
  enabledAccounts: PooledAccountRecord[],
  activeAccount: PooledAccountRecord | undefined,
): ProviderUsageResult {
  if (enabledAccounts.length === 0) {
    return { supported: true, usage: { status: "unauthenticated" } };
  }

  const active =
    activeAccount ??
    enabledAccounts.find((a) => a.status !== "error") ??
    enabledAccounts[0]!;

  if (enabledAccounts.every((a) => a.status === "error")) {
    return {
      supported: true,
      usage: {
        status: "error",
        accountEmail: active.email,
        planLabel: `Pool (0/${enabledAccounts.length} ready)`,
        message: active.errorMessage ?? "Все аккаунты пула в состоянии ошибки.",
      },
    };
  }

  const readyCount = enabledAccounts.filter((a) => a.status !== "error").length;
  const windows: ProviderUsageWindow[] = [];

  if (enabledAccounts.length === 1 && active.quota) {
    const q = active.quota;
    if (q.gemini5h) windows.push({ label: "Gemini · 5h", ...q.gemini5h });
    if (q.geminiWeekly) windows.push({ label: "Gemini · Weekly", ...q.geminiWeekly });
    if (q.claude5h) windows.push({ label: "Claude & GPT · 5h", ...q.claude5h });
    if (q.claudeWeekly) windows.push({ label: "Claude & GPT · Weekly", ...q.claudeWeekly });
  } else {
    for (const acc of enabledAccounts) {
      if (!acc.quota) continue;
      const tag = acc.label || acc.email || acc.id.slice(0, 6);
      if (acc.quota.gemini5h) {
        windows.push({ label: `${tag} · Gemini 5h`, ...acc.quota.gemini5h });
      }
      if (acc.quota.geminiWeekly) {
        windows.push({ label: `${tag} · Gemini Weekly`, ...acc.quota.geminiWeekly });
      }
      if (acc.quota.claudeWeekly && acc.quota.claudeWeekly.usedPercent > 0) {
        windows.push({ label: `${tag} · Claude Weekly`, ...acc.quota.claudeWeekly });
      }
    }
  }

  return {
    supported: true,
    usage: {
      status: "ok",
      accountEmail: active.email,
      planLabel:
        enabledAccounts.length > 1
          ? `Pool (${readyCount}/${enabledAccounts.length} ready · active: ${active.label})`
          : (active.tierLabel ?? active.label),
      windows,
    },
  };
}
