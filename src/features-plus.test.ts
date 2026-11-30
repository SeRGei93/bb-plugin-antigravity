import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBackgroundTaskTracker } from "./background-tasks.js";
import { createAutoCompactionTracker } from "./compaction.js";
import { closeOpenAssistantStream } from "./host.js";
import {
  planAntigravityInstallationRun,
  readAntigravityInstallationStatus,
  sanitizeProbeEnv,
} from "./maintenance.js";
import { createQuotaLimitTracker, parseQuotaNotice } from "./quota-limit.js";
import {
  extractSystemInstructions,
  forkAgyConversation,
  repointBridgeMcpServersInMessage,
  withSystemPrompt,
  type SqliteDatabaseClass,
} from "./runtime/scripts-fork.js";
import { readSwarmBoard } from "./swarm-board.js";

describe("Новые возможности Antigravity (Swarm, Fork, Compact, Quota Retry, Tasks, Maintenance)", () => {
  const tempDirs: string[] = [];
  const makeTmp = () => {
    const dir = mkdtempSync(join(tmpdir(), "bb-agy-plus-feat-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("читает доску роя (/swarm): план координатора, ростер участников и хвост сообщений board.jsonl", () => {
    const appDataDir = makeTmp();
    const convId = "4a64e6a1-00ed-4e6c-9854-47109fa7c266";
    const swarmDir = join(appDataDir, "brain", convId, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });

    writeFileSync(
      join(swarmDir, "swarm.json"),
      JSON.stringify({ swarm_id: convId, created_at: "2026-11-30T11:20:00Z" }),
      "utf8",
    );
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Миграция биллинга",
        members: {
          "db-worker": {
            role: "worker",
            phase: "RUNNING",
            applied_model: "gemini-4-neon",
            workspace_mode: "share",
            killed: false,
            last_read_seq: 2,
          },
          coordinator: {
            role: "coordinator",
            phase: "WAITING",
            model: "gemini-4-carbon",
            killed: false,
            last_read_seq: 3,
          },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: { title: "Разделить монолит биллинга", line: "Вынести проводки и чеки в изолированные модули" },
        tasks: { "db-worker": "Схема таблиц и индексы" },
        threads: [{ id: "g1", title: "База данных", goal: "DDL и миграции", tasks: ["db-worker"] }],
      }),
      "utf8",
    );
    writeFileSync(
      join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({ seq: 1, agent: "coordinator", kind: "brief", text: "@db-worker подготовь схему", time: "15:10:01" }),
        JSON.stringify({ seq: 2, agent: "db-worker", text: "[done] Миграции готовы", channel: "ddl", time: "15:12:44" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const snapshot = readSwarmBoard(convId, { appDataDir });
    expect(snapshot.exists).toBe(true);
    expect(snapshot.title).toBe("Миграция биллинга");
    expect(snapshot.members.map((m) => m.name)).toEqual(["coordinator", "db-worker"]);
    expect(snapshot.plan?.goalTitle).toBe("Разделить монолит биллинга");
    expect(snapshot.totalMessages).toBe(2);
    expect(snapshot.messages[1]?.channel).toBe("ddl");
  });

  it("клонирует SQLite-сессию Antigravity (VACUUM INTO + побайтовая замена UUID и копирование brain/)", async () => {
    const sqlite = (await import("node:sqlite")) as unknown as { DatabaseSync: SqliteDatabaseClass };
    const appDataDir = makeTmp();
    const sourceId = "11111111-2222-4333-8444-555555555555";
    const trajId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const newId = "99999999-8888-4777-8666-444444444444";

    mkdirSync(join(appDataDir, "conversations"), { recursive: true });
    mkdirSync(join(appDataDir, "brain", sourceId), { recursive: true });
    writeFileSync(join(appDataDir, "brain", sourceId, "notes.md"), "# План", "utf8");

    const db = new sqlite.DatabaseSync(join(appDataDir, "conversations", `${sourceId}.db`));
    db.exec("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT, payload BLOB)");
    const blob = Buffer.from(`prefix:${sourceId}:mid:${trajId}:end`, "utf8");
    db.prepare("INSERT INTO trajectory_meta VALUES (?, ?, ?)").run(sourceId, trajId, blob);
    db.close();

    const forked = forkAgyConversation(appDataDir, sourceId, sqlite.DatabaseSync, newId);
    expect(forked).toBe(newId);
    expect(readFileSync(join(appDataDir, "brain", newId, "notes.md"), "utf8")).toBe("# План");

    const forkedDb = new sqlite.DatabaseSync(join(appDataDir, "conversations", `${newId}.db`));
    const rows = forkedDb.prepare("SELECT cascade_id, trajectory_id, payload FROM trajectory_meta").all();
    forkedDb.close();

    expect(rows[0]?.["cascade_id"]).toBe(newId);
    expect(rows[0]?.["trajectory_id"]).not.toBe(trajId);
    const payloadStr = Buffer.from(rows[0]?.["payload"] as Uint8Array).toString("utf8");
    expect(payloadStr).toContain(newId);
    expect(payloadStr).not.toContain(sourceId);
    expect(payloadStr).not.toContain(trajId);
    expect(payloadStr.length).toBe(blob.length);
  });

  it("извлекает <system_instructions>, кладёт в systemPrompt.append и перепривязывает удалённый путь bb-bridge", () => {
    const promptBlock = "<system_instructions>\nПравила треда BB\n</system_instructions>\n";
    expect(extractSystemInstructions(promptBlock)).toBe("Правила треда BB");
    expect(withSystemPrompt({ foo: 1 }, "Правила треда BB")).toEqual({
      foo: 1,
      antigravity: { systemPrompt: { append: "Правила треда BB" } },
    });

    const digest = "a".repeat(64);
    const stableCopy = `/data/host-cache/${digest}/host.js`;
    const deletedArtifact = `/old-cache/${digest}/host.js`;
    const rewritten = repointBridgeMcpServersInMessage(
      {
        method: "session/resume",
        params: {
          mcpServers: [{ name: "bb-bridge", args: ["--mcp", deletedArtifact] }],
        },
      },
      stableCopy,
      (p) => p === stableCopy,
    );
    expect(((rewritten["params"] as Record<string, unknown>)["mcpServers"] as Array<{ args: string[] }>)[0]?.args).toEqual([
      "--mcp",
      stableCopy,
    ]);
  });

  it("отслеживает авто-компакцию в transcript.jsonl и проверяет ручной /compact", () => {
    const appDataDir = makeTmp();
    const convId = "22222222-3333-4444-8555-666666666666";
    const logsDir = join(appDataDir, "brain", convId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const transcript = join(logsDir, "transcript.jsonl");
    writeFileSync(transcript, "", "utf8");

    const tracker = createAutoCompactionTracker();
    tracker.handleInboundRequest(
      { method: "thread/start", params: { threadId: "thr_c1", providerThreadId: convId } },
      appDataDir,
    );

    appendFileSync(
      transcript,
      `${JSON.stringify({
        type: "CHECKPOINT",
        status: "DONE",
        step_index: 12,
        input_tokens: 140_000,
        cache_read_tokens: 45_200,
        output_tokens: 18_400,
      })}\n`,
      "utf8",
    );

    const deltaMsg: Record<string, unknown> = {
      method: "thread/delta",
      params: {
        threadId: "thr_c1",
        deltas: [{ kind: "contextWindow", used: 24_100 }],
      },
    };
    expect(tracker.processStdoutMessage(deltaMsg)).toBe(true);
    const deltas = (deltaMsg["params"] as { deltas: Array<Record<string, unknown>> }).deltas;
    expect(deltas.some((d) => d["kind"] === "context.compacted")).toBe(true);
    const closeDelta = deltas.find((d) => d["kind"] === "item.close");
    expect((closeDelta?.["presentation"] as Record<string, unknown>)?.["detail"]).toBe(
      "185k → 24.1k токенов",
    );
    tracker.dispose();
  });

  it("переводит уведомление agy об исчерпании квоты в ошибку 429 с resetsAtMs для Provider Retry", () => {
    const fixedNow = 1_700_000_000_000;
    const notice = parseQuotaNotice("⚠ Individual quota reached. Resets in 2h 30m.", fixedNow);
    expect(notice?.resetsAtMs).toBe(fixedNow + (2 * 3600 + 30 * 60) * 1000);

    const quota = createQuotaLimitTracker({ now: () => fixedNow });
    const blocked = quota.processDeltas("thr_q1", [
      { kind: "item.textDelta", channel: "agentMessage", text: "⚠ Individual quota reached. Resets in 1h." },
      { kind: "item.textClose", channel: "agentMessage" },
      { kind: "turn.boundary", status: "completed" },
    ]);
    expect(blocked).toHaveLength(5);
    expect(blocked[2]).toMatchObject({
      kind: "provider.rateLimits",
      rateLimits: { providerId: "antigravity", status: "blocked" },
    });
    expect(blocked[3]).toMatchObject({
      kind: "provider.error",
      errorInfo: { category: "rate-limit", httpStatusCode: 429 },
    });
    expect(blocked[4]).toMatchObject({ kind: "turn.boundary", status: "failed" });

    // Следующий успешный ход снимает блокировку окна
    const allowed = quota.processDeltas("thr_q1", [
      { kind: "item.textDelta", channel: "agentMessage", text: "Готово!" },
      { kind: "item.textClose", channel: "agentMessage" },
      { kind: "turn.boundary", status: "completed" },
    ]);
    expect(allowed[2]).toMatchObject({
      kind: "provider.rateLimits",
      rateLimits: { status: "allowed" },
    });
  });

  it("закрывает незавершённый поток agentMessage перед turn/steer и отслеживает баннеры фоновых задач", () => {
    const openStreams = new Set<string>();
    const deltas = closeOpenAssistantStream(
      "thr_s1",
      [
        { kind: "item.textDelta", channel: "agentMessage", text: "Начинаю" },
        { kind: "input.accepted" },
      ],
      openStreams,
    );
    expect(deltas).toHaveLength(3);
    expect(deltas[1]).toMatchObject({ kind: "item.textClose", channel: "agentMessage" });

    const root = makeTmp();
    const bg = createBackgroundTaskTracker({
      persistPath: join(root, "bg-tasks.json"),
      pollIntervalMs: 0,
    });
    bg.recordToolEvent({
      toolCallId: "tc_bg_1",
      name: "run_command",
      status: "completed",
      rawInput: { CommandLine: "npm run dev", toolSummary: "Запуск dev-сервера" },
      content: "Tool is running as a background task with task id: task_dev_1\nTask Description: dev server",
    });

    const msg: Record<string, unknown> = {
      method: "thread/delta",
      params: {
        threadId: "thr_bg",
        deltas: [{ kind: "item.close", key: { providerItemId: "tc_bg_1" }, status: "completed" }],
      },
    };
    expect(bg.processStdoutMessage(msg)).toBe(true);
    const outDeltas = (msg["params"] as { deltas: Array<Record<string, unknown>> }).deltas;
    expect(outDeltas[1]).toMatchObject({
      kind: "item.open",
      item: { type: "backgroundTask", familyId: "task_dev_1", description: "Запуск dev-сервера" },
    });
    expect(bg.getActiveTasks("thr_bg")).toHaveLength(1);
    bg.dispose();
  });

  it("проверяет статус установки/обновления agy по манифесту и очищает ELECTRON_RUN_AS_NODE", async () => {
    expect(sanitizeProbeEnv({ PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" })).toEqual({
      PATH: "/usr/bin",
    });

    const status = await readAntigravityInstallationStatus({
      platform: "darwin",
      arch: "arm64",
      checkUpdates: true,
      resolveExecutable: async () => "/usr/local/bin/agy",
      execFile: (async () => ({ stdout: "agy 1.5.14\n", stderr: "", exitCode: 0 })) as never,
      fetch: (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith("/install.sh")) {
          return new Response('DOWNLOAD_BASE_URL="https://dl.antigravity.google/releases"\n', { status: 200 });
        }
        return new Response(JSON.stringify({ version: "1.5.20" }), { status: 200 });
      }) as typeof globalThis.fetch,
    });

    expect(status.installed).toBe(true);
    expect(status.currentVersion).toBe("1.5.14");
    expect(status.latestVersion).toBe("1.5.20");
    expect(status.needsUpdate).toBe(true);
    expect(status.installAction).toEqual({ kind: "update", label: "Update", command: "agy update" });

    const plan = await planAntigravityInstallationRun("update", {
      resolveExecutable: async () => "/usr/local/bin/agy",
      execFile: (async () => ({ stdout: "agy 1.5.14\n", stderr: "", exitCode: 0 })) as never,
    });
    expect(plan.available).toBe(true);
    if (plan.available) {
      expect(plan.command.displayCommand).toBe("agy update");
    }
  });
});
