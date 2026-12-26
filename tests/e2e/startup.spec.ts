import { expect, test } from '@playwright/test';

test('延迟总览不误报断联，事件流重连后恢复快照并区分实际适配器掉线', async ({ page }) => {
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (input !== '/api/events') return original(input, init);
      return new Response(
        new ReadableStream({
          start(controller) {
            const hello = 'event: hello\ndata: {"revision":0}\n\n';
            controller.enqueue(new TextEncoder().encode(hello.repeat(2)));
            window.addEventListener('test-disconnect', () => controller.close(), { once: true });
          },
        }),
      );
    };
  });
  let resolve!: () => void;
  const gate = new Promise<void>((done) => {
    resolve = done;
  });
  const api: string[] = [];
  let online = true;
  page.on('request', (request) => api.push(new URL(request.url()).pathname));
  await page.route('**/api/overview', async (route) => {
    await gate;
    await route.fulfill({
      json: {
        activePlugins: 4,
        running: 0,
        archived: 0,
        recent: [],
        adapter: { kind: '模拟适配器', connected: online },
      },
    });
  });
  await page.goto('/');
  const metric = page.locator('.metrics .metric-word');
  const connection = page
    .getByRole('complementary', { name: '工作台导航' })
    .getByRole('group', { name: /控制台实时更新/ });
  try {
    await expect(connection).toHaveAttribute('aria-live', 'polite');
    await expect(metric).toHaveText('连接中');
    await expect(connection).toContainText('已连接');
  } finally {
    resolve();
  }
  await expect(metric).toHaveText('已连接');
  expect(api.filter((path) => path === '/api/plugins')).toHaveLength(1);
  expect(api).not.toContain('/api/archives');
  expect(api).not.toContain('/api/chats');
  online = false;
  await page.evaluate(() => window.dispatchEvent(new Event('test-disconnect')));
  await expect(connection).toContainText('正在重连');
  await expect(metric).toHaveText('已连接');
  await expect(connection).toContainText('已连接');
  await expect(metric).toHaveText('未连接');
  expect(api.filter((path) => path === '/api/plugins')).toHaveLength(2);
  expect(api.filter((path) => path === '/api/overview')).toHaveLength(2);
});

test('插件快照短暂失败可以自动恢复', async ({ page }) => {
  let requests = 0;
  await page.route('**/api/plugins', async (route) => {
    if (++requests === 1) await route.fulfill({ status: 503, json: { error: { message: '暂时不可用' } } });
    else await route.continue();
  });
  await page.goto('/');
  await expect(page.getByRole('alert').filter({ hasText: '暂时不可用' })).toBeVisible();
  await expect(page.locator('.metrics .metric-word')).toHaveText('已连接');
  await expect(page.getByText('暂时不可用')).toHaveCount(0);
  expect(requests).toBe(2);
});

test('大目录仅请求可见行的扩展，定位后加载对应的新行', async ({ page }) => {
  const chats = Array.from({ length: 300 }, (_, i) => ({
    chatKey: 'group:' + (10000 + i),
    displayName: (i === 299 ? 'Z' : 'A') + i,
    name: '',
    online: true,
    allowed: true,
    configured: false,
    denied: false,
    lastText: '',
    unread: 0,
    messages: 0,
    pinnedAt: 0,
    rateLimit: null,
  }));
  await page.route('**/api/chats', (route) => route.fulfill({ json: chats }));
  const requested = new Set<string>();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/ui/contributions' && url.searchParams.get('page') === 'chatmanage')
      requested.add(url.searchParams.get('chat') ?? '');
  });
  await page.goto('/chats?chat=group:10000&tab=messages');
  await expect(page.locator('.directory-row')).toHaveCount(chats.length);
  await expect.poll(() => requested.has('group:10002')).toBe(true);
  expect(requested.size).toBeLessThan(30);
  expect(requested.has('group:10299')).toBe(false);
  await page.getByRole('button', { name: '跳到 Z 开头的会话' }).click();
  await expect.poll(() => requested.has('group:10299')).toBe(true);
  await page.getByLabel('选择 group:10299', { exact: true }).check();
  await expect(page.getByLabel('选择 group:10299', { exact: true })).toBeChecked();
});

test('控制台只长缓存带内容指纹的资源，入口和动态路由可以跟随部署更新', async ({ request }) => {
  const root = await request.get('/');
  const entry = (await root.text()).match(/src="(\/assets\/main-[\w-]{8}\.js)"/)?.[1];
  expect(entry).toBeTruthy();
  expect(root.headers()['cache-control']).toContain('no-cache');
  const script = await request.get(entry!);
  expect(script.ok()).toBe(true);
  expect(script.headers()['cache-control']).toContain('immutable');
  for (const path of ['/runtime.js', '/chats', '/assets/unknown-abcdefgh.js']) {
    const response = await request.get(path);
    expect(response.headers()['cache-control'] ?? '').not.toContain('immutable');
  }
});

test('首次总览读取失败后保留待确认状态，无需重载页面即可恢复', async ({ page }) => {
  let errors = true;
  await page.route('**/api/overview', (route) =>
    errors ? route.fulfill({ status: 503, json: { error: { message: 'unavailable' } } }) : route.continue(),
  );
  await page.goto('/');
  const metric = page.locator('.metrics .metric-word');
  await expect(metric).toHaveText('待确认');
  await expect(page.locator('.sidebar-connection')).toContainText('已连接');
  errors = false;
  await expect(metric).toHaveText('已连接', { timeout: 10000 });
  await expect(page.getByText('总览加载失败')).toHaveCount(0);
});
