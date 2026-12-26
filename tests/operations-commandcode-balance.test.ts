import { afterEach, expect, test, vi } from 'vitest';
import { operationsSettingsSchema } from '@qq-harness/contracts';
import { createBalanceQuery, normalizeChannel } from '../plugins/ops-control/src/balance.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const settings = () => operationsSettingsSchema.parse({ commandCodeKey: 'fixture-commandcode-key' });
const signal = () => new AbortController().signal;
const orgId = 'fixture-org-private';
const credits = () => ({
  credits: { monthlyCredits: 60, purchasedCredits: 2.5, freeCredits: 0 },
  windowLimits: {
    fiveHour: { used: 17.5, cap: 14, resetAt: 1791800000000 },
    weekly: { used: 7, cap: 35, resetAt: 1792300000 },
  },
});
const subscription = () => ({
  data: {
    planId: 'individual-goat',
    status: 'active',
    currentPeriodStart: '2026-10-01T00:00:00Z',
    currentPeriodEnd: '2026-11-01T00:00:00Z',
  },
});
type Reply = unknown | Response | (() => Promise<Response>);
function fixture(replies: Partial<Record<string, Reply>> = {}) {
  const values: Record<string, Reply> = {
    '/alpha/whoami': {
      org: { id: orgId, login: 'private-login' },
      user: { userName: 'private-user' },
      keyName: 'private-key-name',
    },
    '/alpha/billing/credits': credits(),
    '/alpha/billing/subscriptions': subscription(),
    '/alpha/usage/summary': { totalCost: 18.9, totalCount: 120, totalTokensIn: 1234, totalTokensOut: 567 },
    ...replies,
  };
  return vi.fn<typeof fetch>(async (url) => {
    const reply = values[new URL(String(url)).pathname];
    if (typeof reply === 'function') return reply();
    return reply instanceof Response ? reply.clone() : Response.json(reply ?? {});
  });
}
const run = async (fetcher: typeof fetch) =>
  (await createBalanceQuery(fetcher)(settings(), 'commandcode', signal()))[0]!;

test('Command Code只返回三项剩余百分比，超过窗口上限归零且不泄露身份', async () => {
  const fetcher = fixture();
  const result = await run(fetcher);
  expect(result.status).toBe('ok');
  const text = result.lines.join('\n');
  expect(result.lines).toEqual(['5 小时：剩余 0.0%', '周：剩余 80.0%', '月：剩余 85.7%']);
  expect(text).not.toMatch(/USD|credits|tokens|重置|套餐|Alpha/);
  for (const secret of [
    'fixture-commandcode-key',
    orgId,
    'private-login',
    'private-user',
    'private-key-name',
  ])
    expect(JSON.stringify(result)).not.toContain(secret);
  expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    '/alpha/whoami',
    '/alpha/billing/credits',
    '/alpha/billing/subscriptions',
  ]);
  for (const [url, init] of fetcher.mock.calls) {
    expect(new URL(String(url)).origin).toBe('https://api.commandcode.ai');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer fixture-commandcode-key' });
    expect(init?.redirect).toBe('error');
  }
});

test('没有窗口或套餐、零上限时显示未知，不伪造0%且不产生NaN', async () => {
  const result = await run(
    fixture({
      '/alpha/billing/credits': {
        credits: { monthlyCredits: '0', purchasedCredits: '3.25', freeCredits: 0 },
      },
      '/alpha/billing/subscriptions': {},
    }),
  );
  expect(result.status).toBe('ok');
  expect(result.lines).toEqual(['5 小时：未知', '周：未知', '月：未知']);
  const zero = await run(
    fixture({
      '/alpha/billing/credits': {
        credits: { monthlyCredits: 0, purchasedCredits: 0, freeCredits: 0 },
        windowLimits: { fiveHour: { used: 0, cap: 0, resetAt: 0 }, weekly: { used: 3, cap: 0, resetAt: 0 } },
      },
    }),
  );
  expect(zero.status).toBe('ok');
  expect(zero.lines).toEqual(['5 小时：未知', '周：未知', '月：剩余 0.0%']);
  expect(zero.lines.join(' ')).not.toMatch(/NaN|Infinity|1970/);
});

test('组织ID仅作为URL编码参数，不能注入新的参数或改变请求域名', async () => {
  const injected = 'org&evil=fixture-commandcode-key#https://evil.example/path?x=1';
  const fetcher = fixture({ '/alpha/whoami': { org: { id: injected } } });
  expect((await run(fetcher)).status).toBe('ok');
  for (const [raw] of fetcher.mock.calls.slice(1)) {
    const url = new URL(String(raw));
    expect(url.origin).toBe('https://api.commandcode.ai');
    expect(url.searchParams.get('orgId')).toBe(injected);
    expect(url.searchParams.has('evil')).toBe(false);
    expect(url.hash).toBe('');
  }
});

test('明确org:null的个人账户不传组织参数，未知或损坏组织对象仍拒绝', async () => {
  const personal = fixture({
    '/alpha/whoami': { success: true, org: null, user: { userName: 'private-user' } },
  });
  const result = await run(personal);
  expect(result.status).toBe('ok');
  expect(result.lines).toEqual(['5 小时：剩余 0.0%', '周：剩余 80.0%', '月：剩余 85.7%']);
  expect(personal).toHaveBeenCalledTimes(3);
  for (const [raw] of personal.mock.calls.slice(1)) {
    const url = new URL(String(raw));
    expect(url.searchParams.has('orgId')).toBe(false);
    expect(url.search).toBe('');
  }
  expect(JSON.stringify(result)).not.toContain('private-user');
  for (const response of [
    { success: true },
    { org: {} },
    { org: [] },
    { org: { id: null } },
    { org: 'private-user' },
  ]) {
    const unknown = fixture({ '/alpha/whoami': response });
    expect((await run(unknown)).status).toBe('failed');
    expect(unknown).toHaveBeenCalledTimes(1);
  }
});

test.each([401, 403, 404])('whoami HTTP %s安全退出，不继续请求账单或泄露上游body', async (status) => {
  const fetcher = fixture({
    '/alpha/whoami': new Response('fixture-commandcode-key private-login', { status }),
  });
  const result = await run(fetcher);
  expect(result.status).toBe(status === 404 ? 'failed' : 'unauthorized');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(result)).not.toMatch(/fixture-commandcode-key|private-login/);
  if (status === 404) expect(result.lines[0]).toContain('https://commandcode.ai/studio');
});

test('格式损坏不接受假余额或回显未知上游字段，缺少orgId时不发无组织请求', async () => {
  for (const reply of [
    { credits: { monthlyCredits: false, purchasedCredits: 0, freeCredits: 0 } },
    { credits: { monthlyCredits: 'fixture-commandcode-key' } },
    { error: 'private-login' },
  ]) {
    const result = await run(fixture({ '/alpha/billing/credits': reply }));
    expect(result.status).toBe('failed');
    expect(result.lines.join(' ')).toContain('格式无法识别');
    expect(JSON.stringify(result)).not.toMatch(/fixture-commandcode-key|private-login/);
  }
  const fetcher = fixture({ '/alpha/whoami': { user: { userName: 'private-user' } } });
  expect((await run(fetcher)).status).toBe('failed');
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('订阅失败保留窗口，月度未知；不再查询消费汇总或显示上游错误正文', async () => {
  const missing = await run(
    fixture({
      '/alpha/billing/subscriptions': new Response('private-login fixture-commandcode-key', { status: 404 }),
    }),
  );
  expect(missing.status).toBe('ok');
  expect(missing.lines).toEqual(['5 小时：剩余 0.0%', '周：剩余 80.0%', '月：未知']);
  const fetcher = fixture({ '/alpha/usage/summary': new Response('private-key-name', { status: 401 }) });
  expect((await run(fetcher)).lines).toEqual(['5 小时：剩余 0.0%', '周：剩余 80.0%', '月：剩余 85.7%']);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls.some(([url]) => String(url).includes('usage/summary'))).toBe(false);
  expect(JSON.stringify(missing)).not.toMatch(/fixture-commandcode-key|private-login|private-key-name/);
});

test('整个whoami和credits查询共享限时，超时不缓存并可立即恢复', async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  const fetcher = vi.fn<typeof fetch>(
    async (_url, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      }),
  );
  const query = createBalanceQuery(fetcher);
  const pending = query(settings(), 'commandcode', signal());
  deadline.abort(new DOMException('fixture-commandcode-key', 'TimeoutError'));
  expect((await pending)[0]?.status).toBe('timeout');
  expect(fetcher).toHaveBeenCalledTimes(1);
  fetcher.mockImplementation(fixture());
  expect((await query(settings(), 'commandcode', signal()))[0]?.status).toBe('ok');
});

test('成功与部分成功缓存按凭据隔离，轮换密钥立即重新查询且别名共享缓存', async () => {
  const fetcher = fixture({ '/alpha/billing/subscriptions': new Response('unavailable', { status: 404 }) });
  const query = createBalanceQuery(fetcher);
  const first = await query(settings(), 'cc', signal());
  expect(first[0]?.status).toBe('ok');
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(await query(settings(), 'commondcode', signal())).toEqual(first);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(
    (await query({ ...settings(), commandCodeKey: 'rotated-fixture-key' }, 'command-code', signal()))[0]
      ?.status,
  ).toBe('ok');
  expect(fetcher).toHaveBeenCalledTimes(6);
  expect(fetcher.mock.calls[3]?.[1]?.headers).toMatchObject({ authorization: 'Bearer rotated-fixture-key' });
  for (const alias of ['Command Code', 'commandcode', 'commondcode', 'command-code', 'cc'])
    expect(normalizeChannel(alias)).toBe('commandcode');
});

test('credits临时网关故障只重试一次，并发请求共享同一余额查询', async () => {
  const base = fixture();
  let creditCalls = 0;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (new URL(String(url)).pathname === '/alpha/billing/credits' && creditCalls++ === 0)
      return new Response('fixture-commandcode-key', { status: 502 });
    return base(url, init);
  });
  const query = createBalanceQuery(fetcher);
  const [first, second] = await Promise.all([
    query(settings(), 'commandcode', signal()),
    query(settings(), 'command code', signal()),
  ]);
  expect(first).toEqual(second);
  expect(first[0]?.status).toBe('ok');
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(creditCalls).toBe(2);
  expect(new Set(fetcher.mock.calls.map((call) => call[1]?.signal)).size).toBe(1);
});

test('订阅耗尽期限保留窗口百分比，下一次查询允许恢复月度百分比', async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  let entered!: () => void;
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const base = fixture();
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (new URL(String(url)).pathname === '/alpha/billing/subscriptions') {
      entered();
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }
    return base(url, init);
  });
  const query = createBalanceQuery(fetcher);
  const pending = query(settings(), 'commandcode', signal());
  await reached;
  deadline.abort(new DOMException('private-login', 'TimeoutError'));
  const result = (await pending)[0]!;
  expect(result.status).toBe('ok');
  expect(result.lines).toEqual(['5 小时：剩余 0.0%', '周：剩余 80.0%', '月：未知']);
  expect(JSON.stringify(result)).not.toContain('private-login');
  fetcher.mockImplementation(fixture());
  const recovered = (await query(settings(), 'commandcode', signal()))[0]!;
  expect(recovered.lines[2]).toBe('月：剩余 85.7%');
  expect(fetcher).toHaveBeenCalledTimes(6);
});

test.each([
  ['individual-go', 10],
  ['individual-goat', 70],
  ['individual-pro', 30],
  ['individual-pro-v1', 80],
  ['individual-provider', 15],
  ['individual-max', 150],
  ['individual-ultra', 300],
  ['teams-pro', 40],
  ['INDIVIDUAL_PRO_V1_ANNUAL', 80],
])('月度按参考包的%s套餐上限推算，不计购买和赠送额度', async (planId, cap) => {
  const result = await run(
    fixture({
      '/alpha/billing/credits': {
        credits: { monthlyCredits: Number(cap) / 4, purchasedCredits: 999, freeCredits: 999 },
      },
      '/alpha/billing/subscriptions': { data: { planId } },
    }),
  );
  expect(result.lines).toEqual(['5 小时：未知', '周：未知', '月：剩余 25.0%']);
});

test('月度负数归零、超过套餐上限为100%，未知套餐不猜上限', async () => {
  for (const [monthlyCredits, expected] of [
    [-1, '0.0%'],
    [140, '100.0%'],
  ] as const) {
    const result = await run(fixture({ '/alpha/billing/credits': { credits: { monthlyCredits } } }));
    expect(result.lines[2]).toBe(`月：剩余 ${expected}`);
  }
  const unknown = await run(
    fixture({ '/alpha/billing/subscriptions': { data: { planId: 'new-private-plan' } } }),
  );
  expect(unknown.lines[2]).toBe('月：未知');
  expect(unknown.lines.join(' ')).not.toContain('new-private-plan');
});

test('参考包的窗口别名和订阅包装兼容，订阅缺失可从额度或身份中取得套餐', async () => {
  const aliased = await run(
    fixture({
      '/alpha/billing/credits': {
        data: {
          credits: { monthlyCredits: 35 },
          windowLimits: {
            five_hour: { usage: '7', limit: '14' },
            week: { usedCredits: 7, capCredits: 35 },
          },
        },
      },
      '/alpha/billing/subscriptions': { subscription: { planId: 'individual-goat' } },
    }),
  );
  expect(aliased.lines).toEqual(['5 小时：剩余 50.0%', '周：剩余 80.0%', '月：剩余 50.0%']);
  for (const source of ['credits', 'identity']) {
    const result = await run(
      fixture({
        '/alpha/whoami': { org: null, ...(source === 'identity' ? { planId: 'individual-goat' } : {}) },
        '/alpha/billing/credits': {
          credits: { monthlyCredits: 35, ...(source === 'credits' ? { planId: 'individual-goat' } : {}) },
        },
        '/alpha/billing/subscriptions': new Response('', { status: 404 }),
      }),
    );
    expect(result.lines[2]).toBe('月：剩余 50.0%');
  }
});
