import { afterEach, expect, test, vi } from 'vitest';
import { formatQuotaResetCountdown, operationsSettingsSchema } from '@qq-harness/contracts';
import { createBalanceQuery, configuredBalanceChannels } from '../plugins/ops-control/src/balance.js';
import { quotaResetAt } from '../plugins/ops-control/src/quota.js';

afterEach(() => vi.useRealTimers());
const signal = () => new AbortController().signal;

test('重置时间接受秒、毫秒与 ISO，缺失和损坏数据保持未知', () => {
  const timestamp = Date.parse('2026-11-06T03:00:00Z');
  for (const value of [timestamp, timestamp / 1000, String(timestamp), '2026-11-06T03:00:00Z'])
    expect(quotaResetAt(value)).toBe(timestamp);
  for (const value of [
    undefined,
    null,
    false,
    true,
    '',
    '  ',
    0,
    '0',
    -1,
    NaN,
    Infinity,
    1e20,
    'private-key',
    {},
    [],
  ])
    expect(quotaResetAt(value)).toBeNull();
});

test('倒计时按天小时分钟压缩，跨天、临近重置与已到期不产生负数', () => {
  const now = Date.parse('2026-11-06T03:00:00Z');
  expect(formatQuotaResetCountdown(now + (5 * 1440 + 2 * 60 + 3) * 60000, now)).toBe('5d2h3m');
  expect(formatQuotaResetCountdown(now + 120 * 60000, now)).toBe('2h');
  expect(formatQuotaResetCountdown(now + 60000, now)).toBe('1m');
  expect(formatQuotaResetCountdown(now + 59000, now)).toBe('<1m');
  expect(formatQuotaResetCountdown(now, now)).toBe('0m');
  expect(formatQuotaResetCountdown(now - 86400000, now)).toBe('0m');
  expect(formatQuotaResetCountdown(null, now)).toBe('未知');
});

test('OpenCode 三窗口只给剩余百分比，返回绝对重置时间供缓存后继续倒计时', async () => {
  const reset = Date.parse('2026-11-07T00:00:00Z');
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({
      data: {
        usage: {
          rolling: { percent: 12.5, resetsAt: reset / 1000 },
          week: { used: 5, total: 20, resetAt: new Date(reset + 86400000).toISOString() },
          month: { percentUsed: 150, reset_at: reset + 7 * 86400000 },
        },
      },
    }),
  );
  const settings = operationsSettingsSchema.parse({ opencodeGoKey: 'fixture-go' });
  const query = createBalanceQuery(fetcher);
  const result = await query(settings, 'all', signal());
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    channel: 'opencode-go',
    status: 'ok',
    lines: ['5 小时：剩余 87.5%', '周：剩余 75.0%', '月：剩余 0.0%'],
    windows: [
      { period: 'fiveHour', remainingPercent: 87.5, resetAt: reset },
      { period: 'week', remainingPercent: 75, resetAt: reset + 86400000 },
      { period: 'month', remainingPercent: 0, resetAt: reset + 7 * 86400000 },
    ],
  });
  expect(JSON.stringify(result)).not.toContain('已用');
  expect(await query(settings, 'go', signal())).toEqual(result);
  expect(fetcher).toHaveBeenCalledTimes(1);
  // Removing a key hides its cached result immediately.
  expect(await query({ ...settings, opencodeGoKey: '' }, 'all', signal())).toEqual([]);
});

test('部分窗口缺失保留三项，缺失百分比与重置时间不伪造', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ usage: { rolling: { percent: 0 } } }));
  const result = await createBalanceQuery(fetcher)(
    operationsSettingsSchema.parse({ opencodeGoKey: 'fixture' }),
    'go',
    signal(),
  );
  expect(result[0]?.windows).toEqual([
    { period: 'fiveHour', remainingPercent: 100, resetAt: null },
    { period: 'week', remainingPercent: null, resetAt: null },
    { period: 'month', remainingPercent: null, resetAt: null },
  ]);
});

test('Command Code 的窗口和订阅周期分别提供重置时间，不混入购买额度', async () => {
  const reset = Date.parse('2026-11-07T00:00:00Z');
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (String(url).includes('whoami')) return Response.json({ org: null });
    if (String(url).includes('subscriptions'))
      return Response.json({ data: { planId: 'individual-goat', currentPeriodEnd: reset + 20 * 86400000 } });
    return Response.json({
      credits: { monthlyCredits: 35, purchasedCredits: 999 },
      windowLimits: {
        fiveHour: { used: 7, cap: 14, resetAt: reset },
        weekly: { used: 0, cap: 35, resetAt: (reset + 5 * 86400000) / 1000 },
      },
    });
  });
  const result = await createBalanceQuery(fetcher)(
    operationsSettingsSchema.parse({ commandCodeKey: 'fixture-cc' }),
    'cc',
    signal(),
  );
  expect(result[0]?.windows).toEqual([
    { period: 'fiveHour', remainingPercent: 50, resetAt: reset },
    { period: 'week', remainingPercent: 100, resetAt: reset + 5 * 86400000 },
    { period: 'month', remainingPercent: 50, resetAt: reset + 20 * 86400000 },
  ]);
});

test('可用渠道只根据实际非空凭据列出，不发起外部查询', () => {
  expect(
    configuredBalanceChannels(
      operationsSettingsSchema.parse({ opencodeGoKey: ' ', commandCodeKey: 'cc', deepseekKey: 'ds' }),
    ),
  ).toEqual(['deepseek', 'commandcode']);
  expect(configuredBalanceChannels(operationsSettingsSchema.parse({}))).toEqual([]);
});
