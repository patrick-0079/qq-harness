import { expect, test, type Page } from '@playwright/test';
import type { Archive, ChatDirectoryEntry, RunDetail } from '../../packages/contracts/src/index.js';

const chatKey = 'group:10001';
const chatName = '长会话名称用于检查窄窗口中的标题与操作是否重叠';
const startedAt = new Date('2026-10-28T10:07:29Z').getTime();
const records: Archive[] = Array.from({ length: 61 }, (_, index) => ({
  id: `compact-fixture-${index + 1}`,
  chatKey,
  startedAt: startedAt - index * 60_000,
  endedAt: startedAt - index * 60_000 + 23_000,
  status: 'completed',
  sent: 0,
  reason: 'fixture 布局回归',
  trace: [],
  usage: { input: 120, output: 40 },
}));

async function mockRecords(page: Page) {
  await page.route('**/api/chats', async (route) => {
    const response = await route.fetch();
    const chats = (await response.json()) as ChatDirectoryEntry[];
    // Earlier cases intentionally replace the directory. This fixture must
    // own its selected chat so the long-title assertions cannot pass vacuously.
    const selected: ChatDirectoryEntry = {
      chatKey,
      alias: chatName,
      name: chatName,
      displayName: chatName,
      pinnedAt: 0,
      configured: true,
      admitted: true,
      allowed: true,
      denied: false,
      online: true,
      messages: 0,
      unread: 0,
      lastText: '',
      rateLimit: null,
    };
    await route.fulfill({
      response,
      json: [...chats.filter((chat) => chat.chatKey !== chatKey), selected],
    });
  });
  await page.route('**/api/archives?**', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const pageNumber = Number(params.get('page') ?? 1);
    const pageSize = Number(params.get('pageSize') ?? 30);
    const matches = records.filter(
      (record) =>
        (!params.get('query') || record.reason!.includes(params.get('query')!)) &&
        (!params.get('status') || record.status === params.get('status')),
    );
    await route.fulfill({
      json: {
        items: matches.slice((pageNumber - 1) * pageSize, pageNumber * pageSize),
        total: matches.length,
        page: pageNumber,
        pageSize,
      },
    });
  });
  await page.route('**/api/run-details/*', async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1)!);
    const detail: RunDetail = {
      version: 1,
      id,
      chatKey,
      startedAt,
      endedAt: startedAt + 23_000,
      status: 'completed',
      expiresAt: startedAt + 86_400_000,
      events: [
        {
          id: 'trigger',
          sequence: 1,
          kind: 'trigger',
          title: '长输入内容',
          at: startedAt,
          data: {
            text: 'long-unbroken-value-'.repeat(80) + '\n' + '多行输入内容\n'.repeat(40),
          },
        },
      ],
    };
    await route.fulfill({ json: detail });
  });
  await page.route('**/api/runs', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/conversation/queue', (route) => route.fulfill({ json: { items: [] } }));
}

for (const [width, height] of [
  [936, 524],
  [1280, 720],
  [400, 700],
] as const) {
  test(`${width}×${height} 运行列表与详情单屏切换，长内容只使用主内容滚动`, async ({ page, request }) => {
    await request.post('/api/plugins/run-inspector/enabled', { data: { enabled: true } });
    await page.setViewportSize({ width, height });
    await mockRecords(page);
    await page.goto('/chats?chat=' + chatKey);
    const detail = page.getByRole('region', { name: '运行详情' });
    await expect(page.locator('.run-select')).toHaveCount(30);
    await expect(page.locator('.chat-title h2')).toHaveText(chatName);
    await expect(detail).toBeHidden();
    await expect(page.locator('.composer')).toBeHidden();
    if (width <= 800) {
      await expect(page.locator('.chat-list')).toBeHidden();
      await expect(page.getByRole('button', { name: '切换会话', exact: true })).toBeVisible();
    }
    const pane = page.locator('.chat-detail > .tab-content');
    const paneBounds = (await pane.boundingBox())!;
    expect(paneBounds.height).toBeGreaterThan(150);
    expect(paneBounds.y + paneBounds.height).toBeLessThanOrEqual(height + 1);
    expect(
      await page.locator('.console-header').evaluate((header) => {
        const bounds = header.getBoundingClientRect();
        return (
          header.scrollWidth <= header.clientWidth + 1 &&
          bounds.right <= innerWidth + 1 &&
          [...header.querySelectorAll<HTMLElement>('button, select')]
            .filter((control) => control.getBoundingClientRect().width > 0)
            .every((control) => {
              const own = control.getBoundingClientRect();
              return (
                own.left >= bounds.left &&
                own.right <= bounds.right + 1 &&
                own.top >= bounds.top &&
                own.bottom <= bounds.bottom + 1 &&
                control.scrollWidth <= control.clientWidth + 1
              );
            })
        );
      }),
    ).toBe(true);
    if (width === 400) {
      expect(paneBounds.width).toBeGreaterThanOrEqual(300);
      expect((await page.locator('.app-sidebar').boundingBox())!.width).toBeLessThanOrEqual(64);
      const title = (await page.locator('.chat-title h2').boundingBox())!;
      expect(title.width).toBeGreaterThanOrEqual(160);
      expect(title.height).toBeLessThan(50);
    }
    await page.locator('.run-select').first().click();
    await expect(detail).toBeVisible();
    await expect(page.locator('.run-select').first()).toBeHidden();
    await expect(page.getByLabel('搜索运行记录')).toBeHidden();
    await expect(detail.getByText('长输入内容', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(
      await page.locator('.records-browser').evaluate((workspace) => {
        const bounds = workspace.getBoundingClientRect();
        const pane = workspace.closest('.tab-content')!;
        const paneBounds = pane.getBoundingClientRect();
        const nestedScrollers = [...workspace.querySelectorAll<HTMLElement>('*')].filter(
          (element) =>
            /auto|scroll/.test(getComputedStyle(element).overflowY) &&
            element.scrollHeight > element.clientHeight + 1,
        );
        return {
          fitsWidth:
            bounds.right <= paneBounds.right + 1 && workspace.scrollWidth <= workspace.clientWidth + 1,
          nestedScrollers: nestedScrollers.map((element) => element.className),
          mainScrolls: pane.scrollHeight > pane.clientHeight,
        };
      }),
    ).toEqual({ fitsWidth: true, nestedScrollers: [], mainScrolls: true });
    await page.screenshot({ path: `test-results/compact-run-detail-${width}.png` });
    await page.getByRole('button', { name: '返回运行列表', exact: true }).click();
    await expect(detail).toBeHidden();
    await expect(page.locator('.run-select')).toHaveCount(30);
    await page.screenshot({ path: `test-results/compact-run-list-${width}.png` });
    if (width === 400) {
      const preference = await page.evaluate(() => localStorage.getItem('qqh-nav-collapsed'));
      await page.setViewportSize({ width: 1280, height: 720 });
      await expect(page.locator('.console-shell')).not.toHaveClass(/nav-collapsed/);
      expect((await page.locator('.app-sidebar').boundingBox())!.width).toBeGreaterThan(64);
      expect(await page.evaluate(() => localStorage.getItem('qqh-nav-collapsed'))).toBe(preference);
    }
  });
}

test('从运行详情返回保留搜索、日期、结果、页码和列表滚动位置', async ({ page, request }) => {
  await request.post('/api/plugins/run-inspector/enabled', { data: { enabled: true } });
  await page.setViewportSize({ width: 936, height: 524 });
  await mockRecords(page);
  await page.goto('/chats?chat=' + chatKey);
  await page.getByLabel('搜索运行记录').fill('fixture');
  await page.getByLabel('运行状态筛选').selectOption('completed');
  await page.locator('.run-date-filter > summary').click();
  await page.getByLabel('运行开始日期', { exact: true }).fill('2026-01-01');
  await page.getByLabel('运行结束日期', { exact: true }).fill('2026-12-31');
  await page.locator('.run-date-filter > summary').click();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(page.getByRole('button', { name: '查看记录 compact-fixture-31', exact: true })).toBeVisible();
  const pane = page.locator('.chat-detail > .tab-content');
  await pane.evaluate((element) => {
    element.scrollTop = 400;
  });
  const savedScroll = await pane.evaluate((element) => element.scrollTop);
  expect(savedScroll).toBeGreaterThan(100);
  const visibleIndex = await page.locator('.run-select').evaluateAll((buttons) => {
    const pane = buttons[0]!.closest('.tab-content')!.getBoundingClientRect();
    return buttons.findIndex((button) => {
      const rect = button.getBoundingClientRect();
      return rect.top >= pane.top + 4 && rect.bottom <= pane.bottom - 4;
    });
  });
  expect(visibleIndex).toBeGreaterThanOrEqual(0);
  await page.locator('.run-select').nth(visibleIndex).click();
  await expect(page.getByRole('region', { name: '运行详情' })).toBeVisible();
  await page.getByRole('button', { name: '返回运行列表', exact: true }).click();
  await expect(page.getByLabel('搜索运行记录')).toHaveValue('fixture');
  await expect(page.getByLabel('运行状态筛选')).toHaveValue('completed');
  await expect(page.getByLabel('运行开始日期', { exact: true })).toHaveValue('2026-01-01');
  await expect(page.getByLabel('运行结束日期', { exact: true })).toHaveValue('2026-12-31');
  await expect(page.getByRole('button', { name: '查看记录 compact-fixture-31', exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: '查看记录 compact-fixture-1', exact: true })).toHaveCount(0);
  await expect
    .poll(async () => Math.abs((await pane.evaluate((element) => element.scrollTop)) - savedScroll))
    .toBeLessThan(2);
});

test('人工发送按需展开，收起后草稿保留', async ({ page }) => {
  await page.goto('/chats?chat=' + chatKey);
  await expect(page.locator('.composer')).toBeHidden();
  await page.locator('.chat-detail .action-menu > summary').click();
  await page.getByRole('button', { name: '人工发送', exact: true }).click();
  const input = page.locator('.composer textarea');
  await input.fill('保留在输入框内，不提交的草稿');
  await page.getByRole('button', { name: '收起输入框', exact: true }).click();
  await expect(input).toBeHidden();
  await page.locator('.chat-detail .action-menu > summary').click();
  await page.getByRole('button', { name: '人工发送', exact: true }).click();
  await expect(input).toHaveValue('保留在输入框内，不提交的草稿');
});
