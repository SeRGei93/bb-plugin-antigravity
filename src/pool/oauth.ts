import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

export const AGY_OAUTH_REDIRECT_URI = "https://antigravity.google/oauth-callback";
export const AGY_OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/auth";
export const AGY_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const AGY_OAUTH_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
export const AGY_DEFAULT_UPSTREAM_URL = "https://daily-cloudcode-pa.googleapis.com";

export const AGY_DEFAULT_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/aicode",
  "openid",
].join(" ");

export interface OAuthClientParams {
  clientId: string;
  clientSecret: string;
  redirectUri?: string;
  scopes?: string;
}

const LOGIN_SESSION_TTL_MS = 10 * 60_000;

export interface PendingLoginSession {
  sessionId: string;
  oauthClient: OAuthClientParams;
  codeVerifier: string;
  state: string;
  label: string | null;
  priority: number;
  reloginAccountId: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface QuotaBucketObservation {
  usedPercent: number;
  resetsAt: string | null;
}

export interface AccountQuotaSnapshot {
  gemini5h: QuotaBucketObservation | null;
  geminiWeekly: QuotaBucketObservation | null;
  claude5h: QuotaBucketObservation | null;
  claudeWeekly: QuotaBucketObservation | null;
  observedAt: number;
}

export interface DiscoveredAccountProfile {
  email: string | null;
  project: string;
  tierId: string | null;
  tierLabel: string | null;
  quota: AccountQuotaSnapshot | null;
}

export class OAuthTokenRejectedError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "OAuthTokenRejectedError";
  }
}

const tokenResponseSchema = z
  .object({
    access_token: z.string().min(1),
    expires_in: z.number().positive(),
    refresh_token: z.string().min(1).optional(),
  })
  .passthrough();

const userInfoSchema = z
  .object({
    email: z.string().min(1).optional(),
  })
  .passthrough();

const loadCodeAssistSchema = z
  .object({
    cloudaicompanionProject: z.string().min(1).optional(),
    paidTier: z
      .object({
        id: z.string().optional(),
        name: z.string().optional(),
      })
      .passthrough()
      .optional(),
    currentTier: z
      .object({
        id: z.string().optional(),
        name: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const quotaSummarySchema = z
  .object({
    groups: z.array(
      z
        .object({
          displayName: z.string(),
          buckets: z.array(
            z
              .object({
                bucketId: z.string().optional(),
                displayName: z.string().optional(),
                window: z.string().optional(),
                remainingFraction: z.number().optional(),
                resetTime: z.string().optional(),
              })
              .passthrough(),
          ),
        })
        .passthrough(),
    ),
  })
  .passthrough();

function base64Url(bytes: Buffer): string {
  return bytes
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export async function matchMatchingClientSecret(args: {
  clientId: string;
  redirectUri?: string;
  secretCandidates: readonly string[];
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  if (args.secretCandidates.length === 0) return null;
  if (args.secretCandidates.length === 1) return args.secretCandidates[0]!;
  const doFetch = args.fetchImpl ?? fetch;
  for (const candidate of args.secretCandidates) {
    try {
      const res = await doFetch(AGY_OAUTH_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: args.clientId,
          client_secret: candidate,
          code: "probe_invalid_code",
          grant_type: "authorization_code",
          redirect_uri: args.redirectUri ?? AGY_OAUTH_REDIRECT_URI,
        }),
        signal: AbortSignal.timeout(8_000),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (body.error === "invalid_grant") {
        return candidate;
      }
    } catch {
      // попробуем следующего кандидата
    }
  }
  return args.secretCandidates[0] ?? null;
}

export class AntigravityOAuthSessions {
  private readonly sessions = new Map<string, PendingLoginSession>();

  start(options: {
    oauthClient: OAuthClientParams;
    label?: string | null;
    priority?: number;
    reloginAccountId?: string | null;
  }): { sessionId: string; authUrl: string; expiresAt: number } {
    this.prune();
    const sessionId = `agysess_${base64Url(randomBytes(12))}`;
    const codeVerifier = base64Url(randomBytes(32));
    const codeChallenge = base64Url(createHash("sha256").update(codeVerifier).digest());
    const state = base64Url(randomBytes(16));
    const now = Date.now();
    const expiresAt = now + LOGIN_SESSION_TTL_MS;

    this.sessions.set(sessionId, {
      sessionId,
      oauthClient: options.oauthClient,
      codeVerifier,
      state,
      label: options.label?.trim() || null,
      priority: options.priority ?? 100,
      reloginAccountId: options.reloginAccountId ?? null,
      createdAt: now,
      expiresAt,
    });

    const params = new URLSearchParams({
      access_type: "offline",
      client_id: options.oauthClient.clientId,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      prompt: "consent",
      redirect_uri: options.oauthClient.redirectUri ?? AGY_OAUTH_REDIRECT_URI,
      response_type: "code",
      scope: options.oauthClient.scopes ?? AGY_DEFAULT_OAUTH_SCOPES,
      state,
    });

    return {
      sessionId,
      authUrl: `${AGY_OAUTH_AUTH_URL}?${params.toString()}`,
      expiresAt,
    };
  }

  consume(sessionId: string): PendingLoginSession | null {
    this.prune();
    const found = this.sessions.get(sessionId) ?? null;
    if (found) this.sessions.delete(sessionId);
    return found;
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, sess] of this.sessions) {
      if (sess.expiresAt <= now) this.sessions.delete(id);
    }
  }
}

export function parseAuthCodeInput(rawInput: string, expectedState?: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Код авторизации пуст.");
  }
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new Error("Некорректный URL callback.");
    }
    const err = url.searchParams.get("error");
    if (err) {
      throw new Error(`Google OAuth вернул ошибку: ${err}`);
    }
    const state = url.searchParams.get("state");
    if (expectedState && state && state !== expectedState) {
      throw new Error("Параметр state в ссылке не совпадает с сессией входа.");
    }
    const code = url.searchParams.get("code")?.trim();
    if (!code) {
      throw new Error("В вставленной ссылке отсутствует параметр ?code=...");
    }
    return code;
  }
  return trimmed;
}

export async function exchangeAuthorizationCode(args: {
  oauthClient: OAuthClientParams;
  code: string;
  codeVerifier: string;
  fetchImpl?: typeof fetch;
}): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
  const doFetch = args.fetchImpl ?? fetch;
  const response = await doFetch(AGY_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: args.oauthClient.clientId,
      client_secret: args.oauthClient.clientSecret,
      code: args.code,
      code_verifier: args.codeVerifier,
      grant_type: "authorization_code",
      redirect_uri: args.oauthClient.redirectUri ?? AGY_OAUTH_REDIRECT_URI,
    }),
    signal: AbortSignal.timeout(15_000),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new OAuthTokenRejectedError(
      `Обмен кода Google OAuth завершился со статусом ${response.status}`,
      response.status,
    );
  }

  const parsed = tokenResponseSchema.parse(JSON.parse(text));
  if (!parsed.refresh_token) {
    throw new Error("Google OAuth не вернул refresh_token (повторите вход с prompt=consent).");
  }

  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token,
    expiresAt: Date.now() + Math.round(parsed.expires_in * 1000),
  };
}

export async function refreshGoogleAccessToken(args: {
  oauthClient: OAuthClientParams;
  refreshToken: string;
  fetchImpl?: typeof fetch;
}): Promise<{ accessToken: string; expiresAt: number }> {
  const doFetch = args.fetchImpl ?? fetch;
  const response = await doFetch(AGY_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: args.oauthClient.clientId,
      client_secret: args.oauthClient.clientSecret,
      refresh_token: args.refreshToken,
      grant_type: "refresh_token",
    }),
    signal: AbortSignal.timeout(15_000),
  });

  const text = await response.text();
  if (response.status === 400 || response.status === 401) {
    throw new OAuthTokenRejectedError(
      `Refresh-токен отклонён Google OAuth (HTTP ${response.status})`,
      response.status,
    );
  }
  if (!response.ok) {
    throw new Error(`Временная ошибка обновления Google OAuth токена (HTTP ${response.status})`);
  }

  const parsed = tokenResponseSchema.parse(JSON.parse(text));
  return {
    accessToken: parsed.access_token,
    expiresAt: Date.now() + Math.round(parsed.expires_in * 1000),
  };
}

function normalizeReset(resetTime: string | undefined): string | null {
  if (!resetTime || /^1970-01-01T00:00:00(?:\.0+)?Z$/.test(resetTime.trim())) {
    return null;
  }
  const ts = Date.parse(resetTime);
  return Number.isNaN(ts) || ts <= 0 ? null : resetTime.trim();
}

export function parseRetrieveQuotaSummary(raw: unknown): AccountQuotaSnapshot | null {
  const parsed = quotaSummarySchema.safeParse(raw);
  if (!parsed.success) return null;

  const snap: AccountQuotaSnapshot = {
    gemini5h: null,
    geminiWeekly: null,
    claude5h: null,
    claudeWeekly: null,
    observedAt: Date.now(),
  };

  for (const group of parsed.data.groups) {
    const groupLower = group.displayName.toLowerCase();
    const isGemini = groupLower.includes("gemini");
    const isClaude = groupLower.includes("claude") || groupLower.includes("gpt");
    if (!isGemini && !isClaude) continue;

    for (const b of group.buckets) {
      const rem = typeof b.remainingFraction === "number" ? Math.min(1, Math.max(0, b.remainingFraction)) : 1;
      const usedPercent = Math.min(100, Math.max(0, Math.round((1 - rem) * 100)));
      const obs: QuotaBucketObservation = {
        usedPercent,
        resetsAt: normalizeReset(b.resetTime),
      };
      const win = (b.window ?? b.bucketId ?? b.displayName ?? "").toLowerCase();
      const is5h = win.includes("5h") || win.includes("five hour");
      const isWeekly = win.includes("weekly");

      if (isGemini && is5h) snap.gemini5h = obs;
      else if (isGemini && isWeekly) snap.geminiWeekly = obs;
      else if (isClaude && is5h) snap.claude5h = obs;
      else if (isClaude && isWeekly) snap.claudeWeekly = obs;
    }
  }

  return snap;
}

export async function fetchAccountProfileAndQuota(args: {
  accessToken: string;
  upstreamBaseUrl?: string;
  knownProject?: string | null;
  includeEmail?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<DiscoveredAccountProfile> {
  const doFetch = args.fetchImpl ?? fetch;
  const upstream = (args.upstreamBaseUrl ?? AGY_DEFAULT_UPSTREAM_URL).replace(/\/+$/, "");
  const authHeaders = {
    authorization: `Bearer ${args.accessToken}`,
    "content-type": "application/json",
    "user-agent":
      "antigravity/cli/1.5.20 (aidev_client; os_type=darwin; arch=arm64; auth_method=consumer)",
  };

  const [userInfoRes, loadRes] = await Promise.all([
    args.includeEmail === false
      ? Promise.resolve(null)
      : doFetch(AGY_OAUTH_USERINFO_URL, {
          headers: { authorization: `Bearer ${args.accessToken}` },
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null),
    doFetch(`${upstream}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      signal: AbortSignal.timeout(12_000),
    }),
  ]);

  if (loadRes.status === 401) {
    throw new OAuthTokenRejectedError("Access-токен не принят Cloud Code PA (HTTP 401)", 401);
  }
  if (!loadRes.ok) {
    throw new Error(`loadCodeAssist вернул HTTP ${loadRes.status}`);
  }

  let email: string | null = null;
  if (userInfoRes?.ok) {
    try {
      const u = userInfoSchema.safeParse(await userInfoRes.json());
      if (u.success && u.data.email) email = u.data.email;
    } catch {
      // не фатально
    }
  }

  const loadJson = loadCodeAssistSchema.parse(await loadRes.json());
  const project = loadJson.cloudaicompanionProject ?? args.knownProject ?? "aicode-consumers";
  const tierId = loadJson.paidTier?.id ?? loadJson.currentTier?.id ?? null;
  const tierLabel = loadJson.paidTier?.name ?? loadJson.currentTier?.name ?? null;

  let quota: AccountQuotaSnapshot | null = null;
  try {
    const quotaRes = await doFetch(`${upstream}/v1internal:retrieveUserQuotaSummary`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ project }),
      signal: AbortSignal.timeout(12_000),
    });
    if (quotaRes.ok) {
      quota = parseRetrieveQuotaSummary(await quotaRes.json());
    }
  } catch {
    // квоту обновим при следующем цикле
  }

  return { email, project, tierId, tierLabel, quota };
}
