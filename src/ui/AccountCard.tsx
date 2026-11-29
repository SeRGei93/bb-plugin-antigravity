import { useState } from "react";
import type { AdminPooledAccount } from "../pool/admin-rpc-contract.js";
import {
  accountStatusMeta,
  formatLastUsed,
  formatResetCountdown,
  quotaFillClass,
} from "./pool-helpers.js";

function QuotaMeterRow(props: {
  label: string;
  window: { usedPercent: number; resetsAt: string | null } | null | undefined;
  nowMs: number;
}) {
  const pct = Math.max(0, Math.min(100, Math.round((props.window?.usedPercent ?? 0) * 10) / 10));
  const resetText = formatResetCountdown(props.window?.resetsAt, props.nowMs);
  const widthPct = pct === 0 ? 0 : Math.max(2, pct);

  return (
    <div className="agy-quota-item" title={props.window?.resetsAt ?? "Нет данных о сбросе"}>
      <div className="agy-quota-top">
        <span className="agy-quota-label">{props.label}</span>
        <span className="agy-quota-stats">
          <span className="agy-quota-pct">{pct}%</span>
          <span className="agy-quota-reset">{resetText}</span>
        </span>
      </div>
      <div className="agy-bar-track">
        <div className={quotaFillClass(pct)} style={{ width: `${widthPct}%` }} />
      </div>
    </div>
  );
}

export function AccountCard(props: {
  account: AdminPooledAccount;
  isActivePrimary: boolean;
  busyId: string | null;
  nowMs: number;
  onRefresh: (id: string) => void;
  onRelogin: (acc: AdminPooledAccount) => void;
  onToggleEnabled: (acc: AdminPooledAccount) => void;
  onShiftPriority: (acc: AdminPooledAccount, delta: number) => void;
  onRemove: (id: string) => void;
}) {
  const { account, busyId, nowMs } = props;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const isBusy = busyId === account.id || busyId === "all";
  const status = accountStatusMeta(account.status);
  const q = account.quota;

  return (
    <div className={`agy-card${account.enabled ? "" : " agy-card-disabled"}`}>
      <div className="agy-card-header">
        <div className="agy-account-identity">
          <div className="agy-account-title-row">
            <span className="agy-account-name">{account.label}</span>
            {account.email && account.email !== account.label ? (
              <span style={{ color: "var(--muted-foreground)", fontSize: "12.5px" }}>
                {account.email}
              </span>
            ) : null}
            <span className={status.pillClass}>{status.label}</span>
            {account.tierLabel ? <span className="agy-pill">{account.tierLabel}</span> : null}
            {props.isActivePrimary && account.status === "ready" ? (
              <span className="agy-pill agy-pill-ready">Активный маршрут</span>
            ) : null}
          </div>
          <div className="agy-account-meta">
            <span>Приоритет: {account.priority}</span>
            <span>·</span>
            <span>Проект: {account.project}</span>
            <span>·</span>
            <span>Использован: {formatLastUsed(account.lastUsedAt, nowMs)}</span>
          </div>
        </div>

        <div className="agy-pool-actions">
          <button
            type="button"
            className="agy-btn agy-btn-sm"
            disabled={isBusy}
            title="Повысить приоритет (меньше число = раньше в очереди)"
            onClick={() => props.onShiftPriority(account, -10)}
          >
            ↑ Приоритет
          </button>
          <button
            type="button"
            className="agy-btn agy-btn-sm"
            disabled={isBusy}
            title="Понизить приоритет"
            onClick={() => props.onShiftPriority(account, 10)}
          >
            ↓
          </button>
          <button
            type="button"
            className="agy-btn agy-btn-sm"
            disabled={isBusy}
            onClick={() => props.onRefresh(account.id)}
          >
            Обновить
          </button>
          <button
            type="button"
            className="agy-btn agy-btn-sm"
            disabled={isBusy}
            onClick={() => props.onRelogin(account)}
          >
            Войти заново
          </button>
          <button
            type="button"
            className="agy-btn agy-btn-sm"
            disabled={isBusy}
            onClick={() => props.onToggleEnabled(account)}
          >
            {account.enabled ? "Отключить" : "Включить"}
          </button>
          {confirmDelete ? (
            <>
              <button
                type="button"
                className="agy-btn agy-btn-sm agy-btn-danger"
                disabled={isBusy}
                onClick={() => {
                  setConfirmDelete(false);
                  props.onRemove(account.id);
                }}
              >
                Подтвердить удаление
              </button>
              <button
                type="button"
                className="agy-btn agy-btn-sm"
                disabled={isBusy}
                onClick={() => setConfirmDelete(false)}
              >
                Отмена
              </button>
            </>
          ) : (
            <button
              type="button"
              className="agy-btn agy-btn-sm agy-btn-danger"
              disabled={isBusy}
              onClick={() => setConfirmDelete(true)}
            >
              Удалить
            </button>
          )}
        </div>
      </div>

      {account.errorMessage ? (
        <div className="agy-banner agy-banner-error">
          <span>{account.errorMessage}</span>
        </div>
      ) : null}

      <div className="agy-quota-grid">
        <QuotaMeterRow label="Gemini · 5 часов" window={q?.gemini5h} nowMs={nowMs} />
        <QuotaMeterRow label="Gemini · Неделя" window={q?.geminiWeekly} nowMs={nowMs} />
        <QuotaMeterRow label="Claude & GPT · 5 часов" window={q?.claude5h} nowMs={nowMs} />
        <QuotaMeterRow label="Claude & GPT · Неделя" window={q?.claudeWeekly} nowMs={nowMs} />
      </div>
    </div>
  );
}
