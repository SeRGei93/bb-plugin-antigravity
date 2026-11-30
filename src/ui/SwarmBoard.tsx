import { useEffect, useMemo, useRef, useState } from "react";
import {
  Markdown,
  experimental_useAppPanel,
  experimental_useRpcQuery,
  experimental_useTabVisible,
  useSettings,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
  type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import {
  antigravitySwarmRpcContract,
  swarmMentionPattern,
  type SwarmMember,
  type SwarmMessage,
} from "../contract.js";

const POLL_INTERVAL_MS = 2500;
const RECENT_SWARM_AUTO_OPEN_WINDOW_MS = 2 * 60 * 1000;
const autoOpenedSwarms = new Set<string>();

function SwarmGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="8" cy="3.5" r="2" />
      <circle cx="3.5" cy="12" r="2" />
      <circle cx="12.5" cy="12" r="2" />
      <path d="M6.9 5.2 4.6 10.2M9.1 5.2l2.3 5M5.5 12h5" />
    </svg>
  );
}

function RefreshGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
      <path d="M13.5 3v2.8h-2.8" />
    </svg>
  );
}

function isRecentSwarm(createdAt: string | null): boolean {
  if (!createdAt) return false;
  const parsed = Date.parse(createdAt);
  if (!Number.isFinite(parsed)) return false;
  return Date.now() - parsed <= RECENT_SWARM_AUTO_OPEN_WINDOW_MS;
}

export function useSwarmTabVisible({ threadId }: ExperimentalThreadTabProps): boolean {
  const { values } = useSettings();
  const panel = experimental_useAppPanel();
  const query = experimental_useRpcQuery({
    contract: antigravitySwarmRpcContract,
    method: "getSwarmBoard",
    input: { threadId },
  });

  const hasData = query.data !== undefined;
  const exists = Boolean(query.data?.exists);
  const swarmId = query.data?.swarmId ?? query.data?.providerThreadId ?? null;
  const createdAt = query.data?.createdAt ?? null;
  const autoOpenEnabled = values?.["autoOpenSwarmBoard"] !== false;

  const prevStateRef = useRef<{ threadId: string; exists: boolean } | null>(null);

  useEffect(() => {
    if (!hasData) return;

    const prev = prevStateRef.current;
    const transitionedToLive = prev !== null && prev.threadId === threadId && !prev.exists && exists;
    prevStateRef.current = { threadId, exists };

    if (!exists || !autoOpenEnabled) return;
    const key = `${threadId}:${swarmId ?? "default"}`;
    if (autoOpenedSwarms.has(key)) return;

    if (!transitionedToLive && !isRecentSwarm(createdAt)) {
      return;
    }

    try {
      const opened = panel.openTab({
        tab: { id: "swarm", context: { kind: "thread" }, availability: "fixed" },
      });
      if (opened) {
        autoOpenedSwarms.add(key);
      }
    } catch {
      // игнорируем поверхности без боковой панели
    }
  }, [autoOpenEnabled, createdAt, exists, hasData, panel, swarmId, threadId]);

  return exists;
}

function memberStatusLabel(member: SwarmMember): string {
  if (member.killed) return "остановлен";
  const phase = member.phase.toLowerCase();
  if (phase === "running" || phase === "working") return "активен";
  if (phase === "waiting") return "ожидает";
  if (phase === "idle" || phase === "stopped") return "свободен";
  return phase || "активен";
}

function memberDotClass(member: SwarmMember): string {
  if (member.killed) return "agy-swarm-dot agy-swarm-dot-stopped";
  const phase = member.phase.toLowerCase();
  if (phase === "running" || phase === "working") return "agy-swarm-dot agy-swarm-dot-running";
  if (phase === "waiting") return "agy-swarm-dot agy-swarm-dot-waiting";
  return "agy-swarm-dot";
}

function classifyMessageTag(message: SwarmMessage): { label: string; pillClass: string } | null {
  if (message.kind === "brief") {
    return { label: "задание", pillClass: "agy-pill" };
  }
  if (/\[done\]/i.test(message.text)) {
    return { label: "готово", pillClass: "agy-pill agy-pill-ready" };
  }
  if (/\bblocked\b/i.test(message.text)) {
    return { label: "блокер", pillClass: "agy-pill agy-pill-error" };
  }
  return null;
}

function formatShortTime(time: string | null): string | null {
  if (!time) return null;
  const match = time.match(/(\d{2}:\d{2}:\d{2})/);
  return match ? match[1]! : time;
}

function pluralPosts(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n} сообщение`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} сообщения`;
  return `${n} сообщений`;
}

export function SwarmBoardTab({ threadId }: ExperimentalThreadTabProps) {
  const isVisible = experimental_useTabVisible();
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
  const [newestFirst, setNewestFirst] = useState(false);

  const query = experimental_useRpcQuery({
    contract: antigravitySwarmRpcContract,
    method: "getSwarmBoard",
    input: { threadId },
  });

  const refetchRef = useRef(query.refetch);
  refetchRef.current = query.refetch;

  useEffect(() => {
    setSelectedAgent(null);
  }, [threadId]);

  useEffect(() => {
    if (!isVisible) return;
    void refetchRef.current();
    const timer = window.setInterval(() => {
      void refetchRef.current();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [isVisible, threadId]);

  const data = query.data;
  const activeMembers = useMemo(
    () => (data?.members ?? []).filter((m) => !m.killed),
    [data?.members],
  );

  const visibleMessages = useMemo(() => {
    const raw = data?.messages ?? [];
    const mention = selectedAgent ? swarmMentionPattern(selectedAgent) : null;
    const filtered = mention
      ? raw.filter((msg) => msg.agent === selectedAgent || mention.test(msg.text))
      : raw;
    return newestFirst ? [...filtered].reverse() : filtered;
  }, [data?.messages, selectedAgent, newestFirst]);

  if (query.isLoading && !data) {
    return <div className="agy-swarm-empty">Загрузка доски роя…</div>;
  }

  if (!data || !data.exists) {
    return (
      <div className="agy-swarm-empty">
        <SwarmGlyph className="agy-swarm-icon-lg" />
        <div style={{ fontWeight: 600, color: "var(--ink, var(--foreground))" }}>
          В этом треде нет активного роя
        </div>
        <div style={{ maxWidth: "260px" }}>
          Запустите <code>/swarm</code>, чтобы отслеживать состав агентов, план работ и общую доску сообщений.
        </div>
      </div>
    );
  }

  return (
    <div className="agy-swarm-root">
      <div className="agy-swarm-header">
        <div className="agy-swarm-title-wrap">
          <div className="agy-swarm-title-row">
            <SwarmGlyph className="agy-swarm-icon" />
            <span className="agy-swarm-title">{data.title ?? "Доска роя"}</span>
          </div>
          <div className="agy-swarm-subtitle">
            <span>
              Активно: {activeMembers.length}
              {data.members.length > activeMembers.length ? ` из ${data.members.length}` : ""}
            </span>
            <span>·</span>
            <span>{pluralPosts(data.totalMessages)}</span>
          </div>
        </div>

        <div className="agy-swarm-actions">
          <button
            type="button"
            className="agy-btn agy-btn-sm"
            onClick={() => setNewestFirst((prev) => !prev)}
            title={newestFirst ? "Показать старые сверху" : "Показать новые сверху"}
          >
            {newestFirst ? "Новые ↓" : "Старые ↑"}
          </button>
          <button
            type="button"
            className="agy-btn agy-btn-sm"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
            title="Обновить доску роя"
          >
            <RefreshGlyph className={`agy-swarm-icon-sm ${query.isFetching ? "agy-spin" : ""}`} />
            <span>Обновить</span>
          </button>
        </div>
      </div>

      <div className="agy-swarm-body">
        {data.plan ? (
          <section className="agy-swarm-plan">
            {data.plan.goalTitle ? (
              <div className="agy-swarm-plan-title">{data.plan.goalTitle}</div>
            ) : null}
            {data.plan.goalLine ? (
              <div className="agy-swarm-plan-goal">{data.plan.goalLine}</div>
            ) : null}
            {data.plan.threads.length > 0 ? (
              <div className="agy-swarm-plan-groups">
                {data.plan.threads.map((group) => (
                  <div key={group.id} className="agy-swarm-plan-group">
                    <div style={{ fontWeight: 500 }}>{group.title}</div>
                    {group.goal ? (
                      <div style={{ color: "var(--muted-foreground)", fontSize: "11px" }}>
                        {group.goal}
                      </div>
                    ) : null}
                    {group.tasks.length > 0 ? (
                      <div className="agy-swarm-tags">
                        {group.tasks.map((taskAgent) => (
                          <span
                            key={taskAgent}
                            className="agy-swarm-tag"
                            title={data.plan?.tasks[taskAgent]}
                          >
                            @{taskAgent}
                            {data.plan?.tasks[taskAgent] ? ` · ${data.plan.tasks[taskAgent]}` : ""}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        {data.members.length > 0 ? (
          <section className="agy-swarm-section">
            <div className="agy-swarm-section-head">
              <span>Состав роя</span>
              {selectedAgent ? (
                <button
                  type="button"
                  className="agy-swarm-link"
                  onClick={() => setSelectedAgent(null)}
                >
                  Сбросить фильтр (@{selectedAgent})
                </button>
              ) : null}
            </div>
            <div className="agy-swarm-roster">
              {data.members.map((member) => {
                const isSelected = selectedAgent === member.name;
                return (
                  <button
                    key={member.name}
                    type="button"
                    onClick={() => setSelectedAgent(isSelected ? null : member.name)}
                    className={`agy-swarm-member ${isSelected ? "agy-swarm-member-selected" : ""} ${
                      member.killed ? "agy-swarm-member-killed" : ""
                    }`}
                    title={[
                      `${member.name} (${member.role === "coordinator" ? "координатор" : "агент"})`,
                      `статус: ${memberStatusLabel(member)}`,
                      member.model ? `модель: ${member.model}` : null,
                      member.workspaceMode && member.workspaceMode !== "inherit"
                        ? `воркспейс: ${member.workspaceMode}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  >
                    <span className={memberDotClass(member)} />
                    <span style={{ fontWeight: 500 }}>@{member.name}</span>
                    {member.role === "coordinator" ? (
                      <span className="agy-swarm-tag">коорд</span>
                    ) : null}
                    {member.workspaceMode && member.workspaceMode !== "inherit" ? (
                      <span className="agy-swarm-tag">{member.workspaceMode}</span>
                    ) : null}
                    {member.model ? (
                      <span className="agy-swarm-model">{member.model}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </section>
        ) : null}

        <section className="agy-swarm-section">
          <div className="agy-swarm-section-head">
            <span>Доска сообщений</span>
            {data.truncated ? (
              <span style={{ fontSize: "10.5px" }}>
                Последние {data.messages.length} из {data.totalMessages}
              </span>
            ) : null}
          </div>

          {visibleMessages.length === 0 ? (
            <div className="agy-empty">
              {selectedAgent
                ? `Пока нет сообщений с участием @${selectedAgent}.`
                : "На доске роя пока нет записей."}
            </div>
          ) : (
            <div className="agy-swarm-feed">
              {visibleMessages.map((msg, idx) => {
                const tag = classifyMessageTag(msg);
                const shortTime = formatShortTime(msg.time);
                return (
                  <article key={`${msg.seq}-${msg.agent}-${idx}`} className="agy-swarm-post">
                    <div className="agy-swarm-post-head">
                      <div className="agy-swarm-post-author">
                        <span className="agy-swarm-seq">#{msg.seq}</span>
                        <button
                          type="button"
                          className="agy-swarm-link agy-swarm-author-btn"
                          onClick={() =>
                            setSelectedAgent(selectedAgent === msg.agent ? null : msg.agent)
                          }
                        >
                          @{msg.agent}
                        </button>
                        {tag ? <span className={tag.pillClass}>{tag.label}</span> : null}
                        {msg.channel ? (
                          <span className="agy-swarm-tag">#{msg.channel}</span>
                        ) : null}
                      </div>
                      {shortTime ? <span className="agy-swarm-seq">{shortTime}</span> : null}
                    </div>
                    <div className="agy-swarm-post-body">
                      <Markdown content={msg.text} />
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

export function useSwarmContextSegmentVisible({
  threadId,
}: ExperimentalThreadContextSegmentInput): boolean {
  const query = experimental_useRpcQuery({
    contract: antigravitySwarmRpcContract,
    method: "getSwarmBoard",
    input: { threadId },
  });
  return Boolean(query.data?.exists);
}

export function SwarmContextSummary({ threadId }: ExperimentalThreadContextSegmentProps) {
  const panel = experimental_useAppPanel();
  const query = experimental_useRpcQuery({
    contract: antigravitySwarmRpcContract,
    method: "getSwarmBoard",
    input: { threadId },
  });

  const data = query.data;
  if (!data?.exists) return null;

  const activeCount = data.members.filter((m) => !m.killed).length;

  return (
    <button
      type="button"
      onClick={() => {
        try {
          panel.toggleTab({
            tab: { id: "swarm", context: { kind: "thread" }, availability: "fixed" },
          });
        } catch {}
      }}
      className="agy-swarm-pill"
      title={data.title ? `Открыть доску роя: ${data.title}` : "Открыть доску роя"}
    >
      <SwarmGlyph className="agy-swarm-icon" />
      <span className="agy-swarm-pill-title">{data.title ?? "Рой"}</span>
      <span className="agy-swarm-pill-meta">
        · {activeCount} акт. · {pluralPosts(data.totalMessages)}
      </span>
    </button>
  );
}
