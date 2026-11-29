import { randomUUID } from "node:crypto";
import type { ProviderUsageResult } from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  OAuthTokenRejectedError,
  fetchAccountProfileAndQuota,
  refreshGoogleAccessToken,
  type AccountQuotaSnapshot,
  type OAuthClientParams,
} from "./oauth.js";
import { HostTokenStore, formatPoolAggregatedUsage } from "./tokens.js";

export type ModelQuotaFamily = "gemini" | "claude";

export interface PooledAccountRecord {
  id: string;
  label: string;
  email: string | null;
  project: string;
  tierId: string | null;
  tierLabel: string | null;
  priority: number;
  enabled: boolean;
  status: "ready" | "exhausted" | "error" | "disabled";
  errorMessage: string | null;
  heldUntilGemini: number | null;
  heldUntilClaude: number | null;
  quota: AccountQuotaSnapshot | null;
  createdAt: number;
  lastUsedAt: number | null;
}

const storedCredentialSchema = z.object({
  refreshToken: z.string().min(1),
  accessToken: z.string().min(1),
  expiresAt: z.number(),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
});

type StoredCredential = z.infer<typeof storedCredentialSchema>;
const credentialsMapSchema = z.record(z.string(), storedCredentialSchema);

export interface SqliteDbLike {
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

export const POOL_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS antigravity_accounts (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    email TEXT,
    project TEXT NOT NULL DEFAULT 'aicode-consumers',
    tier_id TEXT,
    tier_label TEXT,
    priority INTEGER NOT NULL DEFAULT 100,
    enabled INTEGER NOT NULL DEFAULT 1,
    error_message TEXT,
    held_until_gemini INTEGER,
    held_until_claude INTEGER,
    quota_json TEXT,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  )`,
];

const SESSION_PIN_IDLE_MS = 30 * 60_000;
const ACCESS_TOKEN_LEEWAY_MS = 2 * 60_000;

export function classifyModelFamily(model: string | null | undefined): ModelQuotaFamily {
  const lower = (model ?? "").toLowerCase();
  if (lower.includes("claude") || lower.includes("gpt")) return "claude";
  return "gemini";
}

function familyMaxUsedPercent(quota: AccountQuotaSnapshot | null, family: ModelQuotaFamily): number {
  if (!quota) return 0;
  if (family === "claude") {
    return Math.max(quota.claude5h?.usedPercent ?? 0, quota.claudeWeekly?.usedPercent ?? 0);
  }
  return Math.max(quota.gemini5h?.usedPercent ?? 0, quota.geminiWeekly?.usedPercent ?? 0);
}

export interface SecretStateStorage {
  readCredentials(): Promise<string | undefined>;
  writeCredentials(json: string): Promise<void>;
  readHostTokens(): Promise<string | undefined>;
  writeHostTokens(json: string): Promise<void>;
}

export class AntigravityAccountPool {
  private readonly sessionPins = new Map<string, { accountId: string; touchedAt: number }>();
  private readonly refreshInFlight = new Map<string, Promise<string>>();
  private readonly hostTokens: HostTokenStore;

  constructor(
    private readonly db: SqliteDbLike,
    private readonly secrets: SecretStateStorage,
    private readonly getUpstreamUrl: () => string,
    private readonly fetchImpl?: typeof fetch,
  ) {
    this.hostTokens = new HostTokenStore(
      () => secrets.readHostTokens(),
      (json) => secrets.writeHostTokens(json),
    );
  }

  private async loadCredentialsMap(): Promise<Record<string, StoredCredential>> {
    const raw = await this.secrets.readCredentials();
    if (!raw || !raw.trim()) return {};
    try {
      const parsed = credentialsMapSchema.safeParse(JSON.parse(raw));
      return parsed.success ? { ...parsed.data } : {};
    } catch {
      return {};
    }
  }

  private async saveCredentialsMap(map: Record<string, StoredCredential>): Promise<void> {
    await this.secrets.writeCredentials(JSON.stringify(map));
  }

  ensureHostToken(hostId: string): Promise<string> {
    return this.hostTokens.ensure(hostId);
  }

  rotateHostToken(hostId: string): Promise<string> {
    return this.hostTokens.rotate(hostId);
  }

  verifyHostToken(token: string | null | undefined): Promise<string | null> {
    return this.hostTokens.verify(token);
  }

  listAccounts(): PooledAccountRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, label, email, project, tier_id, tier_label, priority, enabled,
                error_message, held_until_gemini, held_until_claude, quota_json,
                created_at, last_used_at
         FROM antigravity_accounts
         ORDER BY priority ASC, created_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;

    const now = Date.now();
    return rows.map((row) => {
      let quota: AccountQuotaSnapshot | null = null;
      if (typeof row["quota_json"] === "string" && row["quota_json"]) {
        try {
          quota = JSON.parse(row["quota_json"]) as AccountQuotaSnapshot;
        } catch {
          quota = null;
        }
      }
      const enabled = Number(row["enabled"]) === 1;
      const errorMessage = typeof row["error_message"] === "string" ? row["error_message"] : null;
      const heldGemini =
        typeof row["held_until_gemini"] === "number" && row["held_until_gemini"] > now
          ? row["held_until_gemini"]
          : null;
      const heldClaude =
        typeof row["held_until_claude"] === "number" && row["held_until_claude"] > now
          ? row["held_until_claude"]
          : null;

      const geminiExhausted = familyMaxUsedPercent(quota, "gemini") >= 100 || heldGemini !== null;
      const claudeExhausted = familyMaxUsedPercent(quota, "claude") >= 100 || heldClaude !== null;

      const status: PooledAccountRecord["status"] = !enabled
        ? "disabled"
        : errorMessage
          ? "error"
          : geminiExhausted && claudeExhausted
            ? "exhausted"
            : "ready";

      return {
        id: String(row["id"]),
        label: String(row["label"]),
        email: typeof row["email"] === "string" ? row["email"] : null,
        project: String(row["project"] ?? "aicode-consumers"),
        tierId: typeof row["tier_id"] === "string" ? row["tier_id"] : null,
        tierLabel: typeof row["tier_label"] === "string" ? row["tier_label"] : null,
        priority: Number(row["priority"]),
        enabled,
        status,
        errorMessage,
        heldUntilGemini: heldGemini,
        heldUntilClaude: heldClaude,
        quota,
        createdAt: Number(row["created_at"]),
        lastUsedAt: typeof row["last_used_at"] === "number" ? row["last_used_at"] : null,
      };
    });
  }

  hasEnabledAccounts(): boolean {
    return this.listAccounts().some((a) => a.enabled && a.status !== "error");
  }

  async addOrUpdateOAuthAccount(args: {
    reloginAccountId?: string | null;
    label?: string | null;
    priority?: number;
    email: string | null;
    project: string;
    tierId: string | null;
    tierLabel: string | null;
    quota: AccountQuotaSnapshot | null;
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    oauthClient: OAuthClientParams;
  }): Promise<PooledAccountRecord> {
    const existingList = this.listAccounts();
    const byId = args.reloginAccountId
      ? existingList.find((a) => a.id === args.reloginAccountId)
      : undefined;
    const byEmail = !byId && args.email
      ? existingList.find((a) => a.email?.toLowerCase() === args.email?.toLowerCase())
      : undefined;
    const target = byId ?? byEmail;

    if (byId && byId.email && args.email && byId.email.toLowerCase() !== args.email.toLowerCase()) {
      throw new Error(`Ожидался вход в аккаунт ${byId.email}, но получен ${args.email}.`);
    }

    const id = target?.id ?? randomUUID();
    const now = Date.now();
    const label =
      args.label?.trim() || target?.label || args.email || `Account ${existingList.length + 1}`;
    const priority = args.priority ?? target?.priority ?? (existingList.length + 1) * 10;

    if (target) {
      this.db
        .prepare(
          `UPDATE antigravity_accounts
           SET label = ?, email = ?, project = ?, tier_id = ?, tier_label = ?,
               priority = ?, error_message = NULL, held_until_gemini = NULL, held_until_claude = NULL,
               quota_json = COALESCE(?, quota_json)
           WHERE id = ?`,
        )
        .run(
          label,
          args.email ?? target.email,
          args.project,
          args.tierId,
          args.tierLabel,
          priority,
          args.quota ? JSON.stringify(args.quota) : null,
          id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO antigravity_accounts
           (id, label, email, project, tier_id, tier_label, priority, enabled, quota_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          label,
          args.email,
          args.project,
          args.tierId,
          args.tierLabel,
          priority,
          args.quota ? JSON.stringify(args.quota) : null,
          now,
        );
    }

    const creds = await this.loadCredentialsMap();
    creds[id] = {
      accessToken: args.accessToken,
      refreshToken: args.refreshToken,
      expiresAt: args.expiresAt,
      clientId: args.oauthClient.clientId,
      clientSecret: args.oauthClient.clientSecret,
    };
    await this.saveCredentialsMap(creds);

    return this.listAccounts().find((a) => a.id === id)!;
  }

  async removeAccount(id: string): Promise<boolean> {
    const existing = this.listAccounts().find((a) => a.id === id);
    if (!existing) return false;
    this.db.prepare(`DELETE FROM antigravity_accounts WHERE id = ?`).run(id);
    const creds = await this.loadCredentialsMap();
    if (creds[id]) {
      delete creds[id];
      await this.saveCredentialsMap(creds);
    }
    for (const [sess, pin] of this.sessionPins) {
      if (pin.accountId === id) this.sessionPins.delete(sess);
    }
    return true;
  }

  setEnabled(id: string, enabled: boolean): PooledAccountRecord | null {
    const existing = this.listAccounts().find((a) => a.id === id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE antigravity_accounts
         SET enabled = ?, error_message = CASE WHEN ? = 1 THEN NULL ELSE error_message END
         WHERE id = ?`,
      )
      .run(enabled ? 1 : 0, enabled ? 1 : 0, id);
    return this.listAccounts().find((a) => a.id === id) ?? null;
  }

  setPriority(id: string, priority: number): PooledAccountRecord | null {
    const existing = this.listAccounts().find((a) => a.id === id);
    if (!existing) return null;
    this.db.prepare(`UPDATE antigravity_accounts SET priority = ? WHERE id = ?`).run(priority, id);
    return this.listAccounts().find((a) => a.id === id) ?? null;
  }

  updateQuota(id: string, quota: AccountQuotaSnapshot): void {
    this.db
      .prepare(`UPDATE antigravity_accounts SET quota_json = ? WHERE id = ?`)
      .run(JSON.stringify(quota), id);
  }

  markRateLimited(id: string, family: ModelQuotaFamily, holdMs = 60_000): void {
    const until = Date.now() + holdMs;
    const col = family === "claude" ? "held_until_claude" : "held_until_gemini";
    this.db.prepare(`UPDATE antigravity_accounts SET ${col} = ? WHERE id = ?`).run(until, id);
  }

  markAccountError(id: string, message: string): void {
    this.db
      .prepare(`UPDATE antigravity_accounts SET error_message = ? WHERE id = ?`)
      .run(message.slice(0, 240), id);
  }

  touchAccountUsed(id: string, sessionKey?: string | null): void {
    const now = Date.now();
    this.db.prepare(`UPDATE antigravity_accounts SET last_used_at = ? WHERE id = ?`).run(now, id);
    if (sessionKey) {
      this.pruneSessionPins(now);
      this.sessionPins.set(sessionKey, { accountId: id, touchedAt: now });
    }
  }

  private pruneSessionPins(now = Date.now()): void {
    for (const [k, v] of this.sessionPins) {
      if (now - v.touchedAt > SESSION_PIN_IDLE_MS) this.sessionPins.delete(k);
    }
  }

  private isAccountUsableForFamily(acc: PooledAccountRecord, family: ModelQuotaFamily): boolean {
    if (!acc.enabled || acc.errorMessage !== null) return false;
    const held = family === "claude" ? acc.heldUntilClaude : acc.heldUntilGemini;
    if (held !== null && held > Date.now()) return false;
    return familyMaxUsedPercent(acc.quota, family) < 100;
  }

  selectAccount(args: {
    family: ModelQuotaFamily;
    sessionKey?: string | null;
    switchThresholdPercent?: number;
    excludedIds?: ReadonlySet<string>;
  }): PooledAccountRecord | null {
    const threshold = args.switchThresholdPercent ?? 90;
    const excluded = args.excludedIds ?? new Set<string>();
    const accounts = this.listAccounts().filter(
      (a) => !excluded.has(a.id) && this.isAccountUsableForFamily(a, args.family),
    );
    if (accounts.length === 0) return null;

    this.pruneSessionPins();
    if (args.sessionKey) {
      const pinnedId = this.sessionPins.get(args.sessionKey)?.accountId;
      const pinned = pinnedId ? accounts.find((a) => a.id === pinnedId) : undefined;
      if (pinned) return pinned;
    }

    const underThreshold = accounts.filter(
      (a) => familyMaxUsedPercent(a.quota, args.family) < threshold,
    );
    const pool = underThreshold.length > 0 ? underThreshold : accounts;
    return pool[0] ?? null;
  }

  async getValidAccessToken(accountId: string, forceRefresh = false): Promise<string> {
    const creds = await this.loadCredentialsMap();
    const entry = creds[accountId];
    if (!entry) {
      this.markAccountError(accountId, "Отсутствуют OAuth-токены аккаунта.");
      throw new Error(`Missing credentials for account ${accountId}`);
    }

    if (!forceRefresh && entry.expiresAt - Date.now() > ACCESS_TOKEN_LEEWAY_MS) {
      return entry.accessToken;
    }

    const inflight = this.refreshInFlight.get(accountId);
    if (inflight) return inflight;

    const task = (async () => {
      try {
        const refreshed = await refreshGoogleAccessToken({
          oauthClient: {
            clientId: entry.clientId,
            clientSecret: entry.clientSecret,
          },
          refreshToken: entry.refreshToken,
          fetchImpl: this.fetchImpl,
        });
        const latestCreds = await this.loadCredentialsMap();
        latestCreds[accountId] = {
          refreshToken: entry.refreshToken,
          accessToken: refreshed.accessToken,
          expiresAt: refreshed.expiresAt,
          clientId: entry.clientId,
          clientSecret: entry.clientSecret,
        };
        await this.saveCredentialsMap(latestCreds);
        this.db
          .prepare(`UPDATE antigravity_accounts SET error_message = NULL WHERE id = ?`)
          .run(accountId);
        return refreshed.accessToken;
      } catch (err) {
        if (err instanceof OAuthTokenRejectedError) {
          this.markAccountError(accountId, err.message);
        }
        throw err;
      } finally {
        this.refreshInFlight.delete(accountId);
      }
    })();

    this.refreshInFlight.set(accountId, task);
    return task;
  }

  async refreshAccountQuota(
    accountId: string,
    forceTokenRefresh = false,
  ): Promise<PooledAccountRecord | null> {
    const existing = this.listAccounts().find((a) => a.id === accountId);
    if (!existing) return null;

    const accessToken = await this.getValidAccessToken(accountId, forceTokenRefresh);
    const profile = await fetchAccountProfileAndQuota({
      accessToken,
      upstreamBaseUrl: this.getUpstreamUrl(),
      knownProject: existing.project,
      includeEmail: !existing.email,
      fetchImpl: this.fetchImpl,
    });

    this.db
      .prepare(
        `UPDATE antigravity_accounts
         SET email = COALESCE(?, email),
             project = ?,
             tier_id = COALESCE(?, tier_id),
             tier_label = COALESCE(?, tier_label),
             error_message = NULL,
             quota_json = COALESCE(?, quota_json)
         WHERE id = ?`,
      )
      .run(
        profile.email,
        profile.project,
        profile.tierId,
        profile.tierLabel,
        profile.quota ? JSON.stringify(profile.quota) : null,
        accountId,
      );

    return this.listAccounts().find((a) => a.id === accountId) ?? null;
  }

  async refreshAllEnabledQuotas(): Promise<void> {
    const enabled = this.listAccounts().filter((a) => a.enabled);
    await Promise.allSettled(enabled.map((a) => this.refreshAccountQuota(a.id)));
  }

  buildAggregatedUsageResult(switchThresholdPercent = 90): ProviderUsageResult {
    const enabledAccounts = this.listAccounts().filter((a) => a.enabled);
    const active = this.selectAccount({ family: "gemini", switchThresholdPercent }) ?? undefined;
    return formatPoolAggregatedUsage(enabledAccounts, active);
  }
}
