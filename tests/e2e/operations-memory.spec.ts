import fs from 'node:fs';
import { expect, test } from '@playwright/test';

test('内存历史展示堆与外部内存、趋势和事件，导出完整排查记录', async ({ page }) => {
  const now = Date.now(),
    MiB = 2 ** 20;
  const first = {
    at: now - 30000,
    session: 'browser-fixture',
    pid: 12345,
    uptimeSeconds: 600,
    rss: 500 * MiB,
    heapUsed: 150 * MiB,
    heapTotal: 200 * MiB,
    heapLimit: 1000 * MiB,
    external: 100 * MiB,
    arrayBuffers: 80 * MiB,
    hostTotal: 16000 * MiB,
    hostUsed: 8000 * MiB,
    cpuPercent: 5,
    eventLoopP99Ms: 25,
    eventLoopMaxMs: 35,
    gcCount: 3,
    gcMs: 5,
    running: 1,
    queued: 2,
    completed: 4,
    failed: 0,
    modes: [{ mode: 'memory.agent', running: 1, queued: 2, completed: 4, failed: 0 }],
    runs: [{ id: 'fixture-run', mode: 'memory.agent', status: 'running', ageSeconds: 20 }],
  };
  const current = { ...first, at: now, rss: 600 * MiB };
  const settings = {
    enabled: true,
    rssLimitMiB: 1024,
    rssPeakPercent: 125,
    eventLoopLimitMs: 5000,
    heapLimitPercent: 85,
    hostLimitPercent: 90,
    consecutiveSamples: 3,
    cooldownMinutes: 15,
  };
  const report = {
    at: now,
    hours: 6,
    intervalSeconds: 30,
    retentionHours: 72,
    settings,
    notificationsEnabled: true,
    lastWriteAt: now,
    current,
    samples: [first, current],
    sampleCount: 2,
    stats: {
      peakRss: 600 * MiB,
      peakHeap: 150 * MiB,
      peakExternal: 100 * MiB,
      rssDelta: 100 * MiB,
      heapDelta: 0,
      trendSeconds: 30,
    },
    incidents: [
      {
        id: 'fixture-memory-incident',
        startedAt: now - 60000,
        endedAt: now,
        resolution: 'recovered',
        metrics: ['rss'],
        thresholds: settings,
        trigger: first,
        peak: current,
        before: [first],
        recovery: current,
        notificationQueued: true,
      },
    ],
  };
  await page.route('**/api/operations/memory**', (route) => route.fulfill({ json: report }));
  await page.goto('/operations');
  await page.getByRole('button', { name: '内存记录', exact: true }).click();
  const panel = page.getByRole('region', { name: '内存记录', exact: true });
  await expect(panel).toContainText('600 MiB');
  await expect(panel).toContainText('100 / 80 MiB');
  await expect(panel).toContainText('RSS +100 MiB');
  await expect(panel.getByRole('img', { name: '内存使用趋势', exact: true })).toBeVisible();
  await expect(panel).toContainText('已恢复');
  await panel.getByText('当前任务与本次间隔活动', { exact: true }).click();
  await expect(panel).toContainText('memory.agent：1 运行，2 排队，4 结束，0 失败');
  await page.getByLabel('内存记录范围', { exact: true }).selectOption('72');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出72小时排查记录', exact: true }).click();
  const exported = await download;
  expect(exported.suggestedFilename()).toMatch(/^qq-harness-memory-.*\.json$/);
  const contents = JSON.parse(fs.readFileSync((await exported.path())!, 'utf8'));
  expect(contents.samples).toHaveLength(2);
  expect(contents.incidents[0].id).toBe('fixture-memory-incident');
  await page.setViewportSize({ width: 615, height: 524 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/operations-memory-615.png' });
});

test('内存阈值可保存并保留报警接收人与其他设置', async ({ page, request }) => {
  const previous = await (await request.get('/api/operations/settings')).json();
  try {
    await page.goto('/operations');
    await page.getByRole('button', { name: '设置', exact: true }).click();
    await expect(page.getByLabel('启用内存监控', { exact: true })).toBeChecked();
    await page.getByLabel('后端 RSS 报警阈值（MiB）', { exact: true }).fill('1536');
    await page.getByLabel('连续超限采样次数', { exact: true }).fill('4');
    await page.getByLabel('单次 RSS 峰值阈值（常规阈值的%）', { exact: true }).fill('150');
    await page.getByLabel('事件循环卡顿阈值（毫秒，0关闭）', { exact: true }).fill('4000');
    await page.getByRole('button', { name: '保存运维设置', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '设置已保存' })).toBeVisible();
    const saved = await (await request.get('/api/operations/settings')).json();
    expect(saved.memoryMonitor).toMatchObject({
      ...previous.memoryMonitor,
      rssLimitMiB: 1536,
      consecutiveSamples: 4,
      rssPeakPercent: 150,
      eventLoopLimitMs: 4000,
    });
    expect(saved.alerts).toEqual(previous.alerts);
    expect(saved.commandCodeKey).toBe(previous.commandCodeKey);
  } finally {
    await request.patch('/api/operations/settings', { data: previous });
  }
});
