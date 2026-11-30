import "./src/app.css";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_copyToClipboard as copyToClipboard,
  useBbNavigate,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import {
  POOL_REALTIME_CHANNEL,
  type AdminPooledAccount,
  type antigravityAdminRpcContract,
} from "./src/pool/admin-rpc-contract.js";
import { AccountCard } from "./src/ui/AccountCard.js";
import {
  SwarmBoardTab,
  SwarmContextSummary,
  useSwarmContextSegmentVisible,
  useSwarmTabVisible,
} from "./src/ui/SwarmBoard.js";

interface ActiveOAuthFlow {
  sessionId: string;
  authorizeUrl: string;
  reloginAccountId?: string;
  targetLabel: string;
}

function AntigravityPoolSettingsSection() {
  const rpc = useRpc<typeof antigravityAdminRpcContract>();
  const navigate = useBbNavigate();
  const connState = useRealtimeConnectionState();

  const [accounts, setAccounts] = useState<AdminPooledAccount[]>([]);
  const [serverRelayEnabled, setServerRelayEnabled] = useState(true);
  const [poolRoutingEnabled, setPoolRoutingEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [showAddForm, setShowAddForm] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [newPriority, setNewPriority] = useState("20");
  const [oauthFlow, setOauthFlow] = useState<ActiveOAuthFlow | null>(null);
  const [callbackInput, setCallbackInput] = useState("");

  const loadState = useCallback(
    async (refresh = false) => {
      try {
        if (refresh) setBusyId("all");
        const res = await rpc.call("pool.getState", { refresh });
        setAccounts(res.accounts);
        setServerRelayEnabled(res.serverRelayEnabled);
        setPoolRoutingEnabled(res.poolRoutingEnabled);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
        if (refresh) setBusyId(null);
      }
    },
    [rpc],
  );

  useEffect(() => {
    void loadState(false);
  }, [loadState]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useRealtime(POOL_REALTIME_CHANNEL, () => {
    void loadState(false);
  });

  useEffect(() => {
    if (connState === "connected") {
      void loadState(false);
    }
  }, [connState, loadState]);

  const startOAuth = async (opts?: { reloginAccount?: AdminPooledAccount }) => {
    setError(null);
    setNotice(null);
    setBusyId(opts?.reloginAccount?.id ?? "oauth");
    try {
      const parsedPrio = Number.parseInt(newPriority, 10);
      const res = await rpc.call("pool.startOAuth", {
        ...(opts?.reloginAccount
          ? { reloginAccountId: opts.reloginAccount.id, label: opts.reloginAccount.label }
          : {
              ...(newLabel.trim() ? { label: newLabel.trim() } : {}),
              ...(Number.isFinite(parsedPrio) && parsedPrio >= 1 ? { priority: parsedPrio } : {}),
            }),
      });
      setOauthFlow({
        sessionId: res.sessionId,
        authorizeUrl: res.authorizeUrl,
        reloginAccountId: opts?.reloginAccount?.id,
        targetLabel: opts?.reloginAccount?.label ?? (newLabel.trim() || "Новый аккаунт"),
      });
      setCallbackInput("");
      navigate.openUrl(res.authorizeUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const completeOAuth = async () => {
    if (!oauthFlow || !callbackInput.trim()) return;
    setError(null);
    setBusyId("oauth");
    try {
      const res = await rpc.call("pool.completeOAuth", {
        sessionId: oauthFlow.sessionId,
        codeOrCallbackUrl: callbackInput.trim(),
      });
      setAccounts(res.accounts);
      setOauthFlow(null);
      setShowAddForm(false);
      setCallbackInput("");
      setNewLabel("");
      setNewPriority(String((res.accounts.length + 1) * 10));
      setNotice(
        `Подключён аккаунт ${res.account.label}${res.account.email ? ` (${res.account.email})` : ""}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const readyAccounts = accounts.filter((a) => a.status === "ready");
  const primaryActiveId = readyAccounts[0]?.id ?? null;

  return (
    <div className="agy-pool-root">
      <div className="agy-pool-toolbar">
        <div className="agy-pool-summary">
          <span>
            Аккаунтов в пуле: <strong>{accounts.length}</strong> (готовы: <strong>{readyAccounts.length}</strong>)
          </span>
          {!serverRelayEnabled || !poolRoutingEnabled ? (
            <span className="agy-pill agy-pill-warn">
              {!serverRelayEnabled ? "Server Relay выключен в настройках выше" : "Ротация пула выключена"}
            </span>
          ) : null}
        </div>

        <div className="agy-pool-actions">
          <button
            type="button"
            className="agy-btn"
            disabled={busyId !== null || accounts.length === 0}
            onClick={() => void loadState(true)}
          >
            {busyId === "all" ? "Обновление…" : "↻ Обновить квоты"}
          </button>
          <button
            type="button"
            className="agy-btn agy-btn-primary"
            disabled={busyId !== null}
            onClick={() => {
              setError(null);
              setNotice(null);
              setNewPriority(String((accounts.length + 1) * 10));
              setShowAddForm((v) => !v);
            }}
          >
            + Добавить Google-аккаунт
          </button>
        </div>
      </div>

      {error ? (
        <div className="agy-banner agy-banner-error">
          <span>{error}</span>
          <button type="button" className="agy-btn agy-btn-sm" onClick={() => setError(null)}>
            Скрыть
          </button>
        </div>
      ) : null}

      {notice ? (
        <div className="agy-banner agy-banner-info">
          <span>{notice}</span>
          <button type="button" className="agy-btn agy-btn-sm" onClick={() => setNotice(null)}>
            ОК
          </button>
        </div>
      ) : null}

      {showAddForm && !oauthFlow ? (
        <div className="agy-oauth-box">
          <div style={{ fontWeight: 600 }}>Новый Google-аккаунт в пул Antigravity</div>
          <div className="agy-form-row">
            <input
              type="text"
              className="agy-input"
              placeholder="Метка (например, Team-2)"
              value={newLabel}
              onChange={(e) => setNewLabel(e.target.value)}
            />
            <input
              type="number"
              className="agy-input"
              style={{ width: "120px" }}
              placeholder="Приоритет"
              min={1}
              max={10000}
              value={newPriority}
              onChange={(e) => setNewPriority(e.target.value)}
            />
            <button
              type="button"
              className="agy-btn agy-btn-primary"
              disabled={busyId !== null}
              onClick={() => void startOAuth()}
            >
              Открыть вход Google →
            </button>
            <button
              type="button"
              className="agy-btn"
              disabled={busyId !== null}
              onClick={() => setShowAddForm(false)}
            >
              Отмена
            </button>
          </div>
        </div>
      ) : null}

      {oauthFlow ? (
        <div className="agy-oauth-box">
          <div style={{ fontWeight: 600 }}>
            Завершение входа Google ({oauthFlow.targetLabel})
          </div>
          <div style={{ fontSize: "12px", color: "var(--muted-foreground)" }}>
            1. Войди в нужный Google-аккаунт в открывшейся вкладке. 2. Скопируй код со страницы{" "}
            <code>antigravity.google/oauth-callback</code> (или весь URL адресной строки) и вставь ниже:
          </div>
          <div className="agy-form-row">
            <button
              type="button"
              className="agy-btn agy-btn-sm"
              onClick={() => navigate.openUrl(oauthFlow.authorizeUrl)}
            >
              Открыть ссылку ещё раз
            </button>
            <button
              type="button"
              className="agy-btn agy-btn-sm"
              onClick={async () => {
                const ok = await copyToClipboard({ text: oauthFlow.authorizeUrl });
                if (ok) setNotice("Ссылка OAuth скопирована в буфер обмена.");
              }}
            >
              Скопировать ссылку
            </button>
          </div>
          <div className="agy-form-row">
            <input
              type="password"
              className="agy-input agy-input-wide"
              placeholder="Вставь https://antigravity.google/oauth-callback?code=... или код 4/..."
              value={callbackInput}
              onChange={(e) => setCallbackInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && callbackInput.trim()) {
                  e.preventDefault();
                  void completeOAuth();
                }
              }}
            />
            <button
              type="button"
              className="agy-btn agy-btn-primary"
              disabled={busyId !== null || !callbackInput.trim()}
              onClick={() => void completeOAuth()}
            >
              {busyId === "oauth" ? "Проверка…" : "Подключить"}
            </button>
            <button
              type="button"
              className="agy-btn"
              disabled={busyId !== null}
              onClick={() => {
                setOauthFlow(null);
                setCallbackInput("");
              }}
            >
              Отмена
            </button>
          </div>
        </div>
      ) : null}

      {loading ? (
        <div className="agy-empty">Загрузка пула аккаунтов Antigravity…</div>
      ) : accounts.length === 0 ? (
        <div className="agy-empty">
          В пуле пока нет аккаунтов. Нажми «+ Добавить Google-аккаунт», чтобы маршрутизировать запросы через BB-сервер и автоматически переключаться при исчерпании квоты.
        </div>
      ) : (
        accounts.map((acc) => (
          <AccountCard
            key={acc.id}
            account={acc}
            isActivePrimary={acc.id === primaryActiveId}
            busyId={busyId}
            nowMs={nowMs}
            onRefresh={async (id) => {
              setBusyId(id);
              setError(null);
              try {
                const res = await rpc.call("pool.refreshQuotas", { accountId: id });
                setAccounts(res.accounts);
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setBusyId(null);
              }
            }}
            onRelogin={(target) => void startOAuth({ reloginAccount: target })}
            onToggleEnabled={async (target) => {
              setBusyId(target.id);
              setError(null);
              try {
                const res = await rpc.call("pool.setEnabled", {
                  accountId: target.id,
                  enabled: !target.enabled,
                });
                setAccounts(res.accounts);
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setBusyId(null);
              }
            }}
            onShiftPriority={async (target, delta) => {
              const nextPrio = Math.max(1, Math.min(10_000, target.priority + delta));
              if (nextPrio === target.priority) return;
              setBusyId(target.id);
              setError(null);
              try {
                const res = await rpc.call("pool.setPriority", {
                  accountId: target.id,
                  priority: nextPrio,
                });
                setAccounts(res.accounts);
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setBusyId(null);
              }
            }}
            onRemove={async (id) => {
              setBusyId(id);
              setError(null);
              try {
                const res = await rpc.call("pool.removeAccount", { accountId: id });
                setAccounts(res.accounts);
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              } finally {
                setBusyId(null);
              }
            }}
          />
        ))
      )}
    </div>
  );
}

type PermMode = "accept-edits" | "auto" | "full";

function isPermMode(value: unknown): value is PermMode {
  return value === "accept-edits" || value === "auto" || value === "full";
}

function LivePermissionSyncBanner() {
  const composer = useComposer();
  const { values: settingsValues } = useSettings();
  const rpc = useRpc<typeof antigravityAdminRpcContract>();
  const scope = composer.scope;
  const threadId = scope.kind === "thread" ? scope.threadId : null;
  const composerKey = composer.key;
  const providerId = composer.selection?.providerId ?? null;
  const permissionMode = composer.selection?.permissionMode ?? null;
  const stickyEnabled = settingsValues?.["stickyPermissionMode"] !== false;

  // Храним состояние гидратации каждого экземпляра композера, чтобы:
  // 1) при открытии вкладки треда восстановить ранее выбранный пользователем Full access через composer.setSelection,
  // 2) в новом треде применить последний выбранный режим прав,
  // 3) любое ручное переключение селектора пользователем (в том числе обратно Full access -> Auto) синхронизировать на сервер и хост.
  const hydratedModeRef = useRef<Map<string, PermMode>>(new Map());
  const hydratingKeysRef = useRef<Set<string>>(new Set());
  const applyingModeRef = useRef<Map<string, PermMode>>(new Map());

  useEffect(() => {
    if (providerId !== "antigravity" || !isPermMode(permissionMode)) return;
    if (scope.kind !== "thread" && scope.kind !== "new-thread") return;

    const applying = applyingModeRef.current.get(composerKey);
    if (applying) {
      if (permissionMode === applying) {
        applyingModeRef.current.delete(composerKey);
        hydratedModeRef.current.set(composerKey, permissionMode);
      }
      return;
    }

    const hydratedPrev = hydratedModeRef.current.get(composerKey);
    if (hydratedPrev !== undefined) {
      if (hydratedPrev === permissionMode) return;
      // Пользователь явно переключил селектор в открытом композере!
      hydratedModeRef.current.set(composerKey, permissionMode);
      void rpc
        .call("session.setLivePermissionMode", {
          ...(threadId ? { threadId } : {}),
          permissionMode,
        })
        .catch(() => {});
      return;
    }

    if (hydratingKeysRef.current.has(composerKey)) return;
    hydratingKeysRef.current.add(composerKey);

    let cancelled = false;
    void (async () => {
      try {
        const saved = await rpc.call(
          "session.getPermissionState",
          threadId ? { threadId } : {},
        );
        if (cancelled) return;

        const latestMode = composer.selection?.permissionMode;
        const currentMode: PermMode = isPermMode(latestMode) ? latestMode : permissionMode;
        const desiredMode: PermMode | null =
          scope.kind === "thread"
            ? saved.threadMode
            : stickyEnabled
              ? saved.preferredMode
              : null;

        if (desiredMode && desiredMode !== currentMode) {
          applyingModeRef.current.set(composerKey, desiredMode);
          try {
            const settled = await composer.setSelection({ permissionMode: desiredMode });
            const resolved = isPermMode(settled.permissionMode) ? settled.permissionMode : desiredMode;
            applyingModeRef.current.delete(composerKey);
            hydratedModeRef.current.set(composerKey, resolved);
          } catch {
            applyingModeRef.current.delete(composerKey);
            hydratedModeRef.current.set(composerKey, currentMode);
          }
          return;
        }

        hydratedModeRef.current.set(composerKey, currentMode);
        // Если тред изначально запущен в Full access, сразу фиксируем это на сервере и хосте.
        if (threadId && !saved.threadMode && currentMode === "full") {
          void rpc
            .call("session.setLivePermissionMode", { threadId, permissionMode: "full" })
            .catch(() => {});
        }
      } catch {
        if (!cancelled) {
          hydratedModeRef.current.set(composerKey, permissionMode);
        }
      } finally {
        hydratingKeysRef.current.delete(composerKey);
      }
    })();

    return () => {
      cancelled = true;
      hydratingKeysRef.current.delete(composerKey);
    };
  }, [composer, composerKey, permissionMode, providerId, rpc, scope.kind, stickyEnabled, threadId]);

  return null;
}

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "account-pool",
    title: "Пул Google-аккаунтов и квоты (5h / Weekly)",
    description:
      "Серверный пул OAuth-аккаунтов Antigravity: хранит токены на BB-сервере, проксирует трафик всех подключённых машин без локального VPN и автоматически переключает аккаунты при 429 или исчерпании квоты.",
    component: AntigravityPoolSettingsSection,
  });
  app.composer.customize({
    id: "live-permission-sync",
    scopes: ["thread", "new-thread"],
    banners: [{ id: "sync", component: LivePermissionSyncBanner }],
  });
  app.slots.experimental_tab({
    id: "swarm",
    title: "Рой",
    icon: "Users",
    tooltip: "Доска роя Antigravity (/swarm)",
    layout: "flush",
    context: { kind: "thread" },
    availability: "fixed",
    useVisible: useSwarmTabVisible,
    component: SwarmBoardTab,
  });
  app.slots.experimental_threadContextSegment({
    id: "swarm",
    title: "Рой Antigravity",
    group: "2_swarm",
    useVisible: useSwarmContextSegmentVisible,
    summary: SwarmContextSummary,
  });
});
