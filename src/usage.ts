import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  experimental_clampPercent as clampPercent,
  experimental_resolveExecutablePath as resolveExecutablePath,
  experimental_versionFrom as versionFrom,
  providerUsageResultSchema,
  type ProviderUsageResult,
  type ProviderUsageWindow,
} from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";

const execFileAsync = promisify(execFile);
const USAGE_TIMEOUT_MS = 12_000;
const USAGE_CACHE_TTL_MS = 30_000;
const EPOCH_ZERO_RE = /^1970-01-01T00:00:00(?:\.0+)?Z$/;

const agyUsageBucketSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    window: z.string().optional(),
    remaining_fraction: z.number(),
    reset_time: z.string().optional(),
  })
  .passthrough();

const agyUsageGroupSchema = z
  .object({
    name: z.string(),
    description: z.string().optional(),
    buckets: z.array(agyUsageBucketSchema),
  })
  .passthrough();

const agyUsageEnvelopeSchema = z
  .object({
    status: z.string().optional(),
    command: z
      .object({
        name: z.literal("usage"),
        data: z
          .object({
            groups: z.array(agyUsageGroupSchema),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

const agyCreditsEnvelopeSchema = z
  .object({
    command: z
      .object({
        name: z.literal("credits"),
        data: z
          .object({
            remaining_credits: z.number(),
            upgrade_uri: z.string().optional(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

let cachedPlanLabel: string | null = null;
let usageMemo: {
  key: string;
  expiresAt: number;
  promise: Promise<ProviderUsageResult>;
} | null = null;

export function rememberAntigravityPlanLabel(label: string | null | undefined): void {
  if (typeof label === "string" && label.trim() !== "") {
    cachedPlanLabel = label.trim();
  }
}

export function getRememberedPlanLabel(): string | null {
  return cachedPlanLabel;
}

export async function resolveAgyExecutable(
  explicitPath?: string,
  home = homedir(),
): Promise<string | null> {
  const candidates = [
    explicitPath?.trim(),
    process.env.BB_ANTIGRAVITY_EXECUTABLE?.trim(),
  ].filter((v): v is string => Boolean(v));

  for (const candidate of candidates) {
    const resolved = await resolveExecutablePath(candidate);
    if (resolved) return resolved;
    if (existsSync(candidate)) return candidate;
  }

  const fromPath = await resolveExecutablePath("agy");
  if (fromPath) return fromPath;

  const localBin = join(
    home,
    ".local",
    "bin",
    process.platform === "win32" ? "agy.exe" : "agy",
  );
  return existsSync(localBin) ? localBin : null;
}

export async function readAgyVersion(agyPath: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(agyPath, ["--version"], {
      timeout: 5_000,
      maxBuffer: 512 * 1024,
    });
    const out = `${stdout}\n${stderr}`.trim();
    return versionFrom(out) ?? (out.split(/\s+/)[0] || null);
  } catch {
    return null;
  }
}

function shortGroupName(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("gemini")) return "Gemini";
  if (lower.includes("claude") || lower.includes("gpt")) return "Claude & GPT";
  return name.replace(/\s+models$/i, "").trim() || name;
}

function shortWindowLabel(bucket: z.infer<typeof agyUsageBucketSchema>): {
  label: string;
  order: number;
} {
  const win = (bucket.window ?? "").toLowerCase();
  const name = bucket.name.toLowerCase();
  if (win === "5h" || name.includes("five hour") || name.includes("5-hour") || name.includes("5h")) {
    return { label: "5h", order: 0 };
  }
  if (win === "weekly" || name.includes("weekly")) {
    return { label: "Weekly", order: 1 };
  }
  if (win === "monthly" || name.includes("monthly")) {
    return { label: "Monthly", order: 2 };
  }
  return { label: bucket.name.replace(/\s*Remaining$/i, "").trim() || "Quota", order: 3 };
}

function normalizeResetTime(resetTime: string | undefined): string | null {
  if (!resetTime || resetTime.trim() === "" || EPOCH_ZERO_RE.test(resetTime.trim())) {
    return null;
  }
  const parsed = Date.parse(resetTime);
  return Number.isNaN(parsed) || parsed <= 0 ? null : resetTime.trim();
}

const UNAUTH_RE =
  /not logged in|unauthenticated|authentication required|login required|please log in|agy acp --login|no credentials/i;
const EXPIRED_RE = /session expired|token expired|invalid_grant|re-authenticate/i;
const API_KEY_QUOTA_RE = /GEMINI_API_KEY|no account quota/i;

export function parseAntigravityUsageOutput(
  stdout: string,
  options?: {
    exitCode?: number | null;
    stderr?: string;
    planLabel?: string | null;
  },
): ProviderUsageResult {
  const combined = `${stdout}\n${options?.stderr ?? ""}`.trim();

  if (options?.exitCode === 2 && API_KEY_QUOTA_RE.test(combined)) {
    return {
      supported: true,
      usage: {
        status: "error",
        accountEmail: null,
        planLabel: "GEMINI_API_KEY",
        message: "Подключение по GEMINI_API_KEY не имеет подписочных квот Antigravity.",
      },
    };
  }

  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      const json: unknown = JSON.parse(trimmed);
      const parsed = agyUsageEnvelopeSchema.safeParse(json);
      if (parsed.success) {
        const windows: ProviderUsageWindow[] = [];
        for (const group of parsed.data.command.data.groups) {
          const groupLabel = shortGroupName(group.name);
          const sorted = [...group.buckets]
            .map((b) => ({ bucket: b, meta: shortWindowLabel(b) }))
            .sort((a, b) => a.meta.order - b.meta.order);
          for (const { bucket, meta } of sorted) {
            const remaining = Math.min(1, Math.max(0, bucket.remaining_fraction));
            const usedPercent = clampPercent(Math.round((1 - remaining) * 1000) / 10);
            windows.push({
              label: `${groupLabel} · ${meta.label}`,
              usedPercent,
              resetsAt: normalizeResetTime(bucket.reset_time),
            });
          }
        }
        return {
          supported: true,
          usage: {
            status: "ok",
            accountEmail: null,
            planLabel: options?.planLabel ?? cachedPlanLabel,
            windows,
          },
        };
      }
    } catch {
      // перейдём к диагностике ошибки ниже
    }
  }

  if (EXPIRED_RE.test(combined)) {
    return { supported: true, usage: { status: "expired" } };
  }
  if (UNAUTH_RE.test(combined)) {
    return { supported: true, usage: { status: "unauthenticated" } };
  }

  return {
    supported: true,
    usage: {
      status: "error",
      accountEmail: null,
      planLabel: options?.planLabel ?? cachedPlanLabel,
      message: combined ? combined.split("\n")[0]!.slice(0, 240) : "Не удалось прочитать квоты agy.",
    },
  };
}

async function startEphemeralUsageRelay(
  relayUrl: string,
  hubToken: string,
): Promise<{ url: string; close: () => void }> {
  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = Buffer.concat(chunks);
        const headers: Record<string, string> = {
          "x-agy-hub-token": hubToken,
          "x-agy-target-path": req.url ?? "/",
          "x-agy-target-method": req.method ?? "POST",
        };
        for (const [k, v] of Object.entries(req.headers)) {
          const low = k.toLowerCase();
          if (low === "host" || low === "connection" || low === "content-length" || low === "transfer-encoding") {
            continue;
          }
          if (typeof v === "string") headers[k] = v;
        }
        const upstream = await fetch(relayUrl, {
          method: "POST",
          headers,
          body: body.length > 0 ? body : undefined,
        });
        const outHeaders: Record<string, string> = {};
        upstream.headers.forEach((v, k) => {
          const low = k.toLowerCase();
          if (low !== "content-encoding" && low !== "content-length" && low !== "transfer-encoding" && low !== "connection") {
            outHeaders[k] = v;
          }
        });
        res.writeHead(upstream.status, outHeaders);
        res.end(Buffer.from(await upstream.arrayBuffer()));
      } catch (err) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 502, message: String(err) } }));
      }
    });
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => {
          try {
            server.close();
          } catch {}
        },
      });
    });
  });
}

async function runAgySlashJson(
  agyPath: string,
  slashCommand: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  const relayUrl = mergedEnv.BB_AGY_RELAY_URL?.trim();
  const hubToken = mergedEnv.BB_AGY_HUB_TOKEN?.trim();
  delete mergedEnv.BB_AGY_HUB_TOKEN;

  const localRelay =
    relayUrl && hubToken
      ? await startEphemeralUsageRelay(relayUrl, hubToken).catch(() => null)
      : null;

  if (localRelay) {
    mergedEnv.CLOUD_CODE_URL = localRelay.url;
  }

  try {
    const { stdout, stderr } = await execFileAsync(
      agyPath,
      ["-p", slashCommand, "--output-format", "json"],
      {
        env: mergedEnv,
        timeout: USAGE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string };
    return {
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : (e.message ?? String(err)),
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  } finally {
    localRelay?.close();
  }
}

export async function readAntigravityUsage(options?: {
  agyExecutable?: string;
  env?: NodeJS.ProcessEnv;
  bypassCache?: boolean;
}): Promise<ProviderUsageResult> {
  const mergedEnv = { ...process.env, ...options?.env };
  const usageUrl = mergedEnv.BB_AGY_USAGE_URL?.trim();
  const hubToken = mergedEnv.BB_AGY_HUB_TOKEN?.trim();

  // Если на BB-сервере активен пул аккаунтов — забираем агрегированный usage пула напрямую с сервера
  if (usageUrl && hubToken) {
    try {
      const poolRes = await fetch(usageUrl, {
        headers: { "x-agy-hub-token": hubToken },
        signal: AbortSignal.timeout(8_000),
      });
      if (poolRes.ok) {
        const body = (await poolRes.json()) as { mode?: string; result?: unknown };
        if (body.mode === "pool") {
          const parsed = providerUsageResultSchema.safeParse(body.result);
          if (parsed.success) return parsed.data;
        }
      }
    } catch {
      // если сервер временно недоступен, упадём на локальный agy ниже
    }
  }

  const agyPath = await resolveAgyExecutable(options?.agyExecutable);
  if (!agyPath) {
    return { supported: true, usage: { status: "not_installed" } };
  }

  const cacheKey = `${agyPath}::${mergedEnv.GEMINI_API_KEY ? "apikey" : "oauth"}::${mergedEnv.BB_AGY_RELAY_URL ?? "direct"}`;
  const now = Date.now();
  if (!options?.bypassCache && usageMemo && usageMemo.key === cacheKey && usageMemo.expiresAt > now) {
    return usageMemo.promise;
  }

  const promise = (async (): Promise<ProviderUsageResult> => {
    const res = await runAgySlashJson(agyPath, "/usage", options?.env);
    return parseAntigravityUsageOutput(res.stdout, {
      exitCode: res.exitCode,
      stderr: res.stderr,
    });
  })();

  usageMemo = { key: cacheKey, expiresAt: now + USAGE_CACHE_TTL_MS, promise };
  return promise;
}

export async function readAntigravityCredits(options?: {
  agyExecutable?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ remainingCredits: number; upgradeUri: string | null } | null> {
  const agyPath = await resolveAgyExecutable(options?.agyExecutable);
  if (!agyPath) return null;
  const res = await runAgySlashJson(agyPath, "/credits", options?.env);
  const trimmed = res.stdout.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = agyCreditsEnvelopeSchema.safeParse(JSON.parse(trimmed));
    if (!parsed.success) return null;
    return {
      remainingCredits: parsed.data.command.data.remaining_credits,
      upgradeUri: parsed.data.command.data.upgrade_uri ?? null,
    };
  } catch {
    return null;
  }
}

export function resetUsageMemoForTests(): void {
  usageMemo = null;
  cachedPlanLabel = null;
}

export async function discoverInstalledAgyOAuthCandidates(options?: {
  agyExecutable?: string;
}): Promise<{
  found: boolean;
  clientId: string | null;
  redirectUri: string | null;
  scopes: string | null;
  secretCandidates: string[];
}> {
  const agyPath = await resolveAgyExecutable(options?.agyExecutable);
  if (!agyPath) {
    return { found: false, clientId: null, redirectUri: null, scopes: null, secretCandidates: [] };
  }

  let clientId: string | null = null;
  let redirectUri: string | null = null;
  let scopes: string | null = null;

  try {
    const { stdout, stderr } = await execFileAsync(agyPath, ["acp", "--login"], {
      env: { ...process.env, BROWSER: "echo" },
      timeout: 5_000,
      maxBuffer: 512 * 1024,
    }).catch((e: { stdout?: string; stderr?: string }) => ({
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    }));
    const text = `${stdout}\n${stderr}`;
    const urlMatch = text.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?\S+/);
    if (urlMatch) {
      const parsed = new URL(urlMatch[0]);
      clientId = parsed.searchParams.get("client_id");
      redirectUri = parsed.searchParams.get("redirect_uri");
      scopes = parsed.searchParams.get("scope");
    }
  } catch {
    // продолжим чтением бинаря
  }

  const secretCandidates: string[] = [];
  try {
    const binText = readFileSync(agyPath, "latin1");
    if (!clientId) {
      const idMatch = binText.match(/[0-9]{10,}-[a-z0-9]{24,}\.apps\.googleusercontent\.com/);
      if (idMatch) clientId = idMatch[0];
    }
    const secretMatches = binText.match(/GOCSPX-[A-Za-z0-9_-]{28}/g) ?? [];
    for (const cand of new Set(secretMatches)) {
      secretCandidates.push(cand);
    }
  } catch {
    // не фатально
  }

  return {
    found: Boolean(clientId && secretCandidates.length > 0),
    clientId,
    redirectUri,
    scopes,
    secretCandidates,
  };
}
