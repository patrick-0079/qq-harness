import { expect, test, type Page } from '@playwright/test';
import type { ChatDirectoryEntry, ChatRateLimitSnapshot } from '../../packages/contracts/src/index.js';

const key = 'group:991240';
const sampleTime = Date.parse('2020-01-01T00:00:00Z');
const snapshot = (patch: Partial<ChatRateLimitSnapshot> = {}): ChatRateLimitSnapshot => ({
  sampledAt: sampleTime,
  enabled: true,
  windowMinutes: 5,
  maxMessages: 10,
  used: 8,
  remaining: 2,
  limited: false,
  retryAt: null,
  backlog: { pendingMessages: 0, maxPendingMessages: 20, oldestMessageAt: null },
  ...patch,
});
const entry = (chatKey: string, rateLimit: ChatRateLimitSnapshot | null): ChatDirectoryEntry => ({
  chatKey,
  alias: '',
  name: '压力测试会话',
  displayName: '压力测试会话',
  pinnedAt: 0,
  configured: true,
  admitted: true,
  allowed: true,
  denied: false,
  online: true,
  messages: 0,
  unread: 0,
  lastText: chatKey,
  rateLimit,
});
const panel = (page: Page) => page.getByRole('region', { name: '会话限流状态', exact: true });
const row = (page: Page, chatKey = key) =>
  page.locator('.directory-row').filter({ has: page.getByLabel(`选择 ${chatKey}`, { exact: true }) });

test('真实 mock 收发更新列表与顶部，积压裁剪后切换标签仍可见', async ({ page, request }) => {
  const chatKey = 'group:991239';
  const encoded = encodeURIComponent(chatKey);
  try {
    await request.patch('/api/profiles/' + encoded, {
      data: {
        wakeDelayMs: 10,
        drainDelayMs: 10,
        maxReplyMessages: 1,
        behavior: { rateLimit: { enabled: true, windowMinutes: 1, maxMessages: 1, maxPendingMessages: 2 } },
      },
    });
    await request.post('/api/demo/messages', { data: { chatKey, text: '观测首次触发' } });
    const current = async () =>
      ((await (await request.get('/api/chats')).json()) as ChatDirectoryEntry[]).find(
        (chat) => chat.chatKey === chatKey,
      )?.rateLimit;
    await expect.poll(async () => (await current())?.limited).toBe(true);
    for (const text of ['最早消息', '保留消息一', '保留消息二'])
      await request.post('/api/demo/messages', { data: { chatKey, text } });
    await page.goto('/chats?chat=' + chatKey);
    await expect(panel(page).getByText('已限流', { exact: true })).toBeVisible();
    await expect(panel(page).getByRole('progressbar', { name: '发送额度使用率' })).toHaveAttribute(
      'value',
      '1',
    );
    await expect(panel(page).getByRole('progressbar', { name: '限流积压占用率' })).toHaveAttribute(
      'value',
      '2',
    );
    await expect(panel(page)).toContainText('积压已达容量');
    await expect(panel(page)).toContainText('最早消息已等待');
    await expect(row(page, chatKey)).toContainText('已限流');
    await expect(row(page, chatKey)).toContainText('积压 2/2');
    await page.getByRole('tab', { name: '设置', exact: true }).click();
    await expect(panel(page)).toBeVisible();
    await page.screenshot({ path: 'test-results/chat-rate-limit-observability.png' });
    await request.patch('/api/profiles/' + encoded, {
      data: { behavior: { rateLimit: { enabled: false } } },
    });
    await expect(panel(page)).toContainText('限流未启用');
    await expect.poll(async () => (await current())?.backlog.pendingMessages).toBe(0);
  } finally {
    await request.delete('/api/chats/' + encoded);
  }
});

test('服务端时钟校准倒计时，归零立即查询并等待服务端确认解除', async ({ page }) => {
  const start = Date.now();
  const retryAt = sampleTime + 4000;
  let release!: () => void;
  const confirmation = new Promise<void>((resolve) => {
    release = resolve;
  });
  let recoveryRequests = 0;
  await page.route('**/api/chats', async (route) => {
    const now = sampleTime + Date.now() - start;
    if (now >= retryAt) {
      recoveryRequests++;
      await confirmation;
      await route.fulfill({ json: [entry(key, snapshot({ sampledAt: now, used: 9, remaining: 1 }))] });
    } else {
      await route.fulfill({
        json: [entry(key, snapshot({ sampledAt: now, used: 10, remaining: 0, limited: true, retryAt }))],
      });
    }
  });
  try {
    await page.goto('/chats?chat=' + key);
    await expect(panel(page).getByText('已限流', { exact: true })).toBeVisible();
    const countdown = panel(page).locator('.chat-pressure-metric').nth(1).locator('strong');
    await expect(countdown).toContainText('后可发送');
    const first = await countdown.innerText();
    await expect.poll(() => countdown.innerText()).not.toBe(first);
    await expect(countdown).toHaveText('正在确认恢复额度…', { timeout: 7000 });
    await expect.poll(() => recoveryRequests).toBe(1);
    await expect(panel(page).getByText('已限流', { exact: true })).toBeVisible();
    release();
    await expect(panel(page).getByText('压力偏高', { exact: true })).toBeVisible();
    await expect(countdown).toHaveText('可发送');
    await expect(row(page)).toContainText('9/10');
  } finally {
    release();
  }
});

test('刷新失败标注旧数据，切换会话区分未启用、不可用与默认汇总', async ({ page }) => {
  let fail = false;
  const rows = [
    entry(key, snapshot()),
    entry('group:991241', snapshot({ enabled: false, used: 0, remaining: null })),
    entry('group:991242', null),
  ];
  await page.route('**/api/chats', (route) =>
    route.fulfill(fail ? { status: 503, json: { error: { message: '模拟状态刷新失败' } } } : { json: rows }),
  );
  await page.goto('/chats?chat=' + key);
  await expect(panel(page).getByText('压力偏高', { exact: true })).toBeVisible();
  await expect(panel(page)).toContainText('8 / 10');
  fail = true;
  await expect(panel(page).getByText('数据已过期', { exact: true })).toBeVisible({ timeout: 12000 });
  await expect(panel(page)).toContainText('8 / 10');
  await expect(row(page)).toContainText('数据已过期');
  fail = false;
  await expect(panel(page).getByText('压力偏高', { exact: true })).toBeVisible({ timeout: 8000 });
  await row(page, 'group:991241').locator('.chat-item').click();
  await expect(panel(page)).toContainText('限流未启用');
  await row(page, 'group:991242').locator('.chat-item').click();
  await expect(panel(page)).toContainText('状态不可用');
  await page.locator('.default-chat').click();
  await expect(panel(page)).toContainText('选择具体会话查看限流状态');
});

test('窄屏完整展示压力、恢复与积压，消息标签仍有可用空间', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // This layout assertion uses an exact age. Freeze only its monotonic elapsed
  // time; normal browser timers must keep running to load the application.
  await page.addInitScript(() => Object.defineProperty(performance, 'now', { value: () => 0 }));
  await page.route('**/api/chats', (route) =>
    route.fulfill({
      json: [
        entry(
          key,
          snapshot({
            used: 10,
            remaining: 0,
            limited: true,
            retryAt: sampleTime + 180000,
            backlog: { pendingMessages: 20, maxPendingMessages: 20, oldestMessageAt: sampleTime - 70000 },
          }),
        ),
      ],
    }),
  );
  await page.goto('/chats?chat=' + key + '&tab=messages');
  await expect(panel(page).getByText('已限流', { exact: true })).toBeVisible();
  await expect(panel(page)).toContainText('1分10秒');
  await expect(panel(page).getByText('额度恢复', { exact: true })).toBeVisible();
  expect(await panel(page).evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect((await page.locator('.chat-detail > .tab-content').boundingBox())!.height).toBeGreaterThan(150);
  await page.screenshot({ path: 'test-results/chat-rate-limit-observability-mobile.png' });
});
