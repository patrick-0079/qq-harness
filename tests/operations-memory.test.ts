import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { memoryMonitorSettingsSchema, type MemorySample } from '@qq-harness/contracts';
import { MemoryMonitor } from '../plugins/ops-control/src/memory-monitor.js';
import { createApplication } from '../apps/server/src/app.js';
import { adapterService, storageService } from '@qq-harness/domain';

const MiB = 2 ** 20;
const base = Date.UTC(2026, 10, 6);
const sample = (at: number, patch: Partial<MemorySample> = {}): MemorySample => ({
  at,
  session: 'test-process-a',
  pid: 123,
  uptimeSeconds: (at - base) / 1000,
  rss: 300 * MiB,
  heapUsed: 100 * MiB,
  heapTotal: 200 * MiB,
  heapLimit: 1000 * MiB,
  external: 20 * MiB,
  arrayBuffers: 10 * MiB,
  hostTotal: 16000 * MiB,
  hostUsed: 8000 * MiB,
  cpuPercent: 3,
  eventLoopP99Ms: 21,
  eventLoopMaxMs: 25,
  gcCount: 1,
  gcMs: 3,
  running: 1,
  queued: 0,
  completed: 0,
  failed: 0,
  modes: [{ mode: 'memory.agent', running: 1, queued: 0, completed: 0, failed: 0 }],
  runs: [{ id: 'fixture-run', mode: 'memory.agent', status: 'running', ageSeconds: 5 }],
  ...patch,
});
function fixture(persisted = new Map<string, unknown>()) {
  let at = base,
    value = sample(at),
    settings = memoryMonitorSettingsSchema.parse({});
  let notifications = true;
  const ports = {
    now: () => at,
    state: vi.fn((key: string) => structuredClone(persisted.get(key) ?? null)),
    save: vi.fn((key: string, data: unknown) => {
      persisted.set(key, structuredClone(data));
    }),
    settings: () => settings,
    notificationsEnabled: () => notifications,
    measure: () => value,
    notify: vi.fn(),
    log: vi.fn(),
  };
  const monitor = new MemoryMonitor(ports);
  return {
    monitor,
    ports,
    persisted,
    set: (patch: Partial<typeof settings>) => {
      settings = { ...settings, ...patch };
    },
    notifications: (enabled: boolean) => {
      notifications = enabled;
    },
    record: (patch: Partial<MemorySample> = {}, step = 30000) => {
      at += step;
      value = sample(at, patch);
      return monitor.sample();
    },
  };
}
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
  vi.restoreAllMocks();
});

test('连续超限报警只发一次，保留触发前样本和峰值；两次低于恢复线才恢复', () => {
  const f = fixture();
  f.set({ rssPeakPercent: 200 });
  f.record();
  f.record({ rss: 1100 * MiB });
  f.record({ rss: 1200 * MiB });
  expect(f.ports.notify).not.toHaveBeenCalled();
  f.record({ rss: 1300 * MiB });
  expect(f.ports.notify).toHaveBeenCalledTimes(1);
  f.record({ rss: 1400 * MiB });
  f.record({ rss: 1400 * MiB });
  expect(f.ports.notify).toHaveBeenCalledTimes(1);
  let incident = f.monitor.history().incidents[0]!;
  expect(incident.metrics).toEqual(['rss']);
  expect(incident.before).toHaveLength(3);
  expect(incident.peak.rss).toBe(1400 * MiB);
  expect(f.ports.notify.mock.calls[0]?.[2]).toContain('Buffer 10 MiB');
  f.record({ rss: 950 * MiB }); // Below alert line, above recovery line.
  expect(f.monitor.history().incidents[0]?.endedAt).toBeUndefined();
  f.record();
  expect(f.ports.notify).toHaveBeenCalledTimes(1);
  f.record();
  expect(f.ports.notify).toHaveBeenCalledTimes(2);
  incident = f.monitor.history().incidents[0]!;
  expect(incident.resolution).toBe('recovered');
  expect(incident.recovery?.rss).toBe(300 * MiB);
  expect(f.ports.log.mock.calls.map((call) => call[0])).toEqual(['failed', 'ok']);
});

test('慢操作跟随采样落盘、重载和导出；旧采样无该字段也兼容', () => {
  const f = fixture();
  f.record();
  const slow = {
    at: base + 30000,
    pluginId: 'storage-sqlite',
    operation: 'store.queryMessages',
    durationMs: 1200,
  };
  f.record({ slowOperations: [slow] });
  expect(f.monitor.history().samples.at(-1)?.slowOperations).toEqual([slow]);
  const loaded = new MemoryMonitor({ ...f.ports, now: () => base + 60000 });
  const reloaded = loaded.history();
  expect(reloaded.samples.some((s) => s.slowOperations?.[0]?.durationMs === 1200)).toBe(true);
  expect(reloaded.samples.some((s) => s.slowOperations === undefined)).toBe(true);
});

test('突发单次峰值不报警，堆与主机内存独立触发并区分检测项', () => {
  const spike = fixture();
  spike.record({ rss: 1200 * MiB });
  spike.record();
  spike.record();
  expect(spike.ports.notify).not.toHaveBeenCalled();
  expect(spike.monitor.history().stats.peakRss).toBe(1200 * MiB);
  for (const [patch, metric] of [
    [{ heapUsed: 900 * MiB }, 'heap'],
    [{ hostUsed: 15000 * MiB }, 'host'],
  ] as const) {
    const f = fixture();
    f.set({ consecutiveSamples: 1 });
    f.record(patch);
    expect(f.monitor.history().incidents[0]?.metrics).toEqual([metric]);
    expect(f.ports.notify).toHaveBeenCalledTimes(1);
  }
});

test('单次严重RSS峰值与卡顿立即报警，同一事件合并且恢复通知不重复', () => {
  const f = fixture();
  f.record({ rss: 1400 * MiB });
  expect(f.ports.notify).toHaveBeenCalledTimes(1);
  expect(f.monitor.history().incidents[0]?.metrics).toEqual(['rss-peak']);
  f.record({ eventLoopMaxMs: 6500 });
  expect(f.ports.notify).toHaveBeenCalledTimes(1);
  expect(f.monitor.history().incidents[0]?.metrics).toEqual(['rss-peak', 'event-loop']);
  f.record();
  f.record();
  expect(f.monitor.history().incidents[0]?.resolution).toBe('recovered');
  expect(f.ports.notify).toHaveBeenCalledTimes(2);
  f.record({ rss: 1500 * MiB });
  expect(f.ports.notify).toHaveBeenCalledTimes(2); // Shared persisted cooldown.
  const loop = fixture();
  loop.record({ eventLoopMaxMs: 5500 });
  expect(loop.ports.notify.mock.calls[0]?.[1]).toBe('事件循环卡顿');
  expect(loop.ports.notify.mock.calls[0]?.[2]).toContain('最大 5500 ms');
  const disabled = fixture();
  disabled.set({ eventLoopLimitMs: 0 });
  disabled.record({ eventLoopMaxMs: 10000 });
  expect(disabled.ports.notify).not.toHaveBeenCalled();
});

test('冷却持久化，重启不跨进程比较增长，也不把重启当成自然恢复', () => {
  const f = fixture();
  f.set({ consecutiveSamples: 1 });
  f.record({ rss: 1300 * MiB });
  f.monitor.stop();
  const next = fixture(f.persisted);
  next.set({ consecutiveSamples: 1 });
  next.record({ session: 'test-process-b', rss: 400 * MiB });
  expect(next.monitor.history().stats.rssDelta).toBe(0);
  expect(next.monitor.history().incidents[0]?.resolution).toBe('restarted');
  next.record({ session: 'test-process-b', rss: 1500 * MiB });
  expect(next.ports.notify).not.toHaveBeenCalled();
  next.record({ session: 'test-process-b', rss: 1500 * MiB }, 16 * 60000);
  expect(next.ports.notify).toHaveBeenCalledTimes(1);
});

test('报警关闭仍记录事件，开启后可补交一次；监控关闭停止采样', () => {
  const f = fixture();
  f.set({ consecutiveSamples: 1 });
  f.notifications(false);
  f.record({ rss: 1300 * MiB });
  expect(f.monitor.history().incidents).toHaveLength(1);
  expect(f.ports.notify).not.toHaveBeenCalled();
  f.notifications(true);
  f.record({ rss: 1300 * MiB });
  expect(f.ports.notify).toHaveBeenCalledTimes(1);
  f.set({ enabled: false });
  f.record();
  expect(f.monitor.history().incidents[0]?.resolution).toBe('disabled');
  expect(f.monitor.history().sampleCount).toBe(2);
});

test('小时分片和每片记录有界，72小时之外不返回；导出保留原始峰值', () => {
  const f = fixture();
  for (let i = 0; i < 76; i++) f.record({}, 3600000);
  expect([...f.persisted.keys()].filter((key) => key.startsWith('hour-'))).toHaveLength(73);
  expect(f.monitor.history(72, true).samples.every((s) => s.at >= base + 4 * 3600000)).toBe(true);
  const many = fixture();
  for (let i = 0; i < 300; i++) many.record({ rss: (i === 101 ? 2000 : 300) * MiB });
  const graph = many.monitor.history(6),
    full = many.monitor.history(6, true);
  expect(full.sampleCount).toBe(300);
  expect(graph.samples.length).toBeLessThanOrEqual(240);
  expect(graph.samples.some((s) => s.rss === 2000 * MiB)).toBe(true);
  expect(full.samples).toHaveLength(300);
  expect(full.stats.peakRss).toBe(2000 * MiB);
  const dense = fixture();
  for (let i = 0; i < 270; i++) dense.record({}, 1);
  expect(dense.monitor.history(1, true).samples).toHaveLength(240);
});

test('存储失败和日志失败不打断采样，错误可见且日志限流，存储恢复后继续保存', () => {
  const f = fixture();
  const original = f.ports.save.getMockImplementation()!;
  f.ports.save.mockImplementation(() => {
    throw Error('private-storage-error');
  });
  f.ports.log.mockImplementation(() => {
    throw Error('private-log-error');
  });
  expect(() => {
    f.record();
    f.record();
  }).not.toThrow();
  expect(f.monitor.history().writeError).toContain('读写失败');
  expect(f.ports.log).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.monitor.history())).not.toContain('private-');
  f.ports.save.mockImplementation(original);
  f.record();
  expect(f.monitor.history().writeError).toBeUndefined();
  expect(f.monitor.history().lastWriteAt).toBeGreaterThan(base);
});

test('内存接口持久保存、导出、校验范围；配置局部更新保留其他阈值与凭据', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-memory-monitor-'));
  const options = {
    dataDir,
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: {
      operations: {
        commandCodeKey: 'fixture-private-monitor-key',
        memoryMonitor: { rssLimitMiB: 2048, heapLimitPercent: 88 },
      },
    },
  };
  const app = await createApplication(options);
  cleanup.push(app.stop);
  let response = await app.app.request('/api/operations/memory?hours=6');
  expect(response.status).toBe(200);
  const history = await response.json();
  expect(history.sampleCount).toBe(1);
  expect(history.current).toMatchObject({ pid: process.pid, running: 0 });
  expect(history.current.rss).toBeGreaterThan(0);
  expect(history.intervalSeconds).toBe(30);
  expect(history.retentionHours).toBe(72);
  expect(JSON.stringify(history)).not.toContain('fixture-private-monitor-key');
  for (const hours of ['0', '999999', '6.5', 'invalid'])
    expect((await app.app.request('/api/operations/memory?hours=' + hours)).status).toBe(400);
  const exported = await app.app.request('/api/operations/memory/export');
  expect(exported.headers.get('content-disposition')).toContain('attachment');
  expect((await exported.json()).samples).toHaveLength(1);
  response = await app.app.request('/api/operations/settings', {
    method: 'PATCH',
    body: JSON.stringify({ memoryMonitor: { hostLimitPercent: 95 } }),
  });
  const saved = await response.json();
  expect(saved.memoryMonitor).toMatchObject({
    rssLimitMiB: 2048,
    heapLimitPercent: 88,
    hostLimitPercent: 95,
  });
  expect(saved.commandCodeKey).toBe('******');
  const storage = app.runtime.use(storageService);
  const snapshot = storage.state('operations-memory-v1', 'hour-' + (Math.floor(Date.now() / 3600000) % 73));
  expect(snapshot).toBeTruthy();
  await app.runtime.setEnabled('ops-control', false);
  await app.runtime.setEnabled('ops-control', true);
  const reloaded = await (await app.app.request('/api/operations/memory')).json();
  expect(reloaded.sampleCount).toBe(2);
  expect(reloaded.samples[0].session).not.toBe(reloaded.samples[1].session);
  expect(reloaded.stats.rssDelta).toBe(0);
});

test('自动内存报警走既有出站通道，正常采样不发QQ消息', async () => {
  const original = process.memoryUsage();
  vi.spyOn(process, 'memoryUsage').mockReturnValue({ ...original, rss: 600 * MiB });
  const app = await createApplication({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'harness-memory-alert-')),
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: {
      operations: {
        alerts: { enabled: true, ownerId: '11111' },
        memoryMonitor: { rssLimitMiB: 128, consecutiveSamples: 1 },
      },
    },
  });
  cleanup.push(app.stop);
  const adapter = app.runtime.use(adapterService);
  await vi.waitFor(() => expect(adapter.sent).toHaveLength(1), { timeout: 4000 });
  expect(adapter.sent?.[0]?.chatKey).toBe('private:11111');
  expect(adapter.sent?.[0]?.text).toContain('内存峰值超限');
  const alerts = await (await app.app.request('/api/operations/alerts')).json();
  expect(alerts.items[0]).toMatchObject({ source: 'memory-monitor', status: 'sent' });
  expect(
    (await (await app.app.request('/api/operations/memory')).json()).incidents[0].notificationQueued,
  ).toBe(true);
});
