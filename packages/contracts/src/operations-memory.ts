import { z } from 'zod';

export const memoryMonitorSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  rssLimitMiB: z.number().int().min(128).max(1048576).default(1024),
  rssPeakPercent: z.number().int().min(100).max(400).default(125),
  eventLoopLimitMs: z.number().int().min(0).max(60000).default(5000),
  heapLimitPercent: z.number().min(50).max(99).default(85),
  hostLimitPercent: z.number().min(50).max(99).default(90),
  consecutiveSamples: z.number().int().min(1).max(20).default(3),
  cooldownMinutes: z.number().int().min(1).max(1440).default(15),
});
export type MemoryMonitorSettings = z.infer<typeof memoryMonitorSettingsSchema>;
export const runtimeSlowOperationSchema = z.object({
  at: z.number().finite(),
  pluginId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  operation: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.]{0,79}$/),
  durationMs: z.number().finite().min(100).max(3600000),
});
export type RuntimeSlowOperation = z.infer<typeof runtimeSlowOperationSchema>;
export const memorySampleSchema = z.object({
  at: z.number(),
  session: z.string().max(80),
  pid: z.number(),
  uptimeSeconds: z.number(),
  rss: z.number(),
  heapUsed: z.number(),
  heapTotal: z.number(),
  heapLimit: z.number(),
  external: z.number(),
  arrayBuffers: z.number(),
  hostTotal: z.number(),
  hostUsed: z.number(),
  cpuPercent: z.number(),
  eventLoopP99Ms: z.number(),
  eventLoopMaxMs: z.number(),
  gcCount: z.number(),
  gcMs: z.number(),
  // Optional for history written before slow-operation diagnostics were introduced.
  slowOperations: z.array(runtimeSlowOperationSchema).max(20).optional(),
  running: z.number(),
  queued: z.number(),
  completed: z.number(),
  failed: z.number(),
  modes: z
    .array(
      z.object({
        mode: z.string().max(80),
        running: z.number(),
        queued: z.number(),
        completed: z.number(),
        failed: z.number(),
      }),
    )
    .max(20),
  runs: z
    .array(
      z.object({
        id: z.string().max(80),
        mode: z.string().max(80),
        status: z.enum(['running', 'queued']),
        ageSeconds: z.number(),
      }),
    )
    .max(10),
});
export type MemorySample = z.infer<typeof memorySampleSchema>;
export type MemoryMetric = 'rss' | 'heap' | 'host' | 'rss-peak' | 'event-loop';
export const memoryMetricLabels: Record<MemoryMetric, string> = {
  rss: '持续 RSS 超限',
  heap: 'JS 堆超限',
  host: '主机内存超限',
  'rss-peak': '单次 RSS 峰值',
  'event-loop': '事件循环卡顿',
};
export interface MemoryIncident {
  id: string;
  startedAt: number;
  endedAt?: number;
  resolution?: 'recovered' | 'restarted' | 'disabled';
  metrics: MemoryMetric[];
  thresholds: MemoryMonitorSettings;
  trigger: MemorySample;
  peak: MemorySample;
  recovery?: MemorySample;
  before: MemorySample[];
  notificationQueued: boolean;
}
export interface MemoryHistory {
  at: number;
  hours: number;
  intervalSeconds: number;
  retentionHours: number;
  settings: MemoryMonitorSettings;
  notificationsEnabled: boolean;
  lastWriteAt?: number;
  writeError?: string;
  current?: MemorySample;
  samples: MemorySample[];
  sampleCount: number;
  incidents: MemoryIncident[];
  stats: {
    peakRss: number;
    peakHeap: number;
    peakExternal: number;
    rssDelta: number | null;
    heapDelta: number | null;
    trendSeconds: number;
  };
}
