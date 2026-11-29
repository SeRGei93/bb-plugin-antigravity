// Скрипты хуков PreToolUse для ~/.gemini/config/hooks.json.

export const AGY_PERMISSION_HOOK_MJS = `#!/usr/bin/env node
// Хук PreToolUse для agy (~/.gemini/config/hooks.json): пробрасывает опасные команды субагентов в bb.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { askProxies } from './permission.mjs';
import { dangerOf } from './danger.mjs';

const logFile = process.env.AGY_HOOK_LOG ?? join(homedir(), '.cache/agy-acp-proxy/hook.log');
const log = (text) => {
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    appendFileSync(logFile, \`\${new Date().toISOString()} [\${process.pid}] \${text}\\n\`);
  } catch {}
};

const NEUTRAL = { decision: 'ask' };
const answer = (decision) => {
  process.stdout.write(JSON.stringify(decision) + '\\n');
  process.exit(0);
};

process.on('uncaughtException', (e) => {
  log(\`сбой: \${e.stack ?? e}\`);
  answer(NEUTRAL);
});

const payload = JSON.parse(readFileSync(0, 'utf8'));
const conv = String(payload.conversationId ?? '').slice(0, 8);
const cmd = payload.toolCall?.args?.CommandLine;
const danger = dangerOf(payload.toolCall);
let decision = NEUTRAL;
if (danger) {
  const dir = process.env.AGY_PROXY_SOCK_DIR ?? join(homedir(), '.cache/agy-acp-proxy/sock');
  const fromProxy = await askProxies(dir, { ...payload, danger });
  if (fromProxy?.decision) decision = fromProxy;
}
log(\`\${conv} \${payload.toolCall?.name} \${payload.toolCall?.id} «\${cmd ?? ''}» → \${JSON.stringify(decision)}\`);
answer(decision);
`;

export const AGY_CLAUDE_HOOKS_BRIDGE_MJS = `#!/usr/bin/env node
// Мост PreToolUse между Antigravity и проектными .claude/settings.json.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const logFile = process.env.AGY_HOOK_LOG ?? join(homedir(), '.cache/agy-acp-proxy/hook.log');
const log = (text) => {
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    appendFileSync(logFile, \`\${new Date().toISOString()} [\${process.pid}] [claude-bridge] \${text}\\n\`);
  } catch {}
};

const NEUTRAL = { decision: 'ask' };
const answer = (decision) => {
  process.stdout.write(JSON.stringify(decision) + '\\n');
  process.exit(0);
};

process.on('uncaughtException', (e) => {
  log(\`сбой: \${e.stack ?? e}\`);
  answer(NEUTRAL);
});

const TOOL_MAP = {
  run_command: (args) => ({ name: 'Bash', input: { command: String(args?.CommandLine ?? '') } }),
  edit_file: (args) => ({ name: 'Edit', input: { file_path: String(args?.Path ?? '') } }),
  write_file: (args) => ({ name: 'Write', input: { file_path: String(args?.Path ?? '') } }),
};

function findProjectWithClaudeSettings(startDir) {
  if (!startDir) return null;
  let cur = resolve(startDir);
  while (true) {
    const cfg = join(cur, '.claude', 'settings.json');
    if (existsSync(cfg)) return { projectDir: cur, settingsPath: cfg };
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

const payload = JSON.parse(readFileSync(0, 'utf8'));
const toolCall = payload.toolCall;
const mapper = TOOL_MAP[toolCall?.name];
if (!mapper) answer(NEUTRAL);

const mapped = mapper(toolCall.args);
const baseCwd = payload.cwd || payload.workspacePaths?.[0] || process.cwd();
const filePath = mapped.input.file_path;
const searchFrom =
  filePath && (isAbsolute(filePath) || baseCwd)
    ? dirname(isAbsolute(filePath) ? filePath : resolve(baseCwd, filePath))
    : baseCwd;

const found = findProjectWithClaudeSettings(searchFrom) ?? findProjectWithClaudeSettings(baseCwd);
if (!found) answer(NEUTRAL);

let settings;
try {
  settings = JSON.parse(readFileSync(found.settingsPath, 'utf8'));
} catch {
  answer(NEUTRAL);
}

const groups = settings?.hooks?.PreToolUse;
if (!Array.isArray(groups) || !groups.length) answer(NEUTRAL);

const claudeStdin = JSON.stringify({
  session_id: payload.conversationId ?? '',
  cwd: baseCwd,
  hook_event_name: 'PreToolUse',
  tool_name: mapped.name,
  tool_input: mapped.input,
});

for (const group of groups) {
  const matcher = group?.matcher ?? '';
  if (matcher && matcher !== '*' && !new RegExp(\`^(?:\${matcher})$\`).test(mapped.name)) continue;
  for (const h of group?.hooks ?? []) {
    if ((h?.type && h.type !== 'command') || !h?.command) continue;
    const res = spawnSync('/bin/sh', ['-c', h.command], {
      input: claudeStdin,
      cwd: baseCwd,
      env: { ...process.env, CLAUDE_PROJECT_DIR: found.projectDir },
      timeout: (h.timeout ?? 10) * 1000,
      encoding: 'utf8',
    });
    if (res.status === 2) {
      const reason = (res.stderr || res.stdout || \`Заблокировано проектным хуком: \${h.command}\`).trim();
      log(\`\${String(payload.conversationId ?? '').slice(0, 8)} DENY \${mapped.name}: \${reason}\`);
      answer({ decision: 'deny', reason });
    }
  }
}

answer(NEUTRAL);
`;
