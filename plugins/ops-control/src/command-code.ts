import type { BalanceWindow } from '@qq-harness/contracts';
import { quotaLines, quotaRemaining, quotaResetAt } from './quota.js';

const apiRoot = 'https://api.commandcode.ai';
type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : undefined;
const payload = (value: unknown) => object(object(value)?.data) ?? object(value);
const number = (value: unknown): number | undefined => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return undefined;
  const result = Number(value);
  return Number.isFinite(result) && Math.abs(result) <= 1e15 ? result : undefined;
};

// Allowances and longest-prefix matching follow the user's desktop reference:
// dsh-plugin-open-balance-0.3.3.zip, lib/index.js. Monthly percentages are estimates;
// purchased/free credits must not inflate a subscription's monthly remainder.
const monthlyAllowances: Record<string, number> = {
  'individual-go': 10,
  'individual-goat': 70,
  'individual-pro': 30,
  'individual-pro-v1': 80,
  'individual-provider': 15,
  'individual-max': 150,
  'individual-ultra': 300,
  'teams-pro': 40,
};
const planPrefixes = Object.keys(monthlyAllowances).sort((a, b) => b.length - a.length);
function monthlyCap(planId: unknown): number | undefined {
  if (typeof planId !== 'string') return undefined;
  const normalized = planId.toLowerCase().replaceAll('_', '-');
  const prefix = planPrefixes.find((candidate) => normalized.startsWith(candidate));
  return prefix ? monthlyAllowances[prefix] : undefined;
}
function windowRemaining(raw: unknown): number | null {
  const window = object(raw);
  const used = number(window?.used) ?? number(window?.usage) ?? number(window?.usedCredits);
  const cap = number(window?.cap) ?? number(window?.limit) ?? number(window?.capCredits);
  return used !== undefined && used >= 0 && cap !== undefined && cap > 0
    ? quotaRemaining((1 - used / cap) * 100)
    : null;
}

/** Only quota percentages are needed; optional plan lookup never hides valid windows. */
export async function queryCommandCode(
  get: (url: string) => Promise<unknown>,
  invalid: (message: string) => never,
): Promise<{ lines: string[]; windows: BalanceWindow[] }> {
  const identity = payload(await get(`${apiRoot}/alpha/whoami`));
  const organization = identity?.org;
  const orgId = object(organization)?.id;
  // Explicit null is a personal account; missing/malformed org must not silently
  // change the scope of an organization lookup.
  if (organization !== null && (typeof orgId !== 'string' || !orgId.trim() || orgId.length > 512))
    return invalid('Command Code 返回格式无法识别（缺少组织范围），请到 Studio 查看余额');
  const url = (path: string) => {
    const target = new URL(path, apiRoot);
    if (typeof orgId === 'string') target.search = new URLSearchParams({ orgId }).toString();
    return target.href;
  };
  const data = payload(await get(url('/alpha/billing/credits')));
  const credits = object(data?.credits);
  const monthly = number(credits?.monthlyCredits);
  if (monthly === undefined)
    return invalid('Command Code 返回格式无法识别（余额字段无效），请到 Studio 查看余额');
  const windows = object(data?.windowLimits) ?? object(credits?.windowLimits);

  let subscription: JsonObject | undefined;
  try {
    const raw = await get(url('/alpha/billing/subscriptions'));
    subscription = object(object(raw)?.subscription) ?? payload(raw);
  } catch {
    /* A missing plan only leaves the monthly percentage unknown. */
  }
  const planId = [subscription?.planId, credits?.planId, identity?.planId].find(
    (value) => typeof value === 'string',
  );
  const cap = monthlyCap(planId);
  const fiveHour = windows?.fiveHour ?? windows?.five_hour ?? windows?.rolling5h;
  const week = windows?.weekly ?? windows?.week;
  const reset = (value: unknown) => {
    const window = object(value);
    return quotaResetAt(window?.resetAt ?? window?.resetsAt ?? window?.reset_at);
  };
  const quotas: BalanceWindow[] = [
    { period: 'fiveHour', remainingPercent: windowRemaining(fiveHour), resetAt: reset(fiveHour) },
    { period: 'week', remainingPercent: windowRemaining(week), resetAt: reset(week) },
    {
      period: 'month',
      remainingPercent: cap === undefined ? null : quotaRemaining((monthly / cap) * 100),
      resetAt: quotaResetAt(subscription?.currentPeriodEnd ?? subscription?.current_period_end),
    },
  ];
  return { lines: quotaLines(quotas), windows: quotas };
}
