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
} from "@get-bb/plugin-sdk/app";
import {
  POOL_REALTIME_CHANNEL,
  type AdminPooledAccount,
  type antigravityAdminRpcContract,
} from "./src/pool/admin-rpc-contract.js";
import { AccountCard } from "./src/ui/AccountCard.js";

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

const BB_STICKY_PERMISSION_STORAGE_KEY = "bb.promptbox.permission-mode";

function persistStickyPermissionMode(mode: "accept-edits" | "auto" | "full"): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const prev = window.localStorage.getItem(BB_STICKY_PERMISSION_STORAGE_KEY);
    if (prev === mode) return;
    window.localStorage.setItem(BB_STICKY_PERMISSION_STORAGE_KEY, mode);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: BB_STICKY_PERMISSION_STORAGE_KEY,
        oldValue: prev,
        newValue: mode,
        storageArea: window.localStorage,
      }),
    );
  } catch {
    // в окружениях без localStorage игнорируем
  }
}

function LivePermissionSyncBanner() {
  const composer = useComposer();
  const rpc = useRpc<typeof antigravityAdminRpcContract>();
  const scope = composer.scope;
  const threadId = scope.kind === "thread" ? scope.threadId : null;
  const providerId = composer.selection?.providerId ?? null;
  const permissionMode = composer.selection?.permissionMode ?? null;
  const prevByThreadRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    if (providerId !== "antigravity") return;
    if (permissionMode !== "accept-edits" && permissionMode !== "auto" && permissionMode !== "full") {
      return;
    }
    if (!threadId) {
      // В композере нового треда просто запоминаем выбор в sticky storage
      persistStickyPermissionMode(permissionMode);
      return;
    }
    const prev = prevByThreadRef.current.get(threadId);
    prevByThreadRef.current.set(threadId, permissionMode);
    if (prev === permissionMode) return;

    // При первом открытии вкладки треда не затираем живой Full access старым auto прошлого хода,
    // но если пользователь реально переключил селектор в открытом треде — синхронизируем и запоминаем для новых тредов.
    const userChangedInThread = prev !== undefined;
    if (userChangedInThread) {
      persistStickyPermissionMode(permissionMode);
    }
    if (userChangedInThread || permissionMode === "full") {
      void rpc.call("session.setLivePermissionMode", { threadId, permissionMode }).catch(() => {});
    }
  }, [threadId, providerId, permissionMode, rpc]);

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
});
