// Политика авто-одобрения session/request_permission для режимов accept-edits / auto / full
// и чтение живого режима треда с диска (поддержка переключения Full access прямо посреди хода).

export const POLICY_MJS = `// Политика авто-одобрения запросов разрешений agy acp для режимов BB.
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { dangerOf } from './danger.mjs';

function isObj(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function sanitizeThreadFileKey(threadId) {
  return String(threadId ?? '').replace(/[^A-Za-z0-9_-]/g, '_');
}

export function readLivePermissionMode(liveModesDir, bbThreadId, fallback = 'auto') {
  if (!liveModesDir || !bbThreadId) return fallback;
  const safe = sanitizeThreadFileKey(bbThreadId);
  if (!safe) return fallback;
  const file = join(liveModesDir, \`\${safe}.json\`);
  if (!existsSync(file)) return fallback;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const m = data?.permissionMode;
    if (m === 'accept-edits' || m === 'auto' || m === 'full') return m;
  } catch {}
  return fallback;
}

export function isInsideDir(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  try {
    const rel = relative(resolve(rootDir), resolve(targetPath));
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  } catch {
    return false;
  }
}

export function pickAllowOptionId(options, preferAlways = false) {
  if (!Array.isArray(options)) return null;
  const kinds = preferAlways ? ['allow_always', 'allow_once'] : ['allow_once', 'allow_always'];
  for (const kind of kinds) {
    const hit = options.find((o) => o && o.kind === kind && typeof o.optionId === 'string');
    if (hit) return hit.optionId;
  }
  const byId = options.find((o) => o && /^allow/i.test(String(o.optionId ?? '')));
  return byId?.optionId ?? null;
}

export function decidePermissionRequest({ mode, params, storedTool, sessionCwd }) {
  if (mode === 'full') {
    return { autoApprove: true, preferAlways: true, reason: 'full-access' };
  }

  const reqTool = isObj(params?.toolCall) ? params.toolCall : {};
  const savedInput = isObj(storedTool?.rawInput) ? storedTool.rawInput : {};
  const reqInput = isObj(reqTool.rawInput) ? reqTool.rawInput : {};
  const rawInput = { ...savedInput, ...reqInput };
  const kind = reqTool.kind ?? storedTool?.kind;
  const title = String(reqTool.title ?? storedTool?.title ?? '');

  const cmdValue = rawInput.CommandLine ?? rawInput.command;
  const isExec = kind === 'execute' || typeof cmdValue === 'string';
  if (isExec) {
    if (mode !== 'auto') {
      return { autoApprove: false, preferAlways: false, reason: 'accept-edits-command' };
    }
    const cmd = typeof cmdValue === 'string' ? cmdValue : '';
    if (!cmd.trim()) {
      return { autoApprove: false, preferAlways: false, reason: 'unknown-command' };
    }
    // В Auto сам BypassSandbox для безопасных команд чтения/сборки (когда Seatbelt закрыл доступ к соседней папке)
    // не требует ручного подтверждения — проверяем разрушительность самой команды.
    const danger = dangerOf({
      name: 'run_command',
      args: { CommandLine: cmd },
    });
    if (danger) {
      return { autoApprove: false, preferAlways: false, reason: \`dangerous:\${danger}\` };
    }
    return { autoApprove: true, preferAlways: false, reason: 'auto-safe-command' };
  }

  const hasWriteContent =
    rawInput.Replacement !== undefined ||
    rawInput.Content !== undefined ||
    rawInput.newText !== undefined;
  const isWrite = kind === 'edit' || kind === 'delete' || kind === 'move' || hasWriteContent;
  if (isWrite) {
    if (kind === 'delete') {
      return { autoApprove: false, preferAlways: false, reason: 'file-delete' };
    }
    const filePath =
      typeof (rawInput.Path ?? rawInput.path) === 'string'
        ? String(rawInput.Path ?? rawInput.path)
        : '';
    if (filePath && sessionCwd && isInsideDir(filePath, sessionCwd)) {
      return { autoApprove: true, preferAlways: false, reason: 'workspace-edit' };
    }
    return { autoApprove: false, preferAlways: false, reason: 'outside-workspace-edit' };
  }

  const readPath =
    rawInput.Path ??
    rawInput.path ??
    rawInput.DirectoryPath ??
    rawInput.SearchPath;
  const isReadLike =
    kind === 'read' ||
    kind === 'search' ||
    kind === 'fetch' ||
    /^(Listed files|Listing files|Read file|Reading file|Searched|Searching|Viewed|Viewing)\\b/i.test(title) ||
    (typeof (readPath ?? rawInput.Query ?? rawInput.query) === 'string' && !hasWriteContent && cmdValue === undefined);

  if (isReadLike) {
    if (mode === 'auto') {
      return { autoApprove: true, preferAlways: false, reason: 'auto-read' };
    }
    if (typeof readPath === 'string' && sessionCwd && isInsideDir(readPath, sessionCwd)) {
      return { autoApprove: true, preferAlways: false, reason: 'workspace-read' };
    }
    return { autoApprove: false, preferAlways: false, reason: 'outside-workspace-read' };
  }

  return { autoApprove: false, preferAlways: false, reason: 'unclassified-tool' };
}
`;

export const AGY_ACP_PROXY_MJS = `#!/usr/bin/env node
// Точка входа встроенного agy-acp-proxy [-- <команда агента> ...].
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { startProxy } from './proxy.mjs';
import { startLocalCloudCodeRelay } from './relay-bridge.mjs';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const [command, ...args] = sep >= 0 ? argv.slice(sep + 1) : [join(homedir(), '.local/bin/agy'), 'acp'];
const env = process.env;
const ms = (name, def) => (env[name] ? Number(env[name]) * 1000 : def);
const logFile = env.AGY_PROXY_LOG ?? join(homedir(), '.cache/agy-acp-proxy/proxy.log');
const earlyLog = (text) => {
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    appendFileSync(logFile, \`\${new Date().toISOString()} [\${process.pid}] \${text}\\n\`);
  } catch {}
};

let activeSessionKey = null;
const localRelay = await startLocalCloudCodeRelay({
  relayUrl: env.BB_AGY_RELAY_URL,
  hubToken: env.BB_AGY_HUB_TOKEN,
  getSessionKey: () => activeSessionKey,
  log: earlyLog,
}).catch((err) => {
  earlyLog(\`не удалось поднять локальный relay CLOUD_CODE_URL: \${err?.message ?? err}\`);
  return null;
});

startProxy({
  command,
  args,
  brainDir: env.AGY_BRAIN_DIR ?? join(homedir(), '.gemini/antigravity-cli/brain'),
  logFile,
  pollMs: ms('AGY_PROXY_POLL_SEC', 2000),
  settleMs: ms('AGY_PROXY_SETTLE_SEC', 1000),
  quietMs: ms('AGY_PROXY_QUIET_SEC', 5000),
  sockDir: env.AGY_PROXY_SOCK_DIR ?? join(homedir(), '.cache/agy-acp-proxy/sock'),
  liveModesDir: env.AGY_PROXY_LIVE_MODES_DIR ?? join(homedir(), '.cache/agy-acp-proxy/live-modes'),
  bbThreadId: env.AGY_PROXY_BB_THREAD_ID || env.BB_ACP_DYNAMIC_TOOL_THREAD_ID || env.BB_THREAD_ID || '',
  initialPermissionMode: env.AGY_PROXY_INIT_PERM_MODE || 'auto',
  defaultMode: env.AGY_PROXY_MODE ?? 'auto',
  idleHoldMs: ms('AGY_PROXY_IDLE_SEC', 15 * 60_000),
  maxHoldMs: ms('AGY_PROXY_MAX_HOLD_SEC', 4 * 60 * 60_000),
  maxAuthRetries: env.AGY_PROXY_AUTH_RETRIES !== undefined ? Number(env.AGY_PROXY_AUTH_RETRIES) : 2,
  authRetryMs: ms('AGY_PROXY_AUTH_RETRY_SEC', 2000),
  extraEnv: localRelay ? { CLOUD_CODE_URL: localRelay.url } : {},
  onSessionActive: (sid) => { activeSessionKey = sid; },
  onExit: () => localRelay?.close(),
});
`;
