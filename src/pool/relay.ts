import { parseRetrieveQuotaSummary } from "./oauth.js";
import { AntigravityAccountPool, classifyModelFamily } from "./store.js";

export const HUB_TOKEN_HEADER = "x-agy-hub-token";
export const TARGET_PATH_HEADER = "x-agy-target-path";
export const SESSION_KEY_HEADER = "x-agy-session-key";
export const UPSTREAM_ACCOUNT_HEADER = "x-agy-pool-account";

// Разрешаем только легитимные API-пути Cloud Code PA / AI Platform без обхода путей.
const ALLOWED_TARGET_PATH_RE = /^\/v1(?:internal:|beta1\/)[A-Za-z0-9_.:/?=&%-]*$/;

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  HUB_TOKEN_HEADER,
  TARGET_PATH_HEADER,
  SESSION_KEY_HEADER,
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "content-encoding",
  "content-length",
  "transfer-encoding",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidTargetPath(path: string | null | undefined): path is string {
  if (!path) return false;
  if (path.includes("..") || path.includes("//") || path.includes("@") || path.includes("\\")) {
    return false;
  }
  return ALLOWED_TARGET_PATH_RE.test(path);
}

function parseRetryAfterMs(headerValue: string | null): number {
  if (!headerValue) return 60_000;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(3600_000, Math.max(5_000, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(headerValue);
  if (!Number.isNaN(dateMs) && dateMs > Date.now()) {
    return Math.min(3600_000, Math.max(5_000, dateMs - Date.now()));
  }
  return 60_000;
}

function copyUpstreamResponseHeaders(
  upstream: Response,
  accountLabel?: string,
): Headers {
  const headers = new Headers();
  upstream.headers.forEach((value, key) => {
    if (!HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  });
  if (accountLabel) {
    headers.set(UPSTREAM_ACCOUNT_HEADER, accountLabel);
  }
  return headers;
}

function buildForwardHeaders(
  incoming: Headers,
  overrideBearerToken?: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  incoming.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower)) return;
    if (overrideBearerToken && lower === "authorization") return;
    out[key] = value;
  });
  if (overrideBearerToken) {
    out["authorization"] = `Bearer ${overrideBearerToken}`;
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface AntigravityRelayHubOptions {
  pool: AntigravityAccountPool;
  getUpstreamUrl: () => string;
  getSwitchThresholdPercent: () => number;
  isPoolRoutingEnabled: () => boolean;
  fetchImpl?: typeof fetch;
  onLog?: (level: "debug" | "info" | "warn", message: string) => void;
}

export class AntigravityRelayHub {
  constructor(private readonly options: AntigravityRelayHubOptions) {}

  private get doFetch(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  async handleUsage(request: Request): Promise<Response> {
    const token = request.headers.get(HUB_TOKEN_HEADER);
    const hostId = await this.options.pool.verifyHostToken(token);
    if (!hostId) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const enabledAccounts = this.options.pool.listAccounts().filter((a) => a.enabled);
    if (!this.options.isPoolRoutingEnabled() || enabledAccounts.length === 0) {
      return Response.json({ mode: "relay" });
    }

    const result = this.options.pool.buildAggregatedUsageResult(
      this.options.getSwitchThresholdPercent(),
    );
    return Response.json({ mode: "pool", result });
  }

  async handleRelay(request: Request): Promise<Response> {
    const token = request.headers.get(HUB_TOKEN_HEADER);
    const hostId = await this.options.pool.verifyHostToken(token);
    if (!hostId) {
      return Response.json({ error: { code: 401, message: "Invalid machine hub token" } }, { status: 401 });
    }

    const targetPath = request.headers.get(TARGET_PATH_HEADER);
    if (!isValidTargetPath(targetPath)) {
      return Response.json(
        { error: { code: 400, message: "Missing or disallowed x-agy-target-path" } },
        { status: 400 },
      );
    }

    const rawBodyBytes = new Uint8Array(await request.arrayBuffer());
    const upstreamBase = this.options.getUpstreamUrl().replace(/\/+$/, "");
    const targetUrl = `${upstreamBase}${targetPath}`;
    const method = request.headers.get("x-agy-target-method")?.toUpperCase() || "POST";
    const sessionKey = request.headers.get(SESSION_KEY_HEADER)?.trim() || null;

    const enabledAccounts = this.options.pool.listAccounts().filter((a) => a.enabled);

    // Если пул аккаунтов пуст или отключён — работаем как прозрачный серверный Relay
    if (!this.options.isPoolRoutingEnabled() || enabledAccounts.length === 0) {
      const upstream = await this.doFetch(targetUrl, {
        method,
        headers: buildForwardHeaders(request.headers),
        body:
          rawBodyBytes.byteLength > 0 && method !== "GET" && method !== "HEAD"
            ? Buffer.from(rawBodyBytes)
            : undefined,
        signal: request.signal,
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: copyUpstreamResponseHeaders(upstream),
      });
    }

    // Режим Account Pooler: разбор модели/проекта, выбор аккаунта и автоматический failover
    let parsedJson: Record<string, unknown> | null = null;
    if (rawBodyBytes.byteLength > 0) {
      try {
        const candidate: unknown = JSON.parse(Buffer.from(rawBodyBytes).toString("utf8"));
        if (isRecord(candidate)) parsedJson = candidate;
      } catch {
        parsedJson = null;
      }
    }

    const requestedModel = typeof parsedJson?.["model"] === "string" ? parsedJson["model"] : null;
    const family = classifyModelFamily(requestedModel);
    const excludedIds = new Set<string>();
    const maxAccountAttempts = Math.max(1, enabledAccounts.length);

    for (let attempt = 0; attempt < maxAccountAttempts; attempt += 1) {
      const account = this.options.pool.selectAccount({
        family,
        sessionKey,
        switchThresholdPercent: this.options.getSwitchThresholdPercent(),
        excludedIds,
      });

      if (!account) break;

      let accessToken: string;
      try {
        accessToken = await this.options.pool.getValidAccessToken(account.id);
      } catch (err) {
        excludedIds.add(account.id);
        this.options.onLog?.(
          "warn",
          `Не удалось обновить токен аккаунта ${account.label}: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }

      const bodyForAccount =
        parsedJson && "project" in parsedJson && parsedJson["project"] !== account.project
          ? new TextEncoder().encode(JSON.stringify({ ...parsedJson, project: account.project }))
          : rawBodyBytes;

      let upstream = await this.sendUpstream({
        targetUrl,
        method,
        incomingHeaders: request.headers,
        accessToken,
        body: bodyForAccount,
        signal: request.signal,
      });

      // На 401 пробуем принудительно обновить OAuth access-токен один раз на этом же аккаунте
      if (upstream.status === 401) {
        try {
          accessToken = await this.options.pool.getValidAccessToken(account.id, true);
          upstream = await this.sendUpstream({
            targetUrl,
            method,
            incomingHeaders: request.headers,
            accessToken,
            body: bodyForAccount,
            signal: request.signal,
          });
        } catch {
          // пометим ошибку ниже
        }
        if (upstream.status === 401) {
          this.options.pool.markAccountError(account.id, "Cloud Code PA отклонил токен (HTTP 401)");
          excludedIds.add(account.id);
          continue;
        }
      }

      // На 429 помечаем семейство моделей этого аккаунта временно исчерпанным и переключаемся на следующий
      if (upstream.status === 429) {
        const holdMs = parseRetryAfterMs(upstream.headers.get("retry-after"));
        this.options.pool.markRateLimited(account.id, family, holdMs);
        void this.options.pool.refreshAccountQuota(account.id).catch(() => {});
        excludedIds.add(account.id);
        this.options.onLog?.(
          "info",
          `Аккаунт ${account.label} получил 429 по семейству ${family}, переключаемся на следующий в пуле.`,
        );
        continue;
      }

      // Короткий повтор на 5xx до начала стрима, затем failover
      if (upstream.status === 500 || upstream.status === 502 || upstream.status === 503 || upstream.status === 504) {
        await sleep(400);
        upstream = await this.sendUpstream({
          targetUrl,
          method,
          incomingHeaders: request.headers,
          accessToken,
          body: bodyForAccount,
          signal: request.signal,
        });
        if (upstream.status >= 500 && attempt + 1 < maxAccountAttempts) {
          excludedIds.add(account.id);
          continue;
        }
      }

      this.options.pool.touchAccountUsed(account.id, sessionKey);

      // Если agy сам запросил retrieveUserQuotaSummary — попутно обновляем снимок квоты этого аккаунта
      if (upstream.ok && targetPath.startsWith("/v1internal:retrieveUserQuotaSummary")) {
        const text = await upstream.text();
        try {
          const snap = parseRetrieveQuotaSummary(JSON.parse(text));
          if (snap) this.options.pool.updateQuota(account.id, snap);
        } catch {
          // не фатально
        }
        return new Response(text, {
          status: upstream.status,
          headers: copyUpstreamResponseHeaders(upstream, account.label),
        });
      }

      return new Response(upstream.body, {
        status: upstream.status,
        headers: copyUpstreamResponseHeaders(upstream, account.label),
      });
    }

    return Response.json(
      {
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message:
            "Все аккаунты в пуле Antigravity исчерпали лимит или недоступны. Проверьте `bb antigravity account list`.",
        },
      },
      { status: 429 },
    );
  }

  private async sendUpstream(args: {
    targetUrl: string;
    method: string;
    incomingHeaders: Headers;
    accessToken: string;
    body: Uint8Array;
    signal: AbortSignal;
  }): Promise<Response> {
    return this.doFetch(args.targetUrl, {
      method: args.method,
      headers: buildForwardHeaders(args.incomingHeaders, args.accessToken),
      body:
        args.body.byteLength > 0 && args.method !== "GET" && args.method !== "HEAD"
          ? Buffer.from(args.body)
          : undefined,
      signal: args.signal,
    });
  }
}
