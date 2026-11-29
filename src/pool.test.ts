import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  AntigravityOAuthSessions,
  parseAuthCodeInput,
} from "./pool/oauth.js";
import {
  AntigravityRelayHub,
  HUB_TOKEN_HEADER,
  SESSION_KEY_HEADER,
  TARGET_PATH_HEADER,
  UPSTREAM_ACCOUNT_HEADER,
} from "./pool/relay.js";
import {
  AntigravityAccountPool,
  POOL_MIGRATIONS,
  type SecretStateStorage,
} from "./pool/store.js";
import {
  antigravityUsageSourceContract,
  formatPooledAccountResourceUsage,
} from "./pool/usage-rpc.js";
import { materializeRuntime } from "./runtime/materialize.js";

function createInMemoryPool(options?: {
  upstreamUrl?: string;
  fetchImpl?: typeof fetch;
}) {
  const db = new DatabaseSync(":memory:");
  for (const sql of POOL_MIGRATIONS) db.exec(sql);
  let credsJson: string | undefined;
  let hostTokensJson: string | undefined;
  const secrets: SecretStateStorage = {
    readCredentials: async () => credsJson,
    writeCredentials: async (v) => {
      credsJson = v;
    },
    readHostTokens: async () => hostTokensJson,
    writeHostTokens: async (v) => {
      hostTokensJson = v;
    },
  };
  const pool = new AntigravityAccountPool(
    db,
    secrets,
    () => options?.upstreamUrl ?? "https://daily-cloudcode-pa.test",
    options?.fetchImpl,
  );
  return { db, pool };
}

const TEST_OAUTH_CLIENT = {
  clientId: "test-agy-client-id",
  clientSecret: "test-agy-client-secret",
};

describe("Antigravity Server Relay & Account Pooler", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("разбирает PKCE callback URL и проверяет совпадение state", () => {
    const sessions = new AntigravityOAuthSessions();
    const started = sessions.start({ oauthClient: TEST_OAUTH_CLIENT, label: "Primary", priority: 10 });
    expect(started.authUrl).toContain("code_challenge_method=S256");
    expect(started.authUrl).toContain("redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback");

    const pending = sessions.consume(started.sessionId)!;
    expect(pending).not.toBeNull();

    const code = parseAuthCodeInput(
      `https://antigravity.google/oauth-callback?code=4%2F0AdQt8qj-test&state=${pending.state}&scope=openid`,
      pending.state,
    );
    expect(code).toBe("4/0AdQt8qj-test");

    expect(() =>
      parseAuthCodeInput(
        "https://antigravity.google/oauth-callback?code=abc&state=wrong-state",
        pending.state,
      ),
    ).toThrow(/state/);
  });

  it("выбирает аккаунт по семейству модели (Gemini vs Claude), подменяет Bearer и project, и делает мгновенный failover при 429", async () => {
    const upstreamCalls: Array<{ auth: string | null; project: unknown; path: string }> = [];
    let failAcc1With429 = false;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      const rawBody = init?.body ? Buffer.from(init.body as Uint8Array).toString("utf8") : "";
      const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      const path = new URL(url).pathname + new URL(url).search;
      upstreamCalls.push({ auth, project: parsed["project"], path });

      if (failAcc1With429 && auth === "Bearer tok-acc1") {
        return new Response(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "30" },
        });
      }

      return new Response(`data: {"ok":true,"project":"${String(parsed["project"])}"}\n\n`, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const { pool } = createInMemoryPool({ fetchImpl: fakeFetch });
    const hubToken = await pool.ensureHostToken("host_macbook");

    // Аккаунт 1: Gemini почти исчерпан (95% >= порога 90%), но Claude свободен (10%)
    const acc1 = await pool.addOrUpdateOAuthAccount({
      label: "Acc-1",
      priority: 10,
      email: "one@example.com",
      project: "proj-one",
      tierId: "ultra",
      tierLabel: "Google AI Ultra",
      quota: {
        gemini5h: { usedPercent: 40, resetsAt: "2026-11-29T12:00:00Z" },
        geminiWeekly: { usedPercent: 95, resetsAt: "2026-12-03T12:00:00Z" },
        claude5h: { usedPercent: 5, resetsAt: "2026-11-29T12:00:00Z" },
        claudeWeekly: { usedPercent: 10, resetsAt: "2026-12-03T12:00:00Z" },
        observedAt: Date.now(),
      },
      accessToken: "tok-acc1",
      refreshToken: "ref-acc1",
      expiresAt: Date.now() + 3600_000,
      oauthClient: TEST_OAUTH_CLIENT,
    });

    // Аккаунт 2: Gemini свободен (15%)
    await pool.addOrUpdateOAuthAccount({
      label: "Acc-2",
      priority: 20,
      email: "two@example.com",
      project: "proj-two",
      tierId: "ultra",
      tierLabel: "Google AI Ultra",
      quota: {
        gemini5h: { usedPercent: 15, resetsAt: "2026-11-29T12:00:00Z" },
        geminiWeekly: { usedPercent: 20, resetsAt: "2026-12-03T12:00:00Z" },
        claude5h: { usedPercent: 0, resetsAt: null },
        claudeWeekly: { usedPercent: 0, resetsAt: null },
        observedAt: Date.now(),
      },
      accessToken: "tok-acc2",
      refreshToken: "ref-acc2",
      expiresAt: Date.now() + 3600_000,
      oauthClient: TEST_OAUTH_CLIENT,
    });

    const hub = new AntigravityRelayHub({
      pool,
      getUpstreamUrl: () => "https://daily-cloudcode-pa.test",
      getSwitchThresholdPercent: () => 90,
      isPoolRoutingEnabled: () => true,
      fetchImpl: fakeFetch,
    });

    // 1) Новая сессия на Gemini уходит на Acc-2 (т.к. Acc-1 на 95%), подменяя project -> proj-two
    const resGemini = await hub.handleRelay(
      new Request("http://bb.local/relay", {
        method: "POST",
        headers: {
          [HUB_TOKEN_HEADER]: hubToken,
          [TARGET_PATH_HEADER]: "/v1internal:streamGenerateContent?alt=sse",
          [SESSION_KEY_HEADER]: "sess-gemini",
          "content-type": "application/json",
        },
        body: JSON.stringify({ project: "local-machine-proj", model: "gemini-4-neon-high", request: {} }),
      }),
    );
    expect(resGemini.status).toBe(200);
    expect(resGemini.headers.get(UPSTREAM_ACCOUNT_HEADER)).toBe("Acc-2");
    expect(upstreamCalls.at(-1)).toEqual({
      auth: "Bearer tok-acc2",
      project: "proj-two",
      path: "/v1internal:streamGenerateContent?alt=sse",
    });

    // 2) Запрос на Claude уходит на Acc-1 (его Claude квота всего 10%), подменяя project -> proj-one
    const resClaude = await hub.handleRelay(
      new Request("http://bb.local/relay", {
        method: "POST",
        headers: {
          [HUB_TOKEN_HEADER]: hubToken,
          [TARGET_PATH_HEADER]: "/v1internal:streamGenerateContent?alt=sse",
          [SESSION_KEY_HEADER]: "sess-claude",
          "content-type": "application/json",
        },
        body: JSON.stringify({ project: "local-machine-proj", model: "claude-opus-5-5-high", request: {} }),
      }),
    );
    expect(resClaude.status).toBe(200);
    expect(resClaude.headers.get(UPSTREAM_ACCOUNT_HEADER)).toBe("Acc-1");
    expect(upstreamCalls.at(-1)?.project).toBe("proj-one");

    // 3) Сессия sess-claude закреплена за Acc-1, но Acc-1 внезапно возвращает 429 -> мгновенный failover на Acc-2!
    failAcc1With429 = true;
    const resFailover = await hub.handleRelay(
      new Request("http://bb.local/relay", {
        method: "POST",
        headers: {
          [HUB_TOKEN_HEADER]: hubToken,
          [TARGET_PATH_HEADER]: "/v1internal:streamGenerateContent?alt=sse",
          [SESSION_KEY_HEADER]: "sess-claude",
          "content-type": "application/json",
        },
        body: JSON.stringify({ project: "local-machine-proj", model: "claude-opus-5-5-high", request: {} }),
      }),
    );
    expect(resFailover.status).toBe(200);
    expect(resFailover.headers.get(UPSTREAM_ACCOUNT_HEADER)).toBe("Acc-2");
    expect(await resFailover.text()).toContain('"project":"proj-two"');
    expect(pool.listAccounts().find((a) => a.id === acc1.id)?.heldUntilClaude).not.toBeNull();
  });

  it("блокирует невалидные токены и попытки SSRF мимо /v1internal:", async () => {
    const { pool } = createInMemoryPool();
    const hubToken = await pool.ensureHostToken("host_1");
    const hub = new AntigravityRelayHub({
      pool,
      getUpstreamUrl: () => "https://daily-cloudcode-pa.test",
      getSwitchThresholdPercent: () => 90,
      isPoolRoutingEnabled: () => true,
    });

    const unauth = await hub.handleRelay(
      new Request("http://bb.local/relay", {
        method: "POST",
        headers: { [HUB_TOKEN_HEADER]: "wrong", [TARGET_PATH_HEADER]: "/v1internal:loadCodeAssist" },
      }),
    );
    expect(unauth.status).toBe(401);

    const badPath = await hub.handleRelay(
      new Request("http://bb.local/relay", {
        method: "POST",
        headers: { [HUB_TOKEN_HEADER]: hubToken, [TARGET_PATH_HEADER]: "/../metadata" },
      }),
    );
    expect(badPath.status).toBe(400);
  });

  it("сквозной мост: локальный relay-bridge.mjs туннелирует CLOUD_CODE_URL на серверный AntigravityRelayHub", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-agy-e2e-relay-"));
    tempDirs.push(dir);
    const runtime = materializeRuntime(join(dir, "runtime"));

    const { pool } = createInMemoryPool({
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        return Response.json({
          echoedAuth: headers.get("authorization"),
          url: String(input),
        });
      },
    });
    const hubToken = await pool.ensureHostToken("host_laptop");
    await pool.addOrUpdateOAuthAccount({
      label: "Pooled-Ultra",
      priority: 10,
      email: "pool@example.com",
      project: "pooled-proj",
      tierId: "ultra",
      tierLabel: "Google AI Ultra",
      quota: null,
      accessToken: "server-pooled-bearer",
      refreshToken: "ref-token",
      expiresAt: Date.now() + 3600_000,
      oauthClient: TEST_OAUTH_CLIENT,
    });

    const hub = new AntigravityRelayHub({
      pool,
      getUpstreamUrl: () => "https://daily-cloudcode-pa.test",
      getSwitchThresholdPercent: () => 90,
      isPoolRoutingEnabled: () => true,
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        const body = init?.body ? JSON.parse(Buffer.from(init.body as Uint8Array).toString("utf8")) : null;
        return Response.json({
          upstreamUrl: String(input),
          auth: headers.get("authorization"),
          body,
        });
      },
    });

    const serverHttp = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const webReq = new Request(`http://127.0.0.1${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      const webRes = await hub.handleRelay(webReq);
      const outHdrs: Record<string, string> = {};
      webRes.headers.forEach((v, k) => {
        outHdrs[k] = v;
      });
      res.writeHead(webRes.status, outHdrs);
      res.end(Buffer.from(await webRes.arrayBuffer()));
    });

    await new Promise<void>((resolve) => serverHttp.listen(0, "127.0.0.1", resolve));
    const serverPort = (serverHttp.address() as { port: number }).port;

    const relayMod = (await import(join(runtime.runtimeDir, "relay-bridge.mjs"))) as {
      startLocalCloudCodeRelay: (opts: {
        relayUrl: string;
        hubToken: string;
        getSessionKey: () => string;
      }) => Promise<{ url: string; close: () => void }>;
    };

    const localBridge = await relayMod.startLocalCloudCodeRelay({
      relayUrl: `http://127.0.0.1:${serverPort}/relay`,
      hubToken,
      getSessionKey: () => "session-abc",
    });

    try {
      const agyRes = await fetch(`${localBridge.url}/v1internal:loadCodeAssist`, {
        method: "POST",
        headers: {
          authorization: "Bearer local-laptop-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ project: "laptop-proj", model: "gemini-4-neon" }),
      });
      expect(agyRes.status).toBe(200);
      expect(await agyRes.json()).toEqual({
        upstreamUrl: "https://daily-cloudcode-pa.test/v1internal:loadCodeAssist",
        auth: "Bearer server-pooled-bearer",
        body: { project: "pooled-proj", model: "gemini-4-neon" },
      });
    } finally {
      localBridge.close();
      serverHttp.close();
    }
  });

  it("формирует ресурс provider-usage.v1 для Settings → Usage с окнами five-hour и weekly", async () => {
    const { pool } = createInMemoryPool();
    const acc = await pool.addOrUpdateOAuthAccount({
      label: "Main",
      priority: 10,
      email: "user@example.com",
      project: "aicode-consumers",
      tierId: "g1-ultra-lite-tier",
      tierLabel: "Google AI Ultra",
      quota: {
        gemini5h: { usedPercent: 12, resetsAt: "2026-12-01T00:00:00Z" },
        geminiWeekly: { usedPercent: 45, resetsAt: "2026-12-05T00:00:00Z" },
        claude5h: { usedPercent: 0, resetsAt: null },
        claudeWeekly: { usedPercent: 5, resetsAt: "2026-12-05T00:00:00Z" },
        observedAt: 1795952000000,
      },
      accessToken: "tok",
      refreshToken: "ref",
      expiresAt: Date.now() + 3600_000,
      oauthClient: TEST_OAUTH_CLIENT,
    });

    const formatted = formatPooledAccountResourceUsage(acc);
    const parsed = antigravityUsageSourceContract["provider-usage.v1.getResource"].output.safeParse(formatted);
    expect(parsed.success).toBe(true);
    expect(formatted.usage.status).toBe("ok");
    if (formatted.usage.status === "ok") {
      expect(formatted.usage.planLabel).toBe("Google AI Ultra");
      expect(formatted.usage.windows.map((w) => w.label)).toEqual([
        "Gemini · 5h",
        "Gemini · 7d",
        "Claude · 5h",
        "Claude · 7d",
      ]);
    }
  });
});
