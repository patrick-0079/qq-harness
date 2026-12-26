import { expect, test } from '@playwright/test';

test('两渠道统一显示三项百分比和实时重置倒计时，未配置渠道不显示名称', async ({ page }) => {
  const serverNow = Date.parse('2026-11-06T03:00:00Z');
  await page.clock.install({ time: new Date(serverNow + 20 * 86400000) });
  await page.route('**/api/operations/balance-channels', (route) =>
    route.fulfill({
      json: { channels: ['opencode-go', 'commandcode'] },
    }),
  );
  const windows = [
    { period: 'fiveHour', remainingPercent: 0, resetAt: serverNow + (2 * 60 + 3) * 60000 + 30000 },
    { period: 'week', remainingPercent: 57.7, resetAt: serverNow + (5 * 1440 + 2 * 60 + 3) * 60000 + 30000 },
    { period: 'month', remainingPercent: 47.5, resetAt: serverNow + (20 * 1440 + 3) * 60000 + 30000 },
  ];
  const queries: unknown[] = [];
  let outcome: 'ok' | 'missing' | 'unavailable' = 'ok';
  await page.route('**/api/operations/balances', async (route) => {
    const body = route.request().postDataJSON();
    queries.push(body);
    const result = {
      channel: 'commandcode',
      at: Date.now(),
      status: outcome === 'unavailable' ? 'failed' : 'ok',
      windows:
        outcome === 'unavailable'
          ? undefined
          : outcome === 'missing'
            ? windows.map((w) => ({ ...w, remainingPercent: null, resetAt: null }))
            : windows,
      lines:
        outcome === 'ok'
          ? ['5 小时：剩余 0.0%', '周：剩余 57.7%', '月：剩余 47.5%']
          : outcome === 'missing'
            ? ['5 小时：未知', '周：未知', '月：未知']
            : [
                'Command Code 接口返回 HTTP 404；套餐窗口接口尚未公开，请前往 https://commandcode.ai/studio 查看。',
              ],
    };
    await route.fulfill({
      json: {
        serverNow,
        items:
          body.channel === 'all'
            ? [
                result,
                { ...result, channel: 'opencode-go' },
                { channel: 'deepseek', status: 'unconfigured', at: Date.now(), lines: ['未配置凭据'] },
              ]
            : [result],
      },
    });
  });
  await page.goto('/operations');
  await page.getByRole('button', { name: '用量与余额', exact: true }).click();
  const channel = page.getByRole('combobox', { name: '余额查询渠道', exact: true });
  await expect(channel).toHaveValue('all');
  await expect(channel.locator('option')).toHaveText(['全部已配置渠道', 'OpenCode Go', 'Command Code']);
  await page.getByRole('button', { name: '查询已配置渠道', exact: true }).click();
  const result = page.getByRole('article', { name: 'Command Code 余额结果', exact: true });
  await expect(result.locator('tbody td')).toHaveText([
    '5 小时',
    '0.0%',
    '2h3m',
    '周',
    '57.7%',
    '5d2h3m',
    '月',
    '47.5%',
    '20d3m',
  ]);
  const opencode = page.getByRole('article', { name: 'OpenCode Go 余额结果', exact: true });
  await expect(opencode.locator('tbody td')).toHaveText([
    '5 小时',
    '0.0%',
    '2h3m',
    '周',
    '57.7%',
    '5d2h3m',
    '月',
    '47.5%',
    '20d3m',
  ]);
  await expect(result).not.toContainText('查询成功');
  await expect(result).not.toContainText('USD');
  await expect(result).not.toContainText('已用');
  await expect(page.getByRole('article', { name: 'DeepSeek 余额结果', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '渠道余额与配额', exact: true })).not.toContainText(
    'DeepSeek',
  );
  await page.clock.fastForward(60000);
  await expect(result.locator('time')).toHaveText(['2h2m', '5d2h2m', '20d2m']);
  expect(queries).toHaveLength(1);
  await page.setViewportSize({ width: 615, height: 524 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/balance-countdowns-615.png', fullPage: true });
  await opencode.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/balance-countdowns-card-615.png' });
  await channel.selectOption('commandcode');
  await page.getByRole('button', { name: '查询所选渠道', exact: true }).click();
  await expect.poll(() => queries).toEqual([{ channel: 'all' }, { channel: 'commandcode' }]);
  await expect(result.locator('tbody td')).toHaveText([
    '5 小时',
    '0.0%',
    '2h3m',
    '周',
    '57.7%',
    '5d2h3m',
    '月',
    '47.5%',
    '20d3m',
  ]);
  await expect(opencode).toHaveCount(0);
  await expect(page.getByRole('article', { name: 'DeepSeek 余额结果', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Command Code Studio', exact: true })).toHaveCount(0);

  outcome = 'missing';
  await page.getByRole('button', { name: '查询所选渠道', exact: true }).click();
  await expect(result.locator('tbody td')).toHaveText([
    '5 小时',
    '未知',
    '未知',
    '周',
    '未知',
    '未知',
    '月',
    '未知',
    '未知',
  ]);
  await expect(result).not.toContainText('0%');
  outcome = 'unavailable';
  await page.getByRole('button', { name: '查询所选渠道', exact: true }).click();
  await expect(result).toContainText('查询失败');
  await expect(result).toContainText('HTTP 404');
  await expect(result).toContainText('接口尚未公开');
  await expect(result.getByRole('link', { name: 'Command Code Studio', exact: true })).toHaveAttribute(
    'href',
    'https://commandcode.ai/studio',
  );
  await expect
    .poll(() => queries)
    .toEqual([
      { channel: 'all' },
      { channel: 'commandcode' },
      { channel: 'commandcode' },
      { channel: 'commandcode' },
    ]);
});

test('Command Code 凭据保存后脱敏，继续保存保留占位符，留空说明复用模型渠道', async ({ page, request }) => {
  const previous = await (await request.get('/api/operations/settings')).json();
  const fixtureKey = 'commandcode-browser-fixture-only';
  try {
    await page.goto('/operations');
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const key = page.getByLabel('Command Code API Key', { exact: true });
    await expect(key).toHaveAttribute('type', 'password');
    await expect(page.locator('.operations-page')).toContainText(
      '留空时自动复用已配置的 api.commandcode.ai 模型渠道密钥',
    );
    await key.fill(fixtureKey);
    await page.getByRole('button', { name: '保存运维设置', exact: true }).click();
    await expect(key).toHaveValue('******');
    const settings = await (await request.get('/api/operations/settings')).json();
    expect(settings.commandCodeKey).toBe('******');
    expect(JSON.stringify(settings)).not.toContain(fixtureKey);
    expect(JSON.stringify(await (await request.get('/api/config')).json())).not.toContain(fixtureKey);
    await expect(page.locator('body')).not.toContainText(fixtureKey);
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' && response.url().endsWith('/api/operations/settings'),
    );
    await page.getByRole('button', { name: '保存运维设置', exact: true }).click();
    const savedResponse = await saved;
    expect(savedResponse.ok()).toBe(true);
    expect(savedResponse.request().postDataJSON().commandCodeKey).toBe('******');
    await expect(page.getByRole('status').filter({ hasText: '设置已保存' })).toBeVisible();
    await page.reload();
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await expect(key).toHaveValue('******');
    await key.fill('');
    await page.getByRole('button', { name: '保存运维设置', exact: true }).click();
    await expect
      .poll(async () => (await (await request.get('/api/operations/settings')).json()).commandCodeKey)
      .toBe('');
  } finally {
    await request.patch('/api/operations/settings', { data: previous });
  }
});
