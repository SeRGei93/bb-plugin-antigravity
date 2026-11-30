// Клонирование SQLite-сессий Antigravity (session/fork), хранилище системных инструкций BB
// и защита путей MCP-сервера bb-bridge при перезагрузке плагина.

import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PENDING_DIR_NAME = "pending";
const PENDING_MAX_AGE_MS = 60 * 60 * 1000;
const HOST_ARTIFACT_DIGEST_RE = /^[a-f0-9]{64}$/u;
const INSTRUCTIONS_OPEN = "<system_instructions>";
const INSTRUCTIONS_CLOSE = "</system_instructions>";

export interface SqliteStatement {
  all(...params: unknown[]): Record<string, unknown>[];
  run(...params: unknown[]): unknown;
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export type SqliteDatabaseClass = new (
  path: string,
  options?: Record<string, unknown>,
) => SqliteDatabase;

export function resolveAgyProfile(
  agyArgs: readonly string[],
  home = homedir(),
): { geminiDir: string; appDataDir: string } {
  const flag = (...names: string[]): string | undefined => {
    for (let i = 0; i < agyArgs.length; i += 1) {
      const arg = agyArgs[i]!;
      for (const name of names) {
        if (arg === name) return agyArgs[i + 1];
        if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
      }
    }
    return undefined;
  };
  const gemini = flag("--gemini-dir", "--gemini_dir") ?? ".gemini";
  const geminiDir = isAbsolute(gemini) ? normalize(gemini) : join(home, gemini);
  const appData = flag("--app-data-dir", "--app_data_dir") ?? "antigravity-cli";
  const appDataDir = isAbsolute(appData) ? normalize(appData) : join(geminiDir, appData);
  return { geminiDir, appDataDir };
}

export function resolveAgyAppDataDir(agyArgs: readonly string[], home?: string): string {
  return resolveAgyProfile(agyArgs, home).appDataDir;
}

function replaceBytes(value: Uint8Array, pairs: Array<[Buffer, Buffer]>): Buffer | undefined {
  const view = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  let copy: Buffer | undefined;
  for (const [from, to] of pairs) {
    let at = (copy ?? view).indexOf(from);
    if (at === -1) continue;
    copy ??= Buffer.from(view);
    while (at !== -1) {
      copy.set(to, at);
      at = copy.indexOf(from, at + to.length);
    }
  }
  return copy;
}

function rewriteIds(db: SqliteDatabase, ids: Map<string, string>): void {
  const pairs = [...ids].map(([from, to]) => [Buffer.from(from), Buffer.from(to)] as [Buffer, Buffer]);
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => String(row["name"]));
  for (const table of tables) {
    const columns = db
      .prepare(`PRAGMA table_info(${quote(table)})`)
      .all()
      .map((row) => String(row["name"]));
    for (const row of db.prepare(`SELECT rowid AS __rowid, * FROM ${quote(table)}`).all()) {
      for (const column of columns) {
        const value = row[column];
        let next: Buffer | string | undefined;
        if (value instanceof Uint8Array) {
          next = replaceBytes(value, pairs);
        } else if (typeof value === "string") {
          let text = value;
          for (const [from, to] of ids) text = text.split(from).join(to);
          if (text !== value) next = text;
        }
        if (next !== undefined) {
          db.prepare(`UPDATE ${quote(table)} SET ${quote(column)} = ? WHERE rowid = ?`).run(
            next,
            row["__rowid"],
          );
        }
      }
    }
  }
}

export function forkAgyConversation(
  appDataDir: string,
  sourceId: string,
  Database: SqliteDatabaseClass,
  newId: string = randomUUID(),
  log: (message: string) => void = () => {},
): string {
  if (!UUID_PATTERN.test(sourceId)) {
    throw new Error(`Некорректный идентификатор сессии Antigravity: ${sourceId}`);
  }
  const conversations = join(appDataDir, "conversations");
  const sourcePath = join(conversations, `${sourceId}.db`);
  if (!existsSync(sourcePath)) {
    throw new Error(`Сессия Antigravity не найдена: ${sourceId}`);
  }
  const targetPath = join(conversations, `${newId}.db`);
  const brainTarget = join(appDataDir, "brain", newId);
  try {
    const source = new Database(sourcePath);
    try {
      source.prepare("VACUUM INTO ?").run(targetPath);
    } finally {
      source.close();
    }
    const target = new Database(targetPath);
    try {
      target.exec("PRAGMA journal_mode = WAL");
      const ids = new Map<string, string>([[sourceId, newId]]);
      for (const row of target.prepare("SELECT trajectory_id FROM trajectory_meta").all()) {
        const trajectoryId = row["trajectory_id"];
        if (typeof trajectoryId === "string" && UUID_PATTERN.test(trajectoryId)) {
          ids.set(trajectoryId, randomUUID());
        }
      }
      target.exec("BEGIN");
      try {
        rewriteIds(target, ids);
        target.exec("COMMIT");
      } catch (error) {
        target.exec("ROLLBACK");
        throw error;
      }
    } finally {
      target.close();
    }
  } catch (error) {
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${targetPath}${suffix}`, { force: true });
    }
    throw error;
  }

  const brainSource = join(appDataDir, "brain", sourceId);
  try {
    if (existsSync(brainSource)) {
      cpSync(brainSource, brainTarget, { recursive: true });
    }
  } catch (error) {
    log(`не удалось скопировать каталог brain для форка: ${error instanceof Error ? error.message : String(error)}`);
  }

  const annotation = join(appDataDir, "annotations", `${sourceId}.pbtxt`);
  try {
    if (existsSync(annotation)) {
      mkdirSync(join(appDataDir, "annotations"), { recursive: true });
      copyFileSync(annotation, join(appDataDir, "annotations", `${newId}.pbtxt`));
    }
  } catch (error) {
    log(`не удалось скопировать аннотацию заголовка для форка: ${error instanceof Error ? error.message : String(error)}`);
  }

  return newId;
}

export function extractSystemInstructions(text: unknown): string | undefined {
  if (typeof text !== "string" || !text.startsWith(INSTRUCTIONS_OPEN)) return undefined;
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(INSTRUCTIONS_CLOSE)) return undefined;
  const inner = trimmed.slice(INSTRUCTIONS_OPEN.length, trimmed.length - INSTRUCTIONS_CLOSE.length);
  const instructions = inner.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  return instructions.trim() ? instructions : undefined;
}

export function withSystemPrompt(
  meta: unknown,
  instructions: string,
): Record<string, unknown> {
  const base =
    meta && typeof meta === "object" && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)
      : {};
  const antigravity =
    base["antigravity"] && typeof base["antigravity"] === "object" && !Array.isArray(base["antigravity"])
      ? (base["antigravity"] as Record<string, unknown>)
      : {};
  const existingPrompt =
    antigravity["systemPrompt"] && typeof antigravity["systemPrompt"] === "object" && !Array.isArray(antigravity["systemPrompt"])
      ? (antigravity["systemPrompt"] as Record<string, unknown>)
      : {};
  if (existingPrompt["append"] !== undefined) return base;
  return {
    ...base,
    antigravity: {
      ...antigravity,
      systemPrompt: {
        ...existingPrompt,
        append: instructions,
      },
    },
  };
}

export function isSafeStateId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

export function writePendingInstructions(
  stateDir: string | undefined,
  threadId: string,
  instructions: string,
): boolean {
  if (!stateDir || !isSafeStateId(threadId) || !instructions.trim()) return false;
  const pendingDir = join(stateDir, PENDING_DIR_NAME);
  const file = join(pendingDir, `${threadId}.json`);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
    writeFileSync(temp, `${JSON.stringify({ version: 1, instructions })}\n`, { mode: 0o600 });
    renameSync(temp, file);
    return true;
  } catch {
    try {
      unlinkSync(temp);
    } catch {}
    return false;
  }
}

export function clearPendingInstructions(stateDir: string | undefined, threadId: unknown): void {
  if (!stateDir || !isSafeStateId(threadId)) return;
  try {
    rmSync(join(stateDir, PENDING_DIR_NAME, `${threadId}.json`), { force: true });
  } catch {}
}

export function consumePendingInstructions(
  stateDir: string | undefined,
  threadId: unknown,
): string | undefined {
  if (!stateDir || !isSafeStateId(threadId)) return undefined;
  const file = join(stateDir, PENDING_DIR_NAME, `${threadId}.json`);
  let instructions: string | undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: number; instructions?: unknown };
    if (parsed?.version === 1 && typeof parsed.instructions === "string" && parsed.instructions.trim()) {
      instructions = parsed.instructions;
    }
  } catch {}
  try {
    rmSync(file, { force: true });
  } catch {}
  return instructions;
}

export function pruneInstructionStore(
  dir: string,
  appDataDir: string,
  now = Date.now(),
  minAgeMs = 24 * 60 * 60 * 1000,
): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  const conversationsDir = join(appDataDir, "conversations");
  for (const name of names) {
    const sessionId = name.endsWith(".json") ? name.slice(0, -5) : undefined;
    if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) continue;
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs < minAgeMs) continue;
      if (existsSync(join(conversationsDir, `${sessionId}.db`))) continue;
      const record = JSON.parse(readFileSync(file, "utf8")) as { version?: number; appDataDir?: string };
      if (record?.version !== 1 || record.appDataDir !== appDataDir) continue;
      rmSync(file, { force: true });
      removed.push(sessionId);
    } catch {}
  }
  const pendingDir = join(dir, PENDING_DIR_NAME);
  try {
    for (const name of readdirSync(pendingDir)) {
      if (!name.endsWith(".json")) continue;
      const file = join(pendingDir, name);
      try {
        if (now - statSync(file).mtimeMs >= PENDING_MAX_AGE_MS) {
          rmSync(file, { force: true });
        }
      } catch {}
    }
  } catch {}
  return removed;
}

export function repointBridgeMcpServersInMessage(
  msg: Record<string, unknown>,
  stableHostFile: string | undefined,
  exists: (path: string) => boolean = existsSync,
): Record<string, unknown> {
  if (!stableHostFile || !exists(stableHostFile)) return msg;
  const digest = basename(dirname(stableHostFile));
  if (!HOST_ARTIFACT_DIGEST_RE.test(digest)) return msg;
  const params = msg["params"];
  if (!params || typeof params !== "object" || Array.isArray(params)) return msg;
  const servers = (params as Record<string, unknown>)["mcpServers"];
  if (!Array.isArray(servers)) return msg;

  let changed = false;
  const nextServers = servers.map((srv) => {
    if (!srv || typeof srv !== "object" || Array.isArray(srv)) return srv;
    const s = srv as Record<string, unknown>;
    if (s["name"] !== "bb-bridge" || !Array.isArray(s["args"])) return srv;
    const nextArgs = s["args"].map((arg: unknown) => {
      if (
        typeof arg !== "string" ||
        arg === stableHostFile ||
        !isAbsolute(arg) ||
        basename(arg) !== basename(stableHostFile) ||
        basename(dirname(arg)) !== digest ||
        exists(arg)
      ) {
        return arg;
      }
      changed = true;
      return stableHostFile;
    });
    return changed ? { ...s, args: nextArgs } : srv;
  });

  if (!changed) return msg;
  return {
    ...msg,
    params: {
      ...(params as Record<string, unknown>),
      mcpServers: nextServers,
    },
  };
}

export const FORK_MJS = `// Встроенный модуль форка сессий (SQLite VACUUM INTO), хранилища инструкций BB и защиты bb-bridge MCP.
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'node:path';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PENDING_DIR_NAME = 'pending';
const PENDING_MAX_AGE_MS = 60 * 60 * 1000;
const HOST_ARTIFACT_DIGEST_RE = /^[a-f0-9]{64}$/u;
const INSTRUCTIONS_OPEN = '<system_instructions>';
const INSTRUCTIONS_CLOSE = '</system_instructions>';

export function resolveAgyProfile(agyArgs = [], home = homedir()) {
  const flag = (...names) => {
    for (let i = 0; i < agyArgs.length; i += 1) {
      const arg = String(agyArgs[i] ?? '');
      for (const name of names) {
        if (arg === name) return agyArgs[i + 1];
        if (arg.startsWith(\`\${name}=\`)) return arg.slice(name.length + 1);
      }
    }
    return undefined;
  };
  const gemini = flag('--gemini-dir', '--gemini_dir') ?? '.gemini';
  const geminiDir = isAbsolute(gemini) ? normalize(gemini) : join(home, gemini);
  const appData = flag('--app-data-dir', '--app_data_dir') ?? 'antigravity-cli';
  const appDataDir = isAbsolute(appData) ? normalize(appData) : join(geminiDir, appData);
  return { geminiDir, appDataDir };
}

export function resolveAgyAppDataDir(agyArgs = [], home = homedir()) {
  return resolveAgyProfile(agyArgs, home).appDataDir;
}

function replaceBytes(value, pairs) {
  const view = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  let copy;
  for (const [from, to] of pairs) {
    let at = (copy ?? view).indexOf(from);
    if (at === -1) continue;
    copy ??= Buffer.from(view);
    while (at !== -1) {
      copy.set(to, at);
      at = copy.indexOf(from, at + to.length);
    }
  }
  return copy;
}

function rewriteIds(db, ids) {
  const pairs = [...ids].map(([from, to]) => [Buffer.from(from), Buffer.from(to)]);
  const quote = (name) => \`"\${String(name).replace(/"/g, '""')}"\`;
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => String(row.name));
  for (const table of tables) {
    const columns = db
      .prepare(\`PRAGMA table_info(\${quote(table)})\`)
      .all()
      .map((row) => String(row.name));
    for (const row of db.prepare(\`SELECT rowid AS __rowid, * FROM \${quote(table)}\`).all()) {
      for (const column of columns) {
        const value = row[column];
        let next;
        if (value instanceof Uint8Array) {
          next = replaceBytes(value, pairs);
        } else if (typeof value === 'string') {
          let text = value;
          for (const [from, to] of ids) text = text.split(from).join(to);
          if (text !== value) next = text;
        }
        if (next !== undefined) {
          db.prepare(\`UPDATE \${quote(table)} SET \${quote(column)} = ? WHERE rowid = ?\`).run(next, row.__rowid);
        }
      }
    }
  }
}

export function forkAgyConversation(appDataDir, sourceId, Database, newId = randomUUID(), log = () => {}) {
  if (!UUID_PATTERN.test(String(sourceId ?? ''))) {
    throw new Error(\`Некорректный идентификатор сессии Antigravity: \${sourceId}\`);
  }
  const conversations = join(appDataDir, 'conversations');
  const sourcePath = join(conversations, \`\${sourceId}.db\`);
  if (!existsSync(sourcePath)) {
    throw new Error(\`Сессия Antigravity не найдена: \${sourceId}\`);
  }
  const targetPath = join(conversations, \`\${newId}.db\`);
  const brainTarget = join(appDataDir, 'brain', newId);
  try {
    const source = new Database(sourcePath);
    try {
      source.prepare('VACUUM INTO ?').run(targetPath);
    } finally {
      source.close();
    }
    const target = new Database(targetPath);
    try {
      target.exec('PRAGMA journal_mode = WAL');
      const ids = new Map([[sourceId, newId]]);
      for (const row of target.prepare('SELECT trajectory_id FROM trajectory_meta').all()) {
        const trajectoryId = row.trajectory_id;
        if (typeof trajectoryId === 'string' && UUID_PATTERN.test(trajectoryId)) {
          ids.set(trajectoryId, randomUUID());
        }
      }
      target.exec('BEGIN');
      try {
        rewriteIds(target, ids);
        target.exec('COMMIT');
      } catch (err) {
        target.exec('ROLLBACK');
        throw err;
      }
    } finally {
      target.close();
    }
  } catch (err) {
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(\`\${targetPath}\${suffix}\`, { force: true });
    }
    throw err;
  }

  const brainSource = join(appDataDir, 'brain', sourceId);
  try {
    if (existsSync(brainSource)) {
      cpSync(brainSource, brainTarget, { recursive: true });
    }
  } catch (err) {
    log(\`не удалось скопировать brain для форка: \${err?.message ?? err}\`);
  }

  const annotation = join(appDataDir, 'annotations', \`\${sourceId}.pbtxt\`);
  try {
    if (existsSync(annotation)) {
      mkdirSync(join(appDataDir, 'annotations'), { recursive: true });
      copyFileSync(annotation, join(appDataDir, 'annotations', \`\${newId}.pbtxt\`));
    }
  } catch (err) {
    log(\`не удалось скопировать аннотацию для форка: \${err?.message ?? err}\`);
  }

  return newId;
}

export async function loadNodeSqlite() {
  try {
    const sqlite = await import('node:sqlite');
    return sqlite.DatabaseSync;
  } catch {
    return undefined;
  }
}

export function extractSystemInstructions(text) {
  if (typeof text !== 'string' || !text.startsWith(INSTRUCTIONS_OPEN)) return undefined;
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(INSTRUCTIONS_CLOSE)) return undefined;
  const inner = trimmed.slice(INSTRUCTIONS_OPEN.length, trimmed.length - INSTRUCTIONS_CLOSE.length);
  const instructions = inner.replace(/^\\r?\\n/, '').replace(/\\r?\\n$/, '');
  return instructions.trim() ? instructions : undefined;
}

export function withSystemPrompt(meta, instructions) {
  const base = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
  const antigravity =
    base.antigravity && typeof base.antigravity === 'object' && !Array.isArray(base.antigravity)
      ? base.antigravity
      : {};
  if (antigravity.systemPrompt?.append !== undefined) return base;
  return {
    ...base,
    antigravity: {
      ...antigravity,
      systemPrompt: { ...(antigravity.systemPrompt ?? {}), append: instructions },
    },
  };
}

export function createInstructionStore(dir, appDataDir, log = () => {}) {
  const memory = new Map();
  const fileFor = (sid) => (dir && SESSION_ID_PATTERN.test(String(sid ?? '')) ? join(dir, \`\${sid}.json\`) : undefined);
  return {
    get(sid) {
      if (memory.has(sid)) return memory.get(sid);
      const file = fileFor(sid);
      if (!file) return undefined;
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed?.version === 1 && typeof parsed.instructions === 'string') {
          memory.set(sid, parsed.instructions);
          return parsed.instructions;
        }
      } catch {}
      return undefined;
    },
    set(sid, instructions) {
      memory.set(sid, instructions);
      const file = fileFor(sid);
      if (!file || !dir) return;
      const temp = \`\${file}.\${process.pid}.tmp\`;
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(temp, \`\${JSON.stringify({ version: 1, instructions, appDataDir })}\\n\`, { mode: 0o600 });
        renameSync(temp, file);
      } catch (err) {
        try { unlinkSync(temp); } catch {}
        log(\`не удалось сохранить системные инструкции для \${sid}: \${err?.message ?? err}\`);
      }
    },
  };
}

export function consumePendingInstructions(dir, threadId) {
  if (!dir || !SESSION_ID_PATTERN.test(String(threadId ?? ''))) return undefined;
  const file = join(dir, PENDING_DIR_NAME, \`\${threadId}.json\`);
  let instructions;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed?.version === 1 && typeof parsed.instructions === 'string' && parsed.instructions.trim()) {
      instructions = parsed.instructions;
    }
  } catch {}
  try { rmSync(file, { force: true }); } catch {}
  return instructions;
}

export function pruneInstructionStore(dir, appDataDir, now = Date.now(), minAgeMs = 24 * 60 * 60 * 1000) {
  if (!dir) return;
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  const conversationsDir = join(appDataDir, 'conversations');
  for (const name of names) {
    const sid = name.endsWith('.json') ? name.slice(0, -5) : undefined;
    if (!sid || !SESSION_ID_PATTERN.test(sid)) continue;
    const file = join(dir, name);
    try {
      if (now - statSync(file).mtimeMs < minAgeMs) continue;
      if (existsSync(join(conversationsDir, \`\${sid}.db\`))) continue;
      const record = JSON.parse(readFileSync(file, 'utf8'));
      if (record?.version !== 1 || record.appDataDir !== appDataDir) continue;
      rmSync(file, { force: true });
    } catch {}
  }
  const pendingDir = join(dir, PENDING_DIR_NAME);
  try {
    for (const name of readdirSync(pendingDir)) {
      if (!name.endsWith('.json')) continue;
      const file = join(pendingDir, name);
      try {
        if (now - statSync(file).mtimeMs >= PENDING_MAX_AGE_MS) rmSync(file, { force: true });
      } catch {}
    }
  } catch {}
}

export function repointBridgeMcpServers(msg, stableHostFile) {
  if (!stableHostFile || !existsSync(stableHostFile)) return msg;
  const digest = basename(dirname(stableHostFile));
  if (!HOST_ARTIFACT_DIGEST_RE.test(digest)) return msg;
  const servers = msg?.params?.mcpServers;
  if (!Array.isArray(servers)) return msg;
  let changed = false;
  const nextServers = servers.map((srv) => {
    if (!srv || typeof srv !== 'object' || srv.name !== 'bb-bridge' || !Array.isArray(srv.args)) return srv;
    const nextArgs = srv.args.map((arg) => {
      if (
        typeof arg !== 'string' ||
        arg === stableHostFile ||
        !isAbsolute(arg) ||
        basename(arg) !== basename(stableHostFile) ||
        basename(dirname(arg)) !== digest ||
        existsSync(arg)
      ) {
        return arg;
      }
      changed = true;
      return stableHostFile;
    });
    return changed ? { ...srv, args: nextArgs } : srv;
  });
  return changed ? { ...msg, params: { ...msg.params, mcpServers: nextServers } } : msg;
}
`;
