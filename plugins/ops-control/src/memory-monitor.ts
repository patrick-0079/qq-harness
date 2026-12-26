import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks';
import type { PluginContext, RunRecord } from '@qq-harness/plugin-sdk';
import {
  memorySampleSchema,
  memoryMonitorSettingsSchema,
  memoryMetricLabels,
  runtimeSlowOperationSchema,
  type RuntimeSlowOperation,
  type MemorySample,
  type MemoryIncident,
  type MemoryHistory,
  type MemoryMonitorSettings,
  type MemoryMetric,
} from '@qq-harness/contracts';
import {
  configService,
  storageService,
  systemControlService,
  operationsAlertService,
} from '@qq-harness/domain';

const namespace = 'operations-memory-v1';
const hour = 3600000;
const retentionHours = 72;
const intervalMs = 30000;
const slotKey = (epoch: number) => `hour-${((epoch % 73) + 73) % 73}`;
const mib = (bytes: number) => (bytes / 2 ** 20).toFixed(0);
const ratio = (used: number, total: number) => (total > 0 ? (100 * used) / total : 0);
/** Retain the 20 slowest spans until the next sample; never retain arguments or result bodies. */
export class SlowOperationBuffer {
  private items: RuntimeSlowOperation[] = [];
  record(value: unknown) {
    const parsed = runtimeSlowOperationSchema.safeParse(value);
    if (!parsed.success) return;
    this.items.push(parsed.data);
    this.items.sort((a, b) => b.durationMs - a.durationMs);
    this.items.length = Math.min(20, this.items.length);
  }
  drain() {
    return this.items.splice(0);
  }
}
interface Ports {
  state(key: string): unknown;
  save(key: string, value: unknown): void;
  settings(): MemoryMonitorSettings;
  notificationsEnabled(): boolean;
  measure(): MemorySample;
  notify(id: string, title: string, message: string): void;
  log(status: 'ok' | 'failed', message: string): void;
  now?: () => number;
}

/** Only the current hour and 11 recent samples stay resident; disk slots never grow. */
export class MemoryMonitor {
  private current?: MemorySample;
  private epoch = -1;
  private bucket: MemorySample[] = [];
  private recent: MemorySample[] = [];
  private incidents: MemoryIncident[] = [];
  private active?: MemoryIncident;
  private high = 0;
  private low = 0;
  private lastNotificationAt = 0;
  private lastWriteAt?: number;
  private writeError?: string;
  private lastErrorAt = -Infinity;
  private failures = new Set<string>();
  private readonly now: () => number;
  constructor(private ports: Ports) {
    this.now = ports.now ?? Date.now;
    try {
      const saved = ports.state('incidents') as {
        version?: number;
        items?: MemoryIncident[];
        lastNotificationAt?: number;
      } | null;
      if (saved?.version === 1 && Array.isArray(saved.items)) {
        this.incidents = saved.items.slice(-30).flatMap((item) => {
          if (
            !item ||
            typeof item.id !== 'string' ||
            item.id.length > 80 ||
            !Number.isFinite(item.startedAt) ||
            !Array.isArray(item.before) ||
            !Array.isArray(item.metrics)
          )
            return [];
          const trigger = memorySampleSchema.safeParse(item.trigger),
            peak = memorySampleSchema.safeParse(item.peak);
          const thresholds = memoryMonitorSettingsSchema.safeParse(item.thresholds);
          if (!trigger.success || !peak.success || !thresholds.success) return [];
          const recovery = memorySampleSchema.safeParse(item.recovery);
          const metrics = item.metrics.filter((metric): metric is MemoryMetric =>
            ['rss', 'heap', 'host', 'rss-peak', 'event-loop'].includes(metric),
          );
          const resolution = ['recovered', 'restarted', 'disabled'].includes(item.resolution ?? '')
            ? item.resolution
            : undefined;
          return [
            {
              id: item.id,
              startedAt: item.startedAt,
              endedAt: Number.isFinite(item.endedAt) ? item.endedAt : undefined,
              resolution,
              metrics,
              thresholds: thresholds.data,
              trigger: trigger.data,
              peak: peak.data,
              recovery: recovery.success ? recovery.data : undefined,
              before: item.before.slice(-10).flatMap((value) => {
                const parsed = memorySampleSchema.safeParse(value);
                return parsed.success ? [parsed.data] : [];
              }),
              notificationQueued: item.notificationQueued === true,
            },
          ];
        });
        this.lastNotificationAt = Number.isFinite(saved.lastNotificationAt) ? saved.lastNotificationAt! : 0;
        for (const incident of this.incidents)
          if (!incident.endedAt) {
            incident.endedAt = this.now();
            incident.resolution = 'restarted';
          }
        this.saveIncidents();
      }
    } catch {
      this.failed();
    }
  }
  private failed(key = 'read') {
    this.failures.add(key);
    this.writeError = '内存记录读写失败，请检查磁盘空间和存储状态';
    if (this.now() - this.lastErrorAt >= 300000) {
      this.lastErrorAt = this.now();
      this.log('failed', this.writeError);
    }
  }
  private log(status: 'ok' | 'failed', message: string) {
    try {
      this.ports.log(status, message);
    } catch {
      /* Storage failure must not crash the sampler. */
    }
  }
  private save(key: string, value: unknown) {
    try {
      this.ports.save(key, value);
      if (key.startsWith('hour-')) this.lastWriteAt = this.now();
      this.failures.delete(key);
      if (!this.failures.size) this.writeError = undefined;
    } catch {
      this.failed(key);
    }
  }
  private saveIncidents() {
    this.save('incidents', {
      version: 1,
      items: this.incidents,
      lastNotificationAt: this.lastNotificationAt,
    });
  }
  private readHour(epoch: number): MemorySample[] {
    const raw = this.ports.state(slotKey(epoch)) as { epoch?: number; samples?: unknown[] } | null;
    this.failures.delete('read');
    if (!this.failures.size) this.writeError = undefined;
    if (raw?.epoch !== epoch || !Array.isArray(raw.samples)) return [];
    return raw.samples.slice(-240).flatMap((value) => {
      const parsed = memorySampleSchema.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    });
  }
  sample(): MemorySample | undefined {
    const settings = this.ports.settings();
    if (!settings.enabled) {
      this.high = this.low = 0;
      if (this.active) {
        this.active.endedAt = this.now();
        this.active.resolution = 'disabled';
        this.active = undefined;
        this.saveIncidents();
      }
      return this.current;
    }
    const sample = this.ports.measure();
    this.current = sample;
    const epoch = Math.floor(sample.at / hour);
    try {
      if (this.epoch !== epoch) {
        this.bucket = this.readHour(epoch);
        this.epoch = epoch;
      }
      this.bucket.push(sample);
      this.bucket = this.bucket.slice(-240);
      this.save(slotKey(epoch), { epoch, samples: this.bucket });
    } catch {
      this.failed();
    }
    this.recent.push(sample);
    this.recent = this.recent.slice(-11);
    this.evaluate(sample, settings);
    return sample;
  }
  private breached(sample: MemorySample, settings: MemoryMonitorSettings): MemoryMetric[] {
    const result: MemoryMetric[] = [];
    if (sample.rss >= settings.rssLimitMiB * 2 ** 20) result.push('rss');
    if (ratio(sample.heapUsed, sample.heapLimit) >= settings.heapLimitPercent) result.push('heap');
    if (ratio(sample.hostUsed, sample.hostTotal) >= settings.hostLimitPercent) result.push('host');
    return result;
  }
  private message(sample: MemorySample, incident: MemoryIncident) {
    return `记录 ${incident.id}\n检测项：${incident.metrics.map((metric) => memoryMetricLabels[metric]).join('、')}\n后端 RSS ${mib(sample.rss)} MiB（常规阈值 ${incident.thresholds.rssLimitMiB} MiB）\nJS 堆 ${mib(sample.heapUsed)}/${mib(sample.heapLimit)} MiB（${ratio(sample.heapUsed, sample.heapLimit).toFixed(1)}%）\n外部内存 ${mib(sample.external)} MiB，Buffer ${mib(sample.arrayBuffers)} MiB\n主机内存 ${ratio(sample.hostUsed, sample.hostTotal).toFixed(1)}%\n任务 ${sample.running} 运行／${sample.queued} 排队；事件循环 P99 ${sample.eventLoopP99Ms.toFixed(0)} ms，最大 ${sample.eventLoopMaxMs.toFixed(0)} ms\n运维 → 内存记录可查看趋势并导出排查记录。`;
  }
  private evaluate(sample: MemorySample, settings: MemoryMonitorSettings) {
    const sustained = this.breached(sample, settings);
    this.high = sustained.length ? this.high + 1 : 0;
    const metrics = this.high >= settings.consecutiveSamples ? [...sustained] : [];
    if (sample.rss >= (settings.rssLimitMiB * 2 ** 20 * settings.rssPeakPercent) / 100)
      metrics.push('rss-peak');
    if (settings.eventLoopLimitMs > 0 && sample.eventLoopMaxMs >= settings.eventLoopLimitMs)
      metrics.push('event-loop');
    if (!this.active && metrics.length) {
      const incident: MemoryIncident = {
        id: randomUUID(),
        startedAt: sample.at,
        metrics,
        thresholds: { ...settings },
        trigger: sample,
        peak: sample,
        before: this.recent.slice(0, -1),
        notificationQueued: false,
      };
      this.incidents.push(incident);
      this.incidents = this.incidents.slice(-30);
      this.active = incident;
      this.log(
        'failed',
        `资源异常：${metrics.map((metric) => memoryMetricLabels[metric]).join('、')}，RSS ${mib(sample.rss)} MiB；记录 ${incident.id}`,
      );
      this.saveIncidents();
    }
    const active = this.active;
    if (!active) return;
    active.metrics = [...new Set([...active.metrics, ...metrics])];
    // Keep a representative high-RSS sample; per-metric maxima also remain in history.
    if (sample.rss > active.peak.rss) active.peak = sample;
    if (
      !active.notificationQueued &&
      metrics.length &&
      this.ports.notificationsEnabled() &&
      (!this.lastNotificationAt || sample.at - this.lastNotificationAt >= settings.cooldownMinutes * 60000)
    ) {
      try {
        const title = active.metrics.includes('event-loop')
          ? '事件循环卡顿'
          : active.metrics.includes('rss-peak')
            ? '内存峰值超限'
            : '内存持续超限';
        this.ports.notify(active.id + '-high', title, this.message(sample, active));
        this.failures.delete('notification');
        active.notificationQueued = true;
        this.lastNotificationAt = sample.at;
        this.saveIncidents();
      } catch {
        this.failed('notification');
      }
    }
    const recovered = active.metrics.every((metric) =>
      metric === 'rss' || metric === 'rss-peak'
        ? sample.rss <= settings.rssLimitMiB * 2 ** 20 * 0.9
        : metric === 'event-loop'
          ? settings.eventLoopLimitMs === 0 || sample.eventLoopMaxMs <= settings.eventLoopLimitMs * 0.5
          : metric === 'heap'
            ? ratio(sample.heapUsed, sample.heapLimit) <= settings.heapLimitPercent - 5
            : ratio(sample.hostUsed, sample.hostTotal) <= settings.hostLimitPercent - 5,
    );
    this.low = recovered ? this.low + 1 : 0;
    if (this.low >= 2) {
      active.endedAt = sample.at;
      active.resolution = 'recovered';
      active.recovery = sample;
      this.log(
        'ok',
        `资源恢复：RSS ${mib(sample.rss)} MiB，循环最大 ${sample.eventLoopMaxMs.toFixed(0)} ms；记录 ${active.id}`,
      );
      if (active.notificationQueued && this.ports.notificationsEnabled()) {
        try {
          this.ports.notify(active.id + '-recovered', '资源状态已恢复', this.message(sample, active));
          this.failures.delete('notification');
        } catch {
          this.failed('notification');
        }
      }
      this.active = undefined;
      this.high = this.low = 0;
      this.saveIncidents();
    } else if (Math.floor(sample.at / 300000) !== Math.floor((sample.at - intervalMs) / 300000)) {
      this.saveIncidents();
    }
  }
  history(hours = 6, full = false): MemoryHistory {
    hours = Math.min(retentionHours, Math.max(1, Math.floor(hours)));
    const now = this.now(),
      cutoff = now - hours * hour;
    const all: MemorySample[] = [];
    try {
      for (let epoch = Math.floor(cutoff / hour); epoch <= Math.floor(now / hour); epoch++)
        all.push(...this.readHour(epoch).filter((s) => s.at >= cutoff && s.at <= now));
    } catch {
      this.failed();
    }
    all.sort((a, b) => a.at - b.at);
    const current = this.current ?? all.at(-1);
    const sameSession = current
      ? all.filter((s) => s.session === current.session && s.at >= current.at - 600000)
      : [];
    const baseline = sameSession[0];
    // Select the largest RSS in each display bucket so downsampling retains spikes.
    const samples: MemorySample[] = [];
    const stride = full ? 1 : Math.max(1, Math.ceil(all.length / 240));
    for (let i = 0; i < all.length; i += stride)
      samples.push(all.slice(i, i + stride).reduce((a, b) => (a.rss > b.rss ? a : b)));
    return {
      at: now,
      hours,
      intervalSeconds: intervalMs / 1000,
      retentionHours,
      settings: this.ports.settings(),
      notificationsEnabled: this.ports.notificationsEnabled(),
      lastWriteAt: this.lastWriteAt,
      writeError: this.writeError,
      current,
      samples,
      sampleCount: all.length,
      incidents: this.incidents
        .filter((i) => (i.endedAt ?? now) >= cutoff)
        .slice()
        .reverse(),
      stats: {
        peakRss: all.reduce((max, s) => Math.max(max, s.rss), 0),
        peakHeap: all.reduce((max, s) => Math.max(max, s.heapUsed), 0),
        peakExternal: all.reduce((max, s) => Math.max(max, s.external), 0),
        rssDelta: current && baseline ? current.rss - baseline.rss : null,
        heapDelta: current && baseline ? current.heapUsed - baseline.heapUsed : null,
        trendSeconds: current && baseline ? (current.at - baseline.at) / 1000 : 0,
      },
    };
  }
  stop() {
    this.saveIncidents();
  }
}

/** Node handles, subscriptions and timers belong to this plugin generation. */
export function registerMemoryMonitor(ctx: PluginContext) {
  const storage = ctx.use(storageService),
    config = ctx.use(configService),
    control = ctx.use(systemControlService);
  let settings = config.get().operations;
  const runs = new Map<string, Pick<RunRecord, 'id' | 'mode' | 'status' | 'createdAt'>>();
  const completed = new Map<string, { completed: number; failed: number }>();
  const observe = (record: RunRecord) => {
    const safe = (value: string) => (/^[a-zA-Z0-9_.-]{1,80}$/.test(value) ? value : 'other');
    if (!['running', 'queued'].includes(record.status)) {
      if (runs.has(record.id)) {
        const mode = safe(record.mode);
        if (completed.has(mode) || completed.size < 20) {
          const count = completed.get(mode) ?? { completed: 0, failed: 0 };
          if (record.status === 'failed') count.failed++;
          else count.completed++;
          completed.set(mode, count);
        }
      }
      runs.delete(record.id);
      return;
    }
    if (!runs.has(record.id) && runs.size >= 512) return;
    runs.set(record.id, {
      id: safe(record.id),
      mode: safe(record.mode),
      status: record.status,
      createdAt: record.createdAt,
    });
  };
  for (const run of ctx.host.listRuns()) observe(run);
  const lag = monitorEventLoopDelay({ resolution: 20 });
  const slowOperations = new SlowOperationBuffer();
  lag.enable();
  let gcCount = 0,
    gcMs = 0;
  const gc = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gcCount++;
      gcMs += entry.duration;
    }
  });
  gc.observe({ entryTypes: ['gc'] });
  const session = randomUUID();
  let cpu = process.cpuUsage(),
    elapsed = performance.now();
  const finite = (value: number) => (Number.isFinite(value) ? Math.max(0, value) : 0);
  const monitor = new MemoryMonitor({
    state: (key) => storage.state(namespace, key),
    save: (key, value) => storage.setState(namespace, key, value),
    settings: () => settings.memoryMonitor,
    notificationsEnabled: () => settings.alerts.enabled && Boolean(settings.alerts.ownerId),
    log: (status, message) =>
      control.log({ source: 'memory-monitor', actor: 'system', action: 'memory', status, message }),
    notify: (id, title, message) =>
      ctx.use(operationsAlertService).alert({ id, title, message, source: 'memory-monitor' }),
    measure: () => {
      const at = Date.now(),
        memory = process.memoryUsage(),
        heapLimit = getHeapStatistics().heap_size_limit;
      const nowCpu = process.cpuUsage(),
        nowElapsed = performance.now();
      const modes = new Map<
        string,
        { mode: string; running: number; queued: number; completed: number; failed: number }
      >();
      for (const [mode, count] of completed) modes.set(mode, { mode, running: 0, queued: 0, ...count });
      for (const run of runs.values()) {
        const count = modes.get(run.mode) ?? {
          mode: run.mode,
          running: 0,
          queued: 0,
          completed: 0,
          failed: 0,
        };
        if (run.status === 'running') count.running++;
        else count.queued++;
        modes.set(run.mode, count);
      }
      const sample: MemorySample = {
        at,
        session,
        pid: process.pid,
        uptimeSeconds: process.uptime(),
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        heapTotal: memory.heapTotal,
        heapLimit,
        external: memory.external,
        arrayBuffers: memory.arrayBuffers,
        hostTotal: os.totalmem(),
        hostUsed: os.totalmem() - os.freemem(),
        cpuPercent: finite(
          (100 * (nowCpu.user + nowCpu.system - cpu.user - cpu.system)) / ((nowElapsed - elapsed) * 1000),
        ),
        eventLoopP99Ms: finite(lag.percentile(99) / 1e6),
        eventLoopMaxMs: finite(lag.max / 1e6),
        gcCount,
        gcMs,
        slowOperations: slowOperations.drain(),
        running: [...runs.values()].filter((r) => r.status === 'running').length,
        queued: [...runs.values()].filter((r) => r.status === 'queued').length,
        completed: [...completed.values()].reduce((sum, count) => sum + count.completed, 0),
        failed: [...completed.values()].reduce((sum, count) => sum + count.failed, 0),
        modes: [...modes.values()].slice(0, 20),
        runs: [...runs.values()].slice(0, 10).map((r) => ({
          id: r.id,
          mode: r.mode,
          status: r.status as 'running' | 'queued',
          ageSeconds: finite((at - r.createdAt) / 1000),
        })),
      };
      cpu = nowCpu;
      elapsed = nowElapsed;
      gcCount = gcMs = 0;
      lag.reset();
      completed.clear();
      return sample;
    },
  });
  const safeSample = () => {
    if (ctx.signal.aborted) return;
    try {
      monitor.sample();
    } catch {
      try {
        control.log({
          source: 'memory-monitor',
          actor: 'system',
          action: 'memory',
          status: 'failed',
          message: '内存采样失败，等待下一次采样',
        });
      } catch {
        /* A failing diagnostic sink must not take down the application. */
      }
    }
  };
  const timer = setInterval(safeSample, intervalMs);
  timer.unref?.();
  ctx.effect(
    ctx.host.subscribe((event) => {
      if (event.type === 'run.changed') observe(event.payload as RunRecord);
      if (event.type === 'runtime.slow-operation') slowOperations.record(event.payload);
      if (event.type === 'config.changed') settings = config.get().operations;
    }),
  );
  ctx.effect(() => {
    clearInterval(timer);
    lag.disable();
    gc.disconnect();
    runs.clear();
    completed.clear();
    monitor.stop();
  });
  safeSample();
  return monitor;
}
