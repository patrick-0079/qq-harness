import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

async function service(request: APIRequestContext) {
  const status = await (await request.get('/api/image-generation/service')).json();
  expect(status.ready).toBe(true);
  return new URL(status.consoleUrl).origin;
}

test('四个页面可在窄屏直接打开，预渲染和 React 接管一致', async ({ page, request }) => {
  const base = await service(request);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && /hydrat|react|content security policy/i.test(message.text()))
      errors.push(message.text());
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(base + '/api/balance', (route) =>
    route.fulfill({ json: { providers: [], checkedAt: Date.now() } }),
  );
  for (const [path, ready] of [
    ['/', '#connection'],
    ['/generate', '[name=model] option'],
    ['/settings', '#settings-form [name=maxConcurrency]'],
    ['/balance', '#refresh-balance'],
  ] as const) {
    const response = await page.goto(base + path);
    const html = await response!.text();
    expect(html).toContain('<h1>');
    const shared = html.match(/rel="modulepreload" href="(\/shared-[A-Z0-9]{8}\.js)"/)?.[1];
    expect(shared).toBeTruthy();
    expect(response!.headers()['cache-control']).toContain('no-store');
    const sharedScript = await request.get(base + shared);
    expect(sharedScript.ok()).toBe(true);
    expect(sharedScript.headers()['cache-control']).toContain('immutable');
    expect(html).not.toContain('type="password" value=');
    await expect(page.locator(ready).first()).toBeAttached();
    if (path === '/') await expect(page.locator(ready)).toHaveText('已连接');
    if (path === '/balance') await expect(page.locator(ready)).toBeEnabled();
    await expect.poll(() => page.locator('#nav-total').textContent()).toMatch(/^\d+$/);
    await expect(page.getByRole('link', { name: '运行设置', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: '✦ 生图工作台', exact: true })).toBeVisible();
    const dimensions = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth,
      window: innerWidth,
    }));
    expect.soft(dimensions.page, path).toBeLessThanOrEqual(dimensions.window + 1);
    await page.screenshot({ path: 'test-results/image-mobile-' + (path.slice(1) || 'tasks') + '.png' });
  }
  expect(errors).toEqual([]);
});

const task = {
  id: '12345678-1234-4234-8234-123456789abc',
  title: 'fixture',
  status: 'unknown',
  provider: 'liblib',
  presetName: 'fixture',
  createdAt: 100000,
  timing: { queueMs: 1, runMs: 0, totalMs: 1 },
  progress: 0,
  input: { body: { fixture: 'test' }, provider: 'liblib', submitPath: 'fixture' },
  events: [{ id: 1, time: 100000, kind: 'request', message: 'sample event' }],
};

async function simulateChanges(page: Page) {
  await page.addInitScript(() => {
    class MockSource extends EventTarget {
      onopen?: (event: Event) => void;
      notify = () => this.dispatchEvent(new Event('change'));
      constructor() {
        super();
        window.addEventListener('test-image-update', this.notify);
        queueMicrotask(() => this.onopen?.(new Event('open')));
      }
      close() {
        window.removeEventListener('test-image-update', this.notify);
      }
    }
    Object.defineProperty(window, 'EventSource', { value: MockSource });
  });
}

test('更新突发只补读一次，任务详情保留输入、焦点及展开的追踪', async ({ page, request }) => {
  const base = await service(request);
  const state = await (await request.get(base + '/api/state')).json();
  await simulateChanges(page);
  let reads = 0;
  let release!: () => void;
  const pending = new Promise<void>((done) => {
    release = done;
  });
  await page.route(base + '/api/state**', (route) =>
    route.fulfill({ json: { ...state, total: 1, tasks: [task] } }),
  );
  await page.route(base + '/api/tasks/' + task.id, async (route) => {
    const version = ++reads;
    if (version === 2) await pending;
    await route.fulfill({ json: { ...task, pollCount: version } });
  });
  await page.goto(base + '/');
  await page.locator('.task-title').click();
  const dialog = page.locator('#detail-dialog');
  await dialog.locator('summary').click();
  await expect(dialog.locator('details[open] pre')).toContainText('sample event');
  const uuid = dialog.locator('#reconcile-id');
  await uuid.fill('editing_draft');
  const burst = () =>
    page.evaluate(() => {
      for (let i = 0; i < 80; i++) window.dispatchEvent(new Event('test-image-update'));
    });
  try {
    await burst();
    await expect.poll(() => reads).toBe(2);
    await burst();
    await page.waitForTimeout(240);
    expect(reads).toBe(2);
  } finally {
    release();
  }
  await expect(dialog).toContainText('查询 3 次');
  expect(reads).toBe(3);
  await expect(uuid).toHaveValue('editing_draft');
  await expect(uuid).toBeFocused();
  await expect(dialog.locator('details[open] pre')).toContainText('sample event');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('搜索与分页切换不重建事件流，延迟旧响应不会覆盖新结果', async ({ page, request }) => {
  const base = await service(request);
  const state = await (await request.get(base + '/api/state')).json();
  let release!: () => void;
  const pending = new Promise<void>((done) => {
    release = done;
  });
  let streams = 0;
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/events') streams++;
  });
  const searches: string[] = [];
  await page.route(base + '/api/state**', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const term = params.get('q') ?? '';
    const offset = Number(params.get('offset') ?? 0);
    searches.push(term);
    if (term === 'slow') await pending;
    await route
      .fulfill({ json: { ...state, total: 35, offset, tasks: [{ ...task, title: term + '-' + offset }] } })
      .catch(() => {});
  });
  await page.goto(base + '/?q=first');
  await expect(page.locator('.task-title')).toHaveText('first-0');
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.locator('.task-title')).toHaveText('first-30');
  try {
    await page.locator('#search').fill('slow');
    await expect.poll(() => searches.includes('slow')).toBe(true);
    await page.locator('#search').fill('final');
    await expect(page.locator('.task-title')).toHaveText('final-0');
  } finally {
    release();
  }
  await page.locator('[data-filter="active"]').click();
  await expect.poll(() => searches.filter((q) => q === 'final').length).toBe(2);
  await expect(page.locator('.task-title')).toHaveText('final-0');
  expect(streams).toBe(1);
});

test('工作台批量请求中途失败只重试未确认项并复用请求编号', async ({ page, request }) => {
  const base = await service(request);
  const ids: string[] = [];
  await page.route(base + '/api/generation/tasks', (route) => {
    ids.push(route.request().postDataJSON().requestId);
    return ids.length === 2
      ? route.fulfill({ status: 503, json: { error: '测试受理失败' } })
      : route.fulfill({ json: { id: 'mock' } });
  });
  await page.goto(base + '/generate');
  await page.locator('[name=prompt]').fill('isolated batch');
  await page.locator('[name=count]').fill('3');
  await page.locator('#generate-submit').click();
  await expect(page.getByRole('alert')).toContainText('1 张已入队');
  await page.locator('#generate-submit').click();
  await expect(page.locator('#generation-status')).toHaveText('3 / 3 张已入队');
  expect(ids).toHaveLength(4);
  expect(ids[1]).toBe(ids[2]);
  expect(new Set(ids).size).toBe(3);
});
