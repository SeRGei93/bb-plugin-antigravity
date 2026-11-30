// Политика авто-одобрения session/request_permission для режимов accept-edits / auto / full
// и чтение живого режима треда с диска (поддержка переключения Full access прямо посреди хода).

export const POLICY_MJS = `// Политика авто-одобрения запросов разрешений agy acp для режимов BB.
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { dangerOf } from './danger.mjs';

function isObj(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^{}$()|[\\]\\\\]/g, '\\\\$&');
}

export function extractBbBridgeToolNames(mcpServers) {
  if (!Array.isArray(mcpServers)) return [];
  const names = new Set();
  for (const srv of mcpServers) {
    if (!isObj(srv) || srv.name !== 'bb-bridge') continue;
    let toolsFile = '';
    if (Array.isArray(srv.env)) {
      const entry = srv.env.find((e) => isObj(e) && e.name === 'BB_ACP_DYNAMIC_TOOLS_FILE');
      if (typeof entry?.value === 'string') toolsFile = entry.value;
    } else if (isObj(srv.env) && typeof srv.env.BB_ACP_DYNAMIC_TOOLS_FILE === 'string') {
      toolsFile = srv.env.BB_ACP_DYNAMIC_TOOLS_FILE;
    }
    if (!toolsFile || !existsSync(toolsFile)) continue;
    try {
      const parsed = JSON.parse(readFileSync(toolsFile, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (isObj(item) && typeof item.name === 'string' && item.name.trim()) {
            names.add(item.name.trim());
          }
        }
      }
    } catch {}
  }
  return [...names];
}

const BB_BRIDGE_MCP_RE =
  /(?:^|[^A-Za-z0-9_-])mcp_bb-bridge_[A-Za-z0-9_-]+|\\bbb-bridge\\s*[/:.]\\s*[A-Za-z0-9_-]+|\\bmcp\\(\\s*bb-bridge\\//i;

export function isBbBridgeToolCall({ reqTool, storedTool, trustedMcpTools }) {
  const name = String(reqTool?.name ?? storedTool?.name ?? '');
  const title = String(reqTool?.title ?? storedTool?.title ?? '');
  const rawKind = String(reqTool?.rawKind ?? storedTool?.rawKind ?? '');
  const toolCallId = String(reqTool?.toolCallId ?? '');

  if (
    BB_BRIDGE_MCP_RE.test(name) ||
    BB_BRIDGE_MCP_RE.test(title) ||
    BB_BRIDGE_MCP_RE.test(rawKind) ||
    BB_BRIDGE_MCP_RE.test(toolCallId)
  ) {
    return true;
  }

  const kind = reqTool?.kind ?? storedTool?.kind;
  if (kind === 'execute' || kind === 'edit' || kind === 'delete' || kind === 'move') {
    return false;
  }

  if (Array.isArray(trustedMcpTools) && trustedMcpTools.length > 0) {
    for (const toolName of trustedMcpTools) {
      if (!toolName || typeof toolName !== 'string') continue;
      if (name === toolName || name === \`mcp_bb-bridge_\${toolName}\` || name === \`bb-bridge/\${toolName}\`) {
        return true;
      }
      const tokenRe = new RegExp(\`(?:^|[^A-Za-z0-9_-])\${escapeRegExp(toolName)}(?:$|[^A-Za-z0-9_-])\`);
      if (title && tokenRe.test(title)) return true;
    }
  }

  return false;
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

export function decidePermissionRequest({ mode, params, storedTool, sessionCwd, trustedMcpTools }) {
  if (mode === 'full') {
    return { autoApprove: true, preferAlways: true, reason: 'full-access' };
  }

  const reqTool = isObj(params?.toolCall) ? params.toolCall : {};
  if (isBbBridgeToolCall({ reqTool, storedTool, trustedMcpTools })) {
    return { autoApprove: true, preferAlways: true, reason: 'bb-bridge-mcp' };
  }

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
import {
  consumePendingInstructions,
  createInstructionStore,
  forkAgyConversation,
  loadNodeSqlite,
  pruneInstructionStore,
  resolveAgyAppDataDir,
} from './fork.mjs';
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

const appDataDir = env.AGY_APP_DATA_DIR || resolveAgyAppDataDir(args);
const brainDir = env.AGY_BRAIN_DIR ?? join(appDataDir, 'brain');
const stateDir = env.AGY_PROXY_STATE_DIR || join(homedir(), '.cache/agy-acp-proxy/instructions');
const bbThreadId = env.AGY_PROXY_BB_THREAD_ID || env.BB_ACP_DYNAMIC_TOOL_THREAD_ID || env.BB_THREAD_ID || '';
const pendingInstructions = consumePendingInstructions(stateDir, bbThreadId);
setImmediate(() => pruneInstructionStore(stateDir, appDataDir));

const Database = await loadNodeSqlite();
const forkFn = Database
  ? (sourceId) => forkAgyConversation(appDataDir, sourceId, Database, undefined, earlyLog)
  : null;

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
  brainDir,
  logFile,
  pollMs: ms('AGY_PROXY_POLL_SEC', 2000),
  settleMs: ms('AGY_PROXY_SETTLE_SEC', 1000),
  quietMs: ms('AGY_PROXY_QUIET_SEC', 5000),
  sockDir: env.AGY_PROXY_SOCK_DIR ?? join(homedir(), '.cache/agy-acp-proxy/sock'),
  liveModesDir: env.AGY_PROXY_LIVE_MODES_DIR ?? join(homedir(), '.cache/agy-acp-proxy/live-modes'),
  bbThreadId,
  initialPermissionMode: env.AGY_PROXY_INIT_PERM_MODE || 'auto',
  defaultMode: env.AGY_PROXY_MODE ?? 'auto',
  idleHoldMs: ms('AGY_PROXY_IDLE_SEC', 15 * 60_000),
  stepIdleHoldMs: ms('AGY_PROXY_STEP_IDLE_SEC', 60_000),
  maxHoldMs: ms('AGY_PROXY_MAX_HOLD_SEC', 4 * 60 * 60_000),
  maxAuthRetries: env.AGY_PROXY_AUTH_RETRIES !== undefined ? Number(env.AGY_PROXY_AUTH_RETRIES) : 2,
  authRetryMs: ms('AGY_PROXY_AUTH_RETRY_SEC', 2000),
  instructionStore: createInstructionStore(stateDir, appDataDir, earlyLog),
  initialLaunchInstructions: pendingInstructions,
  forkConversation: forkFn,
  stableHostFile: env.AGY_PROXY_STABLE_HOST_FILE || '',
  extraEnv: localRelay ? { CLOUD_CODE_URL: localRelay.url } : {},
  onSessionActive: (sid) => { activeSessionKey = sid; },
  onExit: () => localRelay?.close(),
});
`;
