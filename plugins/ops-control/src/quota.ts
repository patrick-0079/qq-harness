import { balanceWindowLabels, formatQuotaResetCountdown, type BalanceWindow } from '@qq-harness/contracts';

/** Normalize known reset fields once; cached quotas retain absolute deadlines. */
export function quotaResetAt(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const numeric = Number(value);
  const timestamp = Number.isFinite(numeric)
    ? numeric < 1e12
      ? numeric * 1000
      : numeric
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)
      ? Date.parse(value)
      : NaN;
  return Number.isFinite(timestamp) && timestamp > 0 && timestamp <= 8.64e15 ? timestamp : null;
}
export const quotaRemaining = (value: number): number | null =>
  Number.isFinite(value) ? Math.round(Math.min(100, Math.max(0, value)) * 10) / 10 : null;
export const quotaLines = (windows: BalanceWindow[], now?: number): string[] =>
  windows.map(
    (window) =>
      `${balanceWindowLabels[window.period]}：${window.remainingPercent === null ? '未知' : `剩余 ${window.remainingPercent.toFixed(1)}%`}${now === undefined ? '' : ` · 重置 ${formatQuotaResetCountdown(window.resetAt, now)}`}`,
  );
