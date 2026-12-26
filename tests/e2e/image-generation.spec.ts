import { expect, test } from '@playwright/test';
import path from 'node:path';
import sharp from 'sharp';

test('图片服务运行验收包中的代码，演示数据独立存放', async ({ request }) => {
  const service = await (await request.get('/api/image-generation/service')).json();
  expect(service.ready).toBe(true);
  expect(service.directory).toBe(path.resolve(process.env.HARNESS_E2E_RELEASE ?? '.', 'image-console'));
  expect(path.basename(service.dataDirectory)).toBe('mock-console');
  expect(service.dataDirectory.startsWith(service.directory + path.sep)).toBe(false);
});

test('chat persona image uploads, previews, selects from this chat, persists and clears without enabling generation', async ({
  page,
  request,
}) => {
  const chat = 'group:992411',
    other = 'group:992412';
  await request.patch('/api/config', { data: { acceptAllSessions: true } });
  for (const key of [chat, other]) {
    await request.patch('/api/chats/' + encodeURIComponent(key) + '/settings', { data: { online: true } });
    await request.patch('/api/image-generation/chat/' + encodeURIComponent(key), {
      data: { enabled: false, personaImage: null },
    });
  }
  await page.goto('/chats?chat=' + chat);
  await page.getByRole('tab', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: 'AI生图', exact: true }).click();
  const form = page.getByRole('region', { name: '会话AI生图' });
  await expect(form.getByText('尚未设置人设图', { exact: true })).toBeVisible();
  const png = await sharp({ create: { width: 32, height: 48, channels: 3, background: 'purple' } })
    .png()
    .toBuffer();
  await form
    .getByLabel('上传人设图', { exact: true })
    .setInputFiles({ name: 'persona.png', mimeType: 'image/png', buffer: png });
  const preview = form.getByRole('img', { name: '当前会话机器人人设图', exact: true });
  await expect(preview).toBeVisible();
  await expect
    .poll(() => preview.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth === 32))
    .toBe(true);
  expect(
    (await (await request.get('/api/image-generation/chat/' + encodeURIComponent(chat))).json()).personaImage,
  ).toBeNull();
  await form
    .getByLabel('人设图使用提示词', { exact: true })
    .fill('Use this picture for my own character only.');
  await form.getByRole('button', { name: '保存本会话生图', exact: true }).click();
  await expect(form.getByRole('status')).toHaveText('会话生图设置已保存');
  const saved = await (await request.get('/api/image-generation/chat/' + encodeURIComponent(chat))).json();
  expect(saved.enabled).toBe(false);
  expect(saved.personaImage.instruction).toBe('Use this picture for my own character only.');
  expect(
    (await (await request.get('/api/image-generation/chat/' + encodeURIComponent(other))).json())
      .personaImage,
  ).toBeNull();
  await page.reload();
  await page.getByRole('tab', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: 'AI生图', exact: true }).click();
  await expect(preview).toHaveAttribute('src', new RegExp(saved.personaImage.assetId));
  await expect(form.getByLabel('人设图使用提示词', { exact: true })).toHaveValue(
    'Use this picture for my own character only.',
  );
  const alternative = await (
    await request.post('/api/image-assets/' + encodeURIComponent(chat), {
      data: await sharp(png).flop().tint('green').png().toBuffer(),
      headers: { 'content-type': 'image/png' },
    })
  ).json();
  await page.reload();
  await page.getByRole('tab', { name: '设置', exact: true }).click();
  await page.getByRole('button', { name: 'AI生图', exact: true }).click();
  await form.getByLabel('从本会话图片选择', { exact: true }).selectOption(alternative.id);
  await expect(preview).toHaveAttribute('src', new RegExp(alternative.id));
  await form.getByRole('button', { name: '保存本会话生图', exact: true }).click();
  await expect(form.getByRole('status')).toHaveText('会话生图设置已保存');
  await page.screenshot({ path: 'test-results/image-generation-persona.png', fullPage: true });
  await form.getByRole('button', { name: '清除人设图', exact: true }).click();
  await expect(preview).toHaveCount(0);
  await form.getByRole('button', { name: '保存本会话生图', exact: true }).click();
  await expect(form.getByRole('status')).toHaveText('会话生图设置已保存');
  expect(
    (await (await request.get('/api/image-generation/chat/' + encodeURIComponent(chat))).json()).personaImage,
  ).toBeNull();
});

test('Image Console configures a ten-minute generation deadline independently of the monitoring reminder', async ({
  page,
  request,
}) => {
  const service = await (await request.get('/api/image-generation/service')).json();
  const base = new URL(service.consoleUrl).origin;
  const before = await (await request.get(base + '/api/settings')).json();
  try {
    await page.goto(base + '/settings');
    const deadline = page.getByRole('spinbutton', { name: '任务执行超时（分钟）', exact: false });
    await expect(deadline).toHaveValue('10');
    await expect(
      page.getByText(
        '默认十分钟，从开始执行起算，不含排队；超时判失败并释放并发。已提交但费用未知时保留额度，不自动重新生成。',
        { exact: true },
      ),
    ).toBeVisible();
    await deadline.fill('12');
    await page.getByRole('button', { name: '保存设置', exact: true }).click();
    await expect(page.locator('#settings-status')).toHaveText('设置已保存');
    const after = await (await request.get(base + '/api/settings')).json();
    expect(after.generationTimeoutMs).toBe(720000);
    expect(after.taskTimeoutMs).toBe(before.taskTimeoutMs);
    await page.reload();
    await expect(deadline).toHaveValue('12');
  } finally {
    await request.patch(base + '/api/settings', {
      data: { generationTimeoutMs: before.generationTimeoutMs },
    });
  }
});

test('Image Console lists readable failure causes and error codes without opening details or rendering upstream HTML', async ({
  page,
  request,
}) => {
  const service = await (await request.get('/api/image-generation/service')).json();
  const base = new URL(service.consoleUrl).origin;
  const state = await (await request.get(base + '/api/state')).json();
  const task = {
    id: '12345678-1234-4234-8234-123456789abc',
    title: 'mock region rejection',
    status: 'failed',
    presetName: 'mock',
    modelName: 'GPT Image 2',
    provider: 'openai',
    createdAt: Date.now(),
    timing: { queueMs: 0, runMs: 1000, totalMs: 1000 },
    images: [],
    videos: [],
    files: [],
    errorCode: 'unsupported_country_region_territory',
    failureReason: 'OpenAI 拒绝请求：当前访问地区不受支持',
    lastError: 'OpenAI 请求失败（403 / unsupported_country_region_territory）',
  };
  state.tasks = [
    task,
    {
      ...task,
      id: '22345678-1234-4234-8234-123456789abc',
      title: 'mock upstream text',
      errorCode: undefined,
      failureReason: undefined,
      lastError: '<img src=x onerror=alert(1)> upstream failure',
    },
  ];
  state.total = 2;
  state.stats.counts.failed = 2;
  await page.route(base + '/api/state**', (route) => route.fulfill({ json: state }));
  await page.goto(base + '/');
  await expect(page.getByRole('columnheader', { name: '失败原因', exact: true })).toBeVisible();
  const row = page
    .getByRole('row')
    .filter({ has: page.getByRole('button', { name: 'mock region rejection', exact: true }) });
  await expect(row.locator('.task-failure')).toContainText('当前访问地区不受支持');
  await expect(row.locator('.task-failure')).toContainText('unsupported_country_region_territory');
  await expect(page.locator('.task-failure').last()).toContainText(
    '<img src=x onerror=alert(1)> upstream failure',
  );
  await expect(page.locator('.task-failure img')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/image-console-failure-reasons.png', fullPage: true });
});

test('balance page refreshes on entry and once per visible minute, preserves separate provider states', async ({
  page,
  request,
}) => {
  const service = await (await request.get('/api/image-generation/service')).json();
  const base = new URL(service.consoleUrl).origin;
  let queries = 0;
  const now = new Date('2026-11-03T07:00:00Z');
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now);
  await page.route(base + '/api/balance', async (route) => {
    queries++;
    await route.fulfill({
      json: {
        checkedAt: Date.now(),
        providers: [
          {
            id: 'liblib',
            unit: 'points',
            status: 'available',
            balance: queries === 1 ? 0 : 425,
            observedAt: Date.now(),
            note: '任务接口返回，可能为任务结算时余额',
          },
          {
            id: 'openai',
            unit: 'USD',
            status: 'unsupported',
            balance: null,
            spent: 0.020492,
            spentTaskCount: 2,
            unsettledTaskCount: 1,
            spendScope: '本控制台中当前凭据的任务记录，不包含其他应用的消耗。',
            message: '无法自动读取余额，显示已消耗金额估算。',
          },
        ],
      },
    });
  });
  await page.goto(base + '/balance');
  await expect(page.locator('#liblib-status')).toHaveText('已查询');
  await expect(page.locator('#liblib-amount')).toHaveText('0');
  await expect(page.locator('#openai-status')).toHaveText('已消耗金额');
  await expect(page.locator('#openai-amount')).toHaveText('0.020492');
  await expect(page.locator('#openai-label')).toHaveText('已消耗金额（估算）');
  await expect(page.locator('#openai-card')).toContainText('不包含其他应用的消耗');
  await expect(page.locator('#openai-card')).toContainText('1 个任务费用尚未确认');
  expect(queries).toBe(1);
  await page.clock.runFor(59999);
  expect(queries).toBe(1);
  await page.clock.runFor(1);
  await expect(page.locator('#liblib-amount')).toHaveText('425');
  expect(queries).toBe(2);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.runFor(120000);
  expect(queries).toBe(2);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => queries).toBe(3);
  await page.getByRole('button', { name: '立即刷新' }).click();
  await expect.poll(() => queries).toBe(4);
  await expect(page.locator('#refresh-balance')).toBeEnabled();
  await page.screenshot({ path: 'test-results/image-console-balances.png', fullPage: true });
});

test('all Image Console pages show docs and count unfinished tasks without replacing edited settings', async ({
  page,
  request,
}) => {
  const service = await (await request.get('/api/image-generation/service')).json();
  const base = new URL(service.consoleUrl).origin;
  const state = await (await request.get(base + '/api/state')).json();
  state.stats.counts = {
    ...state.stats.counts,
    queued: 1,
    preparing: 0,
    submitting: 0,
    running: 2,
    unknown: 1,
    attention: 0,
    succeeded: 99,
    failed: 10,
    cancelled: 3,
  };
  state.stats.total = 117;
  state.stats.active = 3;
  await page.route(base + '/api/state**', (route) => route.fulfill({ json: state }));
  await page.route(base + '/api/unfinished', (route) =>
    route.fulfill({ json: { counts: state.stats.counts } }),
  );
  await page.route(base + '/api/balance', (route) =>
    route.fulfill({ json: { checkedAt: Date.now(), providers: [] } }),
  );
  for (const path of ['/generate', '/', '/settings', '/balance']) {
    await page.goto(base + path);
    await expect(page.locator('#nav-total')).toHaveText('4');
    await expect(page.getByRole('link', { name: /LiblibAI 文档/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /OpenAI 文档/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /渠道余额/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await page.goto(base + '/settings');
  await page.locator('[name=promptInjection]').fill('unsaved local mock value');
  await page.clock.install();
  await page.clock.runFor(3500);
  await expect(page.locator('[name=promptInjection]')).toHaveValue('unsaved local mock value');
  await expect(page.locator('#nav-total')).toHaveText('4');
});

test('图片任务页等待预设和状态就绪后才允许新建，慢请求不会吞掉首次点击', async ({ page, request }) => {
  const base = new URL((await (await request.get('/api/image-generation/service')).json()).consoleUrl).origin;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const state = await (await request.get(base + '/api/state?limit=30')).json();
  state.settings.hasOpenaiApiKey = true;
  await page.route(base + '/api/state**', (route) => route.fulfill({ json: state }));
  await page.route(base + '/api/presets', async (route) => {
    await blocked;
    await route.continue();
  });
  await page.goto(base + '/', { waitUntil: 'commit' });
  const button = page.locator('#new-task');
  try {
    await expect(page.locator('#connection')).toHaveText('已连接');
    await expect(button).toBeDisabled();
    await expect(page.locator('[data-action="new"]')).toBeDisabled();
  } finally {
    release();
  }
  await expect(button).toBeEnabled();
  await expect(page.locator('[data-action="new"]')).toBeEnabled();
  await button.click();
  await expect(page.locator('#create-dialog')).toBeVisible();
  await page.unrouteAll({ behavior: 'wait' });
});

test('Image Console configures masked OpenAI credentials and creates text and reference-image tasks with USD usage', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const service = await (await request.get('/api/image-generation/service')).json(),
    base = new URL(service.consoleUrl).origin;
  const previous = await (await request.get(base + '/api/generation/settings')).json();
  const png = await sharp({ create: { width: 16, height: 8, channels: 3, background: 'green' } })
    .png()
    .toBuffer();
  try {
    await page.goto(base + '/settings');
    const form = page.locator('#settings-form');
    await form.locator('[name=openaiApiKey]').fill('sk-browser-fixture-only-key');
    await form.locator('[name=textModel]').selectOption('gpt-image-2.5-flare');
    await form.locator('[name=imageModel]').selectOption('gpt-image-1.5');
    await form.locator('[name=openaiQuality]').selectOption('high');
    await form.getByRole('button', { name: '保存设置', exact: true }).click();
    await expect(page.locator('#settings-status')).toHaveText('设置已保存');
    await expect(form.locator('[name=openaiApiKey]')).toHaveValue('');
    const publicSettings = await (await request.get(base + '/api/settings')).json();
    expect(publicSettings.hasOpenaiApiKey).toBe(true);
    expect(JSON.stringify(publicSettings)).not.toContain('sk-browser-fixture-only-key');
    await page.reload();
    await expect(page.locator('#openai-credential-status')).toContainText('已配置');
    await page.getByRole('link', { name: '返回任务列表' }).click();
    for (const editing of [false, true]) {
      const title = editing ? 'browser GPT reference fixture' : 'browser GPT text fixture';
      await page.locator('#new-task').click();
      await page.locator('#preset').selectOption('openai');
      await page.locator('#openai-model').selectOption(editing ? 'gpt-image-1.5' : 'gpt-image-2.5-flare');
      await page.locator('#openai-quality').selectOption('high');
      await page.locator('#create-form [name=title]').fill(title);
      await page.locator('#prompt').fill('mock image request');
      if (editing)
        await page
          .locator('#openai-reference')
          .setInputFiles({ name: 'reference.png', mimeType: 'image/png', buffer: png });
      const pending = page.waitForResponse(
        (r) => r.url() === base + '/api/generation/tasks' && r.request().method() === 'POST',
      );
      await page.locator('#create-submit').click();
      const accepted = await (await pending).json();
      await expect
        .poll(async () => {
          const t = await (await request.get(base + '/api/tasks/' + accepted.id)).json();
          return t.status + ':' + t.archiveStatus;
        })
        .toBe('succeeded:complete');
      const task = await (await request.get(base + '/api/tasks/' + accepted.id)).json();
      expect(task.input.submitPath).toBe(editing ? '/v1/images/edits' : '/v1/images/generations');
      expect(task.integration.quality).toBe('high');
      expect(task.output.costUSD).toBeGreaterThan(0);
      expect(task.output.pointsCost).toBeUndefined();
      expect((await request.get(base + task.files[0].url)).status()).toBe(200);
      const created = page.locator(`.task-title[data-detail="${accepted.id}"]`);
      await expect(created).toHaveText(title);
      await expect(page.getByRole('row').filter({ has: created })).toContainText('USD');
      await page.locator('#openai-reference').setInputFiles([]);
    }
    await page.screenshot({ path: 'test-results/image-console-openai-tasks.png', fullPage: true });
  } finally {
    await request.patch(base + '/api/generation/settings', { data: previous });
    await request.patch(base + '/api/settings', { data: { clearOpenaiCredentials: true } });
  }
});
test.use({ trace: 'retain-on-failure' });

test('2.6 defaults and the image playground create animated text/reference GIFs with preserved frames', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const service = await (await request.get('/api/image-generation/service')).json();
  const base = new URL(service.consoleUrl).origin;
  const previous = await (await request.get(base + '/api/generation/settings')).json();
  const credentials = await (await request.get(base + '/api/settings')).json();
  try {
    if (!credentials.hasOpenaiApiKey)
      await request.patch(base + '/api/settings', { data: { openaiApiKey: 'sk-gif-browser-mock-only' } });
    await request.patch(base + '/api/generation/settings', {
      data: { textModel: 'gpt-image-2.6-flare', imageModel: 'gpt-image-2.6-flare' },
    });
    await page.goto(base + '/generate');
    const form = page.locator('#generation-form');
    await expect(form.locator('[name=model]')).toHaveValue('gpt-image-2.6-flare');
    await form.locator('[name=outputFormat]').selectOption('gif');
    await expect(form.locator('[name=stream]')).toBeDisabled();
    await expect(form.locator('[name=outputCompression]')).toBeDisabled();
    await expect(page.locator('#gif-parameters')).toBeVisible();
    await form.locator('[name=frameCount]').fill('3');
    await form.locator('[name=frameDurationMs]').fill('140');
    await form.locator('[name=quality]').selectOption('low');
    await form.locator('[name=complexity]').selectOption('medium');
    const png = await sharp({ create: { width: 16, height: 8, channels: 3, background: 'green' } })
      .png()
      .toBuffer();
    for (const editing of [false, true]) {
      if (editing)
        await form
          .locator('[name=references]')
          .setInputFiles({ name: 'still.png', mimeType: 'image/png', buffer: png });
      await form.locator('[name=prompt]').fill(editing ? 'Animate this reference' : 'A bouncing ball loop');
      const accepted = page.waitForResponse(
        (r) => r.url() === base + '/api/generation/tasks' && r.request().method() === 'POST',
      );
      await page.locator('#generate-submit').click();
      const id = (await (await accepted).json()).id;
      await expect
        .poll(async () => (await (await request.get(base + '/api/tasks/' + id)).json()).status)
        .toBe('succeeded');
      const task = await (await request.get(base + '/api/tasks/' + id)).json();
      expect(task.input.submitPath).toBe('/v1/images/' + (editing ? 'edits' : 'generations'));
      expect(task.input.body).toMatchObject({
        model: 'gpt-image-2.6-flare',
        output_format: 'gif',
        frame_count: 3,
        frame_duration_ms: 140,
        complexity: 'medium',
      });
      expect(task.files[0]).toMatchObject({ contentType: 'image/gif', frames: 3, durationMs: 420 });
      const download = await request.get(base + task.files[0].url);
      expect(download.headers()['content-type']).toContain('image/gif');
      expect((await sharp(await download.body(), { animated: true }).metadata()).pages).toBe(3);
    }
    await expect(page.locator('#generation-gallery')).toContainText('GIF 3帧');
    await page.screenshot({ path: 'test-results/image-console-gif.png', fullPage: true });
    await form.locator('[name=model]').selectOption('gpt-image-1.5');
    await expect(form.locator('[name=outputFormat]')).toHaveValue('png');
    await expect(page.locator('#gif-parameters')).toBeHidden();
  } finally {
    await request.patch(base + '/api/generation/settings', { data: previous });
    if (!credentials.hasOpenaiApiKey)
      await request.patch(base + '/api/settings', { data: { clearOpenaiCredentials: true } });
  }
});

test('standalone image playground supports advanced edits, stream previews and supplier proxy settings', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const service = await (await request.get('/api/image-generation/service')).json(),
    base = new URL(service.consoleUrl).origin;
  const runtime = await (await request.get(base + '/api/settings')).json();
  // Other playground tests use the same isolated service. Wait for this test's
  // own jobs before clearing its mock credentials, so FIFO never stalls on them.
  const existingIds = new Set<string>(
    (
      await (await request.get(base + '/api/state?tag=image-console%3Aplayground&limit=100')).json()
    ).tasks.map((task: { id: string }) => task.id),
  );
  const reference = await sharp({ create: { width: 16, height: 8, channels: 3, background: 'green' } })
    .png()
    .toBuffer();
  const guide = await sharp({
    create: { width: 16, height: 8, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .png()
    .toBuffer();
  try {
    await request.patch(base + '/api/settings', { data: { openaiApiKey: 'sk-playground-mock-only-key' } });
    await page.goto(base + '/settings');
    const settings = page.locator('#settings-form');
    await settings.locator('[name=openaiProxy]').fill('127.0.0.1:19097');
    await settings.locator('[name=liblibProxy]').fill('');
    await settings.getByRole('button', { name: '保存设置', exact: true }).click();
    await expect(page.locator('#settings-status')).toHaveText('设置已保存');
    expect((await (await request.get(base + '/api/settings')).json()).openaiProxy).toBe(
      'http://127.0.0.1:19097',
    );
    await page.getByRole('link', { name: '✦ 生图工作台', exact: true }).click();
    await expect(page).toHaveURL(base + '/generate');
    const form = page.locator('#generation-form');
    await form.locator('[name=model]').selectOption('gpt-image-2.5-flare');
    await form.locator('[name=prompt]').fill('mock playground edit');
    await form.locator('[name=references]').setInputFiles([
      { name: 'one.png', mimeType: 'image/png', buffer: reference },
      { name: 'two.png', mimeType: 'image/png', buffer: reference },
    ]);
    await form.locator('[name=quality]').selectOption('max');
    await form.locator('[name=size]').selectOption('custom');
    await form.locator('[name=width]').fill('1536');
    await form.locator('[name=height]').fill('1024');
    await form.locator('[name=background]').selectOption('transparent');
    await form.locator('[name=outputFormat]').selectOption('webp');
    await form.locator('[name=outputCompression]').fill('80');
    await form.locator('[name=editGuide]').selectOption('markup');
    await form
      .locator('[name=guide]')
      .setInputFiles({ name: 'markup.png', mimeType: 'image/png', buffer: guide });
    await form.locator('summary').click();
    await form.locator('[name=stream]').check();
    await form.locator('[name=partialImages]').selectOption('2');
    const response = page.waitForResponse(
      (r) => r.url() === base + '/api/generation/tasks' && r.request().method() === 'POST',
    );
    await form.getByRole('button', { name: '生成图片 ↗', exact: true }).click();
    const taskId = (await (await response).json()).id;
    await expect
      .poll(async () => (await (await request.get(base + '/api/tasks/' + taskId)).json()).status)
      .toBe('succeeded');
    const task = await (await request.get(base + '/api/tasks/' + taskId)).json();
    expect(task.partialImages).toBe(2);
    expect(task.files).toHaveLength(1);
    expect(task.files[0].contentType).toBe('image/webp');
    expect(task.integration.references).toHaveLength(2);
    expect(task.integration.markup).toBeTruthy();
    expect(task.integration.options).toMatchObject({
      background: 'transparent',
      outputFormat: 'webp',
      outputCompression: 80,
      stream: true,
      partialImages: 2,
    });
    expect(task.input.body).toMatchObject({
      quality: 'max',
      size: '1536x1024',
      output_format: 'webp',
      output_compression: 80,
    });
    await expect(page.locator('#generation-gallery')).toContainText('已完成');
    await expect(page.locator('#generation-gallery')).toContainText('USD');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole('heading', { name: '从想法到图像。', exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: 'test-results/image-console-playground.png', fullPage: true });
    await form.locator('[name=model]').selectOption('gpt-image-1.5');
    await form.locator('[name=inputFidelity]').selectOption('high');
    await form.locator('[name=editGuide]').selectOption('mask');
    await form
      .locator('[name=guide]')
      .setInputFiles({ name: 'mask.png', mimeType: 'image/png', buffer: guide });
    await form.locator('[name=quality]').selectOption('high');
    await form.locator('[name=size]').selectOption('1024x1024');
    await form.locator('[name=stream]').uncheck();
    await form.locator('[name=outputFormat]').selectOption('png');
    await form.locator('[name=count]').fill('2');
    await form.getByRole('button', { name: '生成图片 ↗', exact: true }).click();
    await expect(page.locator('#generation-status')).toContainText('2 / 2');
    await expect
      .poll(async () => {
        const state = await (
          await request.get(base + '/api/state?tag=image-console%3Aplayground&limit=100')
        ).json();
        return state.tasks.filter(
          (t: { id: string; status: string }) => !existingIds.has(t.id) && t.status === 'succeeded',
        ).length;
      })
      .toBe(3);
  } finally {
    await request.patch(base + '/api/settings', {
      data: {
        openaiProxy: runtime.openaiProxy ?? '',
        liblibProxy: runtime.liblibProxy ?? '',
        clearOpenaiCredentials: true,
      },
    });
  }
});

test('Console 是独立服务，运行设置为独立页面；QQ 会话管理额度和 Agent 提示词', async ({
  page,
  request,
  context,
}) => {
  test.setTimeout(60000);
  const chat = 'group:992401',
    other = 'group:992402';
  await request.put('/api/system/presence', {
    data: { state: 'online', requestId: 'generation-e2e-online' },
  });
  await request.patch('/api/config', { data: { acceptAllSessions: true } });
  await request.patch('/api/image-generation/settings', {
    data: { enabled: false, quota: null, chatQuota: null },
  });
  const service = await (await request.get('/api/image-generation/service')).json(),
    base = new URL(service.consoleUrl).origin;
  const initial = await (await request.get('/api/image-generation/settings')).json();
  await request.patch(base + '/api/settings', { data: { clearCredentials: true } });
  let consolePage;
  try {
    await page.goto('/settings/model');
    const global = page.getByRole('region', { name: 'AI生图设置' });
    await expect(global.getByLabel('启用全局生图', { exact: true })).not.toBeChecked();
    [consolePage] = await Promise.all([
      context.waitForEvent('page'),
      global.getByRole('link', { name: '打开 Image Console 运行设置' }).click(),
    ]);
    await expect(consolePage).toHaveURL(base + '/settings');
    await expect(consolePage.getByRole('heading', { name: '运行设置', exact: true })).toBeVisible();
    await expect(consolePage.locator('dialog')).toHaveCount(0);
    await expect(consolePage.locator('[name=aspect]')).toHaveCount(0);
    await expect(consolePage.getByText(/QQ Harness|指定会话|Agent|默认会话额度/)).toHaveCount(0);
    const form = consolePage.locator('#settings-form');
    await expect(form.getByRole('table', { name: '生图模型价格' }).getByRole('row')).toHaveCount(24);
    await expect(form.locator('#model-prices')).toContainText('GPT Image 2.6 Flare');
    await expect(form.locator('#model-prices')).toContainText('GPT Image 2.5 Sunburst');
    await expect(form.locator('#model-prices')).toContainText('USD / 100万 token');
    await expect(form.locator('#model-prices')).toContainText('29 积分/张');
    await expect(form.locator('#model-prices')).toContainText('58 积分/张');
    await form.locator('[name=accessKey]').fill('browser-image-access-fixture');
    await form.locator('[name=secretKey]').fill('browser-image-secret-fixture');
    await form.locator('[name=maxConcurrency]').fill('2');
    await form.locator('[name=textModel]').selectOption('kontext-pro');
    await form.locator('[name=imageModel]').selectOption('libedit-v2');
    await form.locator('[name=promptInjection]').fill('二次元风格，不要生成 nsfw 的内容，柔和光线');
    await form.getByRole('button', { name: '保存设置', exact: true }).click();
    await expect(consolePage.locator('#settings-status')).toHaveText('设置已保存');
    await expect(consolePage).toHaveURL(base + '/settings');
    await expect(form.locator('[name=accessKey]')).toHaveValue('');
    await consolePage.reload();
    await expect(form.locator('[name=textModel]')).toHaveValue('kontext-pro');
    await expect(form.locator('[name=promptInjection]')).toHaveValue(
      '二次元风格，不要生成 nsfw 的内容，柔和光线',
    );
    await consolePage.getByRole('heading', { name: '运行设置', exact: true }).scrollIntoViewIfNeeded();
    await consolePage.screenshot({ path: 'test-results/image-console-settings-page.png' });
    await consolePage.getByRole('link', { name: '返回任务列表' }).click();
    await expect(consolePage).toHaveURL(base + '/');
    await consolePage.locator('#new-task').click();
    await expect(consolePage.locator('#aspect')).toHaveValue('auto');
    await consolePage.locator('#prompt').fill('browser automatic direction fixture');
    const automaticResponse = consolePage.waitForResponse(
      (r) => r.url() === base + '/api/tasks' && r.request().method() === 'POST',
    );
    await consolePage.locator('#create-submit').click();
    const automaticId = (await (await automaticResponse).json()).tasks[0].id;
    const automaticTask = await (await request.get(base + '/api/tasks/' + automaticId)).json();
    expect(['landscape', 'portrait']).toContain(automaticTask.input.body.generateParams.aspectRatio);
    await consolePage.locator('#new-task').click();
    await consolePage.locator('#aspect').selectOption('portrait');
    const portraitResponse = consolePage.waitForResponse(
      (r) => r.url() === base + '/api/tasks' && r.request().method() === 'POST',
    );
    await consolePage.locator('#create-submit').click();
    const portraitId = (await (await portraitResponse).json()).tasks[0].id;
    expect(
      (await (await request.get(base + '/api/tasks/' + portraitId)).json()).input.body.generateParams
        .aspectRatio,
    ).toBe('portrait');
    await expect(consolePage.locator('#aspect')).toHaveValue('auto');
    await consolePage.getByRole('link', { name: '运行设置', exact: true }).click();
    await expect(consolePage).toHaveURL(base + '/settings');
    await global.getByLabel('启用全局生图', { exact: true }).check();
    await global.getByRole('button', { name: '保存 QQ 生图配置', exact: true }).click();
    await expect(global.getByRole('status').first()).toContainText('启用前请填写');
    await global.getByLabel('全局生图窗口（分钟）', { exact: true }).fill('1');
    await global.getByLabel('全局生图上限（张）', { exact: true }).fill('2');
    await global.getByLabel('默认会话生图窗口（分钟）', { exact: true }).fill('1');
    await global.getByLabel('默认会话生图上限（张）', { exact: true }).fill('3');
    await global.getByLabel('Agent 生图能力提示词', { exact: true }).fill('QQ default capability');
    await global.getByRole('button', { name: '保存 QQ 生图配置', exact: true }).click();
    await expect(global.getByRole('status').first()).toHaveText('QQ 生图配置已保存');
    const saved = await (await request.get('/api/image-generation/settings')).json();
    expect(saved).toMatchObject({
      enabled: true,
      quota: { windowMinutes: 1, maxImages: 2 },
      chatQuota: { windowMinutes: 1, maxImages: 3 },
    });
    const standalone = await (await request.get(base + '/api/generation/settings')).json();
    expect(standalone).not.toHaveProperty('agentPrompts');
    expect(standalone).not.toHaveProperty('aspect');
    expect(standalone).not.toHaveProperty('chatQuota');
    expect((await request.get(base + '/api/qqharness/settings')).status()).toBe(404);
    await page.goto('/chats?chat=' + chat);
    await page.getByRole('tab', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: 'AI生图', exact: true }).click();
    const local = page.getByRole('region', { name: '会话AI生图' });
    await expect(local.getByLabel('允许本会话生图', { exact: true })).not.toBeChecked();
    await local.getByLabel('使用默认会话额度', { exact: true }).uncheck();
    await local.getByLabel('本会话生图窗口（分钟）', { exact: true }).fill('1');
    await local.getByLabel('本会话生图上限（张）', { exact: true }).fill('1');
    await local.getByLabel('使用默认 Agent 提示词', { exact: true }).uncheck();
    await local
      .getByLabel('Agent 生图能力提示词', { exact: true })
      .fill('Only this chat: generate_image is available');
    await local.getByLabel('允许本会话生图', { exact: true }).check();
    await local.getByRole('button', { name: '保存本会话生图', exact: true }).click();
    await expect(local.getByRole('status')).toHaveText('会话生图设置已保存');
    await page.reload();
    await page.getByRole('tab', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: 'AI生图', exact: true }).click();
    await expect(local.getByLabel('本会话生图上限（张）', { exact: true })).toHaveValue('1');
    await expect(local.getByLabel('Agent 生图能力提示词', { exact: true })).toHaveValue(
      'Only this chat: generate_image is available',
    );
    expect(
      (await (await request.get('/api/chats/' + other + '/settings')).json()).imageGeneration.enabled,
    ).toBe(false);
    const runTool = async (prompt: string) => {
      const response = await request.post('/api/runs', {
        data: {
          mode: 'command.direct',
          partitionKey: chat,
          input: { chatKey: chat, tool: 'generate_image', args: { prompt } },
        },
      });
      expect(response.status()).toBe(201);
      const { id } = await response.json();
      await expect
        .poll(
          async () =>
            (await (await request.get('/api/status')).json()).runs.find((r: { id: string }) => r.id === id)
              ?.status,
        )
        .toBe('completed');
      const receipt = (await (await request.get('/api/status')).json()).runs.find(
        (r: { id: string }) => r.id === id,
      ).result;
      if (!receipt.taskId || receipt.isError) return receipt;
      expect(receipt.autoSend).toBe(true);
      await expect
        .poll(async () => {
          const state = await (await request.get('/api/image-generation/status?chatKey=' + chat)).json();
          return state.tasks.find((t: { id: string }) => t.id === receipt.taskId)?.delivery;
        })
        .toBe('sent');
      const state = await (await request.get('/api/image-generation/status?chatKey=' + chat)).json();
      const completed = state.tasks.find((t: { id: string }) => t.id === receipt.taskId);
      expect(completed.deliveryRunId).not.toBe(id);
      expect(completed.archived).toBe(true);
      return { ...receipt, ...completed, sent: completed.delivery === 'sent' };
    };

    const completed = await runTool('An orange cat');
    expect(completed).toMatchObject({ sent: true, state: 'succeeded', tags: ['qqharness', chat] });
    expect((await runTool('A green tree')).error).toContain('会话生图额度');
    const remote = await (await request.get(base + '/api/state?tag=' + encodeURIComponent(chat))).json();
    expect(remote.tasks.some((t: { id: string }) => t.id === completed.id)).toBe(true);
    await page.getByRole('tab', { name: 'AI生图', exact: true }).click();
    const monitor = page.getByRole('region', { name: '会话AI生图任务' });
    await expect(monitor.getByRole('table', { name: '生图额度' })).toContainText('1 / 1');
    await expect(monitor.getByRole('table', { name: '最近生图任务' })).toContainText(completed.id);
    await page.getByRole('tab', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: 'AI生图', exact: true }).click();
    await local.getByLabel('允许本会话生图', { exact: true }).uncheck();
    await local.getByRole('button', { name: '保存本会话生图', exact: true }).click();
    await expect(local.getByRole('status')).toHaveText('会话生图设置已保存');
    expect((await runTool('A blue sky')).isError).toBe(true);
    expect((await (await request.get('/api/image-generation/chat/' + chat)).json()).quota).toEqual({
      windowMinutes: 1,
      maxImages: 1,
    });
    await page.screenshot({ path: 'test-results/image-generation-session.png', fullPage: true });
  } finally {
    await request
      .patch('/api/image-generation/settings', {
        data: { enabled: false, agentPrompts: initial.agentPrompts },
        timeout: 2000,
      })
      .catch(() => {});
    await request.delete('/api/profiles/' + chat, { timeout: 2000 }).catch(() => {});
    await consolePage?.close().catch(() => {});
  }
});

test('会话 AI生图页签展示本会话队列，切换会话隔离任务，旧入口重定向', async ({ page }) => {
  await page.route('**/api/image-generation/status?chatKey=*', (route) => {
    const second = new URL(route.request().url()).searchParams.get('chatKey') === 'group:10002';
    return route.fulfill({
      json: {
        backend: 'mock',
        enabled: true,
        available: true,
        reason: '',
        queue: {
          concurrency: 2,
          active: 1,
          queued: 1,
          chatActive: second ? 0 : 1,
          chatQueued: second ? 0 : 1,
        },
        global: {
          configured: true,
          windowMinutes: 5,
          maxImages: 10,
          used: 2,
          pending: 2,
          remaining: 8,
          retryAt: null,
        },
        chat: {
          configured: true,
          windowMinutes: 5,
          maxImages: 5,
          used: second ? 0 : 2,
          pending: second ? 0 : 2,
          remaining: second ? 5 : 3,
          retryAt: null,
        },
        tasks: second
          ? []
          : [
              {
                id: 'progress-fixture',
                model: 'kontext-pro',
                state: 'pending',
                submittedAt: Date.now(),
                delivery: 'none',
                autoSend: true,
                progress: 0.4,
                providerStatus: 2,
                archived: false,
                archiveError: false,
              },
              {
                id: 'queued-fixture',
                model: 'star3',
                state: 'queued',
                submittedAt: Date.now(),
                delivery: 'none',
                autoSend: true,
                queuePosition: 1,
                archived: false,
                archiveError: false,
              },
              {
                id: 'failed-fixture',
                model: 'star3',
                state: 'failed',
                submittedAt: Date.now(),
                delivery: 'none',
                autoSend: false,
                archived: false,
                archiveError: false,
                failure: {
                  stage: 'submit',
                  code: '100052',
                  message: '提示词未通过供应商安全审核',
                  at: Date.now(),
                },
              },
            ],
      },
    });
  });
  await page.goto('/chats?chat=group:10001&tab=image-generation');
  await expect(page.getByRole('tab', { name: 'AI生图', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByLabel('生图队列概况')).toContainText('全局生图并发上限 2');
  await expect(page.getByLabel('生图队列概况')).toContainText('本会话：执行中 1，等待执行 1');
  await expect(page.getByRole('table', { name: '最近生图任务' })).toContainText('排队第 1 位');
  await expect(page.getByRole('progressbar', { name: '任务 progress-fixture 生图进度' })).toHaveAttribute(
    'value',
    '0.4',
  );
  await expect(page.getByRole('table', { name: '最近生图任务' })).toContainText('40%');
  await expect(page.getByRole('table', { name: '最近生图任务' })).toContainText('100052');
  await expect(page.getByRole('table', { name: '最近生图任务' })).toContainText('提示词未通过供应商安全审核');
  await page.screenshot({ path: 'test-results/image-generation-queue.png', fullPage: true });
  await page.goto('/chats?chat=group:10002&tab=image-generation');
  await expect(page.getByText('本会话暂无生图任务', { exact: true })).toBeVisible();
  await expect(page.getByLabel('生图队列概况')).toContainText('本会话：执行中 0，等待执行 0');
  await expect(page.getByRole('table', { name: '最近生图任务' })).toHaveCount(0);
  await page.goto('/image-generation');
  await expect(page).toHaveURL(/\/chats\?tab=image-generation/);
});
