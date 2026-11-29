export function formatResetCountdown(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "не расходовалось";
  const target = Date.parse(iso);
  if (Number.isNaN(target)) return iso;
  const diffMs = target - nowMs;
  if (diffMs <= 0) return "сброс сейчас";
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return `сброс через ${mins} мин`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins === 0 ? `сброс через ${hours} ч` : `сброс через ${hours} ч ${remMins} мин`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours === 0 ? `сброс через ${days} дн` : `сброс через ${days} дн ${remHours} ч`;
}

export function formatLastUsed(epochMs: number | null | undefined, nowMs = Date.now()): string {
  if (!epochMs) return "ещё не использовался";
  const diffSec = Math.max(0, Math.floor((nowMs - epochMs) / 1000));
  if (diffSec < 60) return "только что";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} мин назад`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} ч назад`;
  const days = Math.floor(hours / 24);
  return `${days} дн назад`;
}

export function quotaFillClass(usedPercent: number): string {
  if (usedPercent >= 95) return "agy-bar-fill agy-bar-fill-crit";
  if (usedPercent >= 80) return "agy-bar-fill agy-bar-fill-warn";
  return "agy-bar-fill";
}

export function accountStatusMeta(status: "ready" | "exhausted" | "error" | "disabled"): {
  label: string;
  pillClass: string;
} {
  switch (status) {
    case "ready":
      return { label: "Готов", pillClass: "agy-pill agy-pill-ready" };
    case "exhausted":
      return { label: "Лимит исчерпан", pillClass: "agy-pill agy-pill-warn" };
    case "error":
      return { label: "Ошибка токена", pillClass: "agy-pill agy-pill-error" };
    case "disabled":
      return { label: "Отключён", pillClass: "agy-pill" };
  }
}
