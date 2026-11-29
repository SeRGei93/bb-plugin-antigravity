// Модули ядра встроенного agy-acp-proxy (чистый Node >= 22 ESM, без внешних пакетов).

export const DANGER_MJS = `// Команды субагента, которые прокси выносит на подтверждение в bb (хук PreToolUse).
const DANGEROUS = [
  [/\\brm\\s+(-\\w*[rRf]|--recursive|--force)/, 'rm с -r/-f'],
  [/\\bfind\\b.*\\s-delete\\b/, 'find -delete'],
  [/\\bgit\\s+push\\b/, 'git push'],
  [/\\bgit\\s+reset\\s+.*--hard\\b|\\bgit\\s+reset\\s+--hard\\b/, 'git reset --hard'],
  [/\\bgit\\s+clean\\b/, 'git clean'],
  [/\\bgit\\s+branch\\s+.*-D\\b/, 'git branch -D'],
  [/\\bgit\\s+stash\\s+(drop|clear)\\b/, 'git stash drop/clear'],
  [/\\bgit\\s+checkout\\s+(--\\s|\\.(\\s|$))/, 'git checkout с отбросом правок'],
  [/\\bgit\\s+restore\\b(?!.*--staged)/, 'git restore с отбросом правок'],
  [/\\bgit\\s+(filter-branch|filter-repo)\\b/, 'переписывание истории git'],
  [/\\bsudo\\b/, 'sudo'],
  [/\\b(dd|mkfs\\w*|diskutil)\\b/, 'операции с дисками'],
  [/\\b(chmod|chown)\\s+(-\\w*R)/, 'рекурсивная смена прав'],
  [/\\bkubectl\\s+(delete|drain|apply|replace|scale|rollout)\\b/, 'kubectl'],
  [/\\b(terraform|tofu)\\s+(apply|destroy|import)\\b/, 'terraform'],
  [/\\bdocker\\s+(rm|rmi|system\\s+prune|volume\\s+(rm|prune)|compose\\s+down)\\b/, 'docker: удаление'],
  [/\\|\\s*(sudo\\s+)?(sh|bash|zsh)\\b/, 'выполнение скрипта из конвейера'],
  [/\\b(npm|yarn|pnpm)\\s+publish\\b/, 'публикация пакета'],
  [/\\bgh\\s+(pr\\s+merge|repo\\s+delete|release\\s+create)\\b/, 'gh: необратимое'],
  [/\\b(shutdown|reboot|killall|pkill)\\b|\\bkill\\s+-9\\b/, 'остановка процессов/системы'],
  [/\\bbw\\s+(create|edit|delete|move|logout)\\b/, 'изменение сейфа'],
];

const SQL_DANGER_RE = /\\b(drop|truncate)\\s+(table|database|schema)\\b|\\bdelete\\s+from\\b/i;
const SEARCH_CMD_RE = /^\\s*(?:git\\s+(?:-\\S+\\s+\\S+\\s+)*grep|e?grep|fgrep|rg)\\b/;

function hasDangerousSql(cmd) {
  return cmd
    .split(/&&|\\|\\||;|\\n/)
    .some((seg) => !SEARCH_CMD_RE.test(seg) && SQL_DANGER_RE.test(seg));
}

export function dangerOf(toolCall) {
  if (toolCall?.name !== 'run_command') return null;
  const bypass = toolCall.args?.BypassSandbox;
  if (bypass === true || bypass === 'true') return 'выход из песочницы (BypassSandbox)';
  const cmd = String(toolCall.args?.CommandLine ?? '');
  const hit = DANGEROUS.find(([re]) => re.test(cmd));
  if (hit) return hit[1];
  if (hasDangerousSql(cmd)) return 'удаление данных SQL';
  return null;
}
`;

export const PERMISSION_MJS = `// Связь хука agy с прокси через unix-сокеты: одна JSON-строка запроса, одна строка ответа.
import { createServer, connect } from 'node:net';
import { createInterface } from 'node:readline';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export function listen(dir, handler) {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, \`\${process.pid}.sock\`);
  rmSync(path, { force: true });
  const server = createServer((sock) => {
    createInterface({ input: sock }).once('line', async (line) => {
      let reply;
      try {
        reply = await handler(JSON.parse(line));
      } catch (e) {
        reply = { mine: false, error: e.message };
      }
      sock.end(JSON.stringify(reply) + '\\n');
    });
    sock.on('error', () => {});
  });
  server.listen(path);
  const close = () => {
    server.close();
    rmSync(path, { force: true });
  };
  return { path, close };
}

function ask(path, request) {
  return new Promise((resolve) => {
    const sock = connect(path);
    sock.on('error', (e) => {
      if (e.code === 'ECONNREFUSED') rmSync(path, { force: true });
      resolve(null);
    });
    sock.on('connect', () => sock.write(JSON.stringify(request) + '\\n'));
    const rl = createInterface({ input: sock });
    rl.on('error', () => resolve(null));
    rl.once('line', (line) => {
      try {
        resolve(JSON.parse(line));
      } catch {
        resolve(null);
      }
      sock.destroy();
    });
    sock.on('close', () => resolve(null));
  });
}

export async function askProxies(dir, request) {
  let names = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.sock'));
  } catch {
    return null;
  }
  const replies = await Promise.all(names.map((n) => ask(join(dir, n), request)));
  return replies.find((r) => r?.mine)?.decision ?? null;
}
`;

export const ACTIVITY_MJS = `// Занят ли агент Antigravity вне хода — по файлам его «мозга».
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const TASK_STARTED = /^Tool is running as a background task with task id: (\\S+)$/m;
const TASK_DESC = /^Task Description: (.*)$/m;
const TASK_ENDED =
  /Task id \\\\?"([^"\\\\]+)\\\\?" (?:finished|was canceled)|cannot kill task \\\\?"([^"\\\\]+)\\\\?": task is not running \\(status: (?:DONE|KILLED|CANCELED|ERROR|FAILED)\\)/g;
const MSG_SENDER = /\\[Message\\][^\\n]*\\bsender=(\\S+)/g;

const unquote = (v) => (typeof v === 'string' ? v.replace(/^"|"$/g, '') : v);
const isTrue = (v) => v === true || unquote(v) === 'true';

function parseDurationMs(sched, desc) {
  const sec = Number(unquote(sched?.args?.DurationSeconds));
  if (Number.isFinite(sec) && sec > 0) return sec * 1000;
  const m = String(desc ?? '').match(/^Timer:\\s*(\\d+)\\s*(s|m|h)\\b/i);
  if (!m) return 0;
  const mult = m[2].toLowerCase() === 'h' ? 3600_000 : m[2].toLowerCase() === 'm' ? 60_000 : 1000;
  return Number(m[1]) * mult;
}

export function parseTranscript(text) {
  const steps = [];
  for (const line of text.split('\\n')) {
    if (!line.trim()) continue;
    try {
      steps.push(JSON.parse(line));
    } catch {}
  }
  return steps;
}

export function conversationState(steps, since = 0) {
  const open = new Map();
  let lastToolCalls = [];
  for (const step of steps) {
    const content = typeof step.content === 'string' ? step.content : '';
    if (step.type === 'PLANNER_RESPONSE') lastToolCalls = step.tool_calls ?? [];
    const started = step.type === 'GENERIC' && step.status === 'RUNNING' && content.match(TASK_STARTED);
    if (started) {
      const createdAt = Date.parse(step.created_at ?? '') || 0;
      const daemon = lastToolCalls.some((c) => (c.name === 'run_command' || c.name === 'schedule') && isTrue(c.args?.IsDaemon));
      const desc = content.match(TASK_DESC)?.[1] ?? started[1];
      if (createdAt >= since && !daemon) {
        const sched = lastToolCalls.find((c) => c.name === 'schedule');
        const timer = Boolean(sched || /^Timer:\\s/i.test(desc));
        const cond = unquote(sched?.args?.TimerCondition) || 'never';
        const durMs = timer ? parseDurationMs(sched, desc) : 0;
        const expiresAt = durMs > 0 && createdAt > 0 ? createdAt + durMs + 5000 : Infinity;
        open.set(started[1], { label: \`Task Description: \${desc}\`, timer, cond, expiresAt });
      }
    }
    for (const m of content.matchAll(TASK_ENDED)) open.delete(m[1] ?? m[2]);
    if (open.size && (step.type === 'SYSTEM_MESSAGE' || step.type === 'USER_INPUT')) {
      for (const m of content.matchAll(MSG_SENDER)) {
        if (open.get(m[1])?.timer) open.delete(m[1]);
      }
      const hasMsg = step.type === 'USER_INPUT' || content.includes('[Message]');
      for (const [tid, entry] of [...open.entries()]) {
        if (!entry.timer) continue;
        if (entry.cond === 'any' && hasMsg) open.delete(tid);
        else if (entry.cond && entry.cond !== 'never' && entry.cond !== 'any') {
          if (content.includes(\`sender=\${entry.cond}\`) || content.includes(\`"\${entry.cond}"\`)) open.delete(tid);
        }
      }
    }
  }
  const now = Date.now();
  for (const [tid, entry] of [...open.entries()]) {
    if (entry.timer && now >= entry.expiresAt) open.delete(tid);
  }
  const last = steps.at(-1);
  const settled = !last || isConversationSettled(steps);
  const lastAt = Date.parse(last?.created_at ?? '') || 0;
  return { settled: settled || lastAt < since, openTasks: [...open.values()].map((e) => e.label) };
}

function isTerminalAbortedStep(step) {
  if (!step) return false;
  const status = String(step.status ?? '').toUpperCase();
  if (status === 'CANCELED' || status === 'CANCELLED') return true;
  if (status !== 'ERROR') return false;
  const text = \`\${step.error ?? ''}\\n\${step.content ?? ''}\`;
  return /permission check failed|user denied permission|tool execution was canceled|cascade.*cancel/i.test(text);
}

function isConversationSettled(steps) {
  const last = steps.at(-1);
  if (!last) return true;
  if (last.type === 'PLANNER_RESPONSE' && !(last.tool_calls?.length) && last.status === 'DONE') {
    return true;
  }
  // Если каскад agy отменён из-за отказа в разрешении (CancelCascadeInvocation), финальный PLANNER_RESPONSE
  // уже не появится: проверяем хвост шагов после последнего PLANNER_RESPONSE.
  const tail = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    if (!s || s.type === 'PLANNER_RESPONSE' || s.type === 'USER_INPUT' || s.type === 'SYSTEM_MESSAGE') break;
    tail.push(s);
  }
  if (!tail.length) return false;
  const anyRunning = tail.some((s) => {
    const st = String(s.status ?? '').toUpperCase();
    return st === 'RUNNING' || st === 'PENDING';
  });
  return !anyRunning && tail.some(isTerminalAbortedStep);
}

function readConversation(brainDir, id) {
  const file = join(brainDir, id, '.system_generated', 'logs', 'transcript_full.jsonl');
  return existsSync(file) ? parseTranscript(readFileSync(file, 'utf8')) : null;
}

export function stepCount(brainDir, id) {
  if (!brainDir || !id) return 0;
  try {
    return readConversation(brainDir, id)?.length ?? 0;
  } catch {
    return 0;
  }
}

function aliveSubagents(brainDir, id) {
  const dir = join(brainDir, id, '.system_generated', 'subagents');
  if (!existsSync(dir)) return [];
  const ids = [];
  for (const name of readdirSync(dir)) {
    try {
      const s = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (s.state === 'SUBAGENT_STATE_ALIVE' && s.conversationId) ids.push(s.conversationId);
    } catch {}
  }
  return ids;
}

export function busyReasons(brainDir, rootId, since = 0) {
  const reasons = [];
  const seen = new Set();
  const visit = (id, isRoot) => {
    if (seen.has(id)) return;
    seen.add(id);
    const steps = readConversation(brainDir, id);
    const label = isRoot ? 'агент' : \`субагент \${id.slice(0, 8)}\`;
    if (!steps) {
      if (!isRoot) reasons.push(\`\${label}: транскрипт ещё не создан\`);
    } else {
      const st = conversationState(steps, since);
      if (!st.settled) reasons.push(\`\${label}: шаг не завершён\`);
      for (const t of st.openTasks) reasons.push(\`\${label}: фоновая задача «\${t.replace(/^Task Description: /, '')}»\`);
    }
    for (const sub of aliveSubagents(brainDir, id)) visit(sub, false);
  };
  visit(rootId, true);
  return reasons;
}

export function rootOf(brainDir, roots, convId) {
  for (const root of roots) {
    const seen = new Set();
    const has = (id) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return aliveSubagents(brainDir, id).some((sub) => sub === convId || has(sub));
    };
    if (root === convId || has(root)) return root;
  }
  return null;
}
`;
