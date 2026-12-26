import { z } from 'zod';
import { memoryMonitorSettingsSchema } from './operations-memory.js';
export * from './operations-memory.js';

export const presenceSchema = z.object({
  state: z.enum(['online', 'offline']).default('online'),
  revision: z.number().int().nonnegative().default(0),
  changedAt: z.number().default(0),
  source: z.string().default('startup'),
  actor: z.string().default('system'),
  reason: z.string().max(500).default(''),
});
export type SystemPresence = z.infer<typeof presenceSchema>;
export const presenceChangeSchema = z
  .object({
    state: z.enum(['online', 'offline']),
    reason: z.string().max(500).optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    requestId: z.string().min(1).max(200),
  })
  .strict();
export const operationsSettingsSchema = z.object({
  memoryMonitor: memoryMonitorSettingsSchema.default(() => memoryMonitorSettingsSchema.parse({})),
  alerts: z
    .object({
      enabled: z.boolean().default(false),
      ownerId: z.union([z.literal(''), z.string().regex(/^[1-9]\d{4,19}$/)]).default(''),
    })
    .default({ enabled: false, ownerId: '' }),
  privateEnabled: z.boolean().default(false),
  allowedIds: z.array(z.string().regex(/^[1-9]\d{4,19}$/)).default([]),
  opencodeGoKey: z.string().default(''),
  commandCodeKey: z.string().default(''),
  deepseekKey: z.string().default(''),
  glmKey: z.string().default(''),
  glmRegion: z.enum(['cn', 'global']).default('cn'),
  mimoCookie: z.string().default(''),
  timeoutMs: z.number().int().min(5000).max(60000).default(25000),
});
export type OperationsSettings = z.infer<typeof operationsSettingsSchema>;
export type BalanceChannel = 'opencode-go' | 'deepseek' | 'glm' | 'mimo' | 'commandcode';
export interface BalanceWindow {
  period: 'fiveHour' | 'week' | 'month';
  remainingPercent: number | null;
  resetAt: number | null;
}
export interface BalanceResult {
  channel: BalanceChannel;
  status: 'ok' | 'unconfigured' | 'timeout' | 'unauthorized' | 'failed';
  at: number;
  lines: string[];
  windows?: BalanceWindow[];
}
export interface BalanceResponse {
  items: BalanceResult[];
  serverNow: number;
}
export const balanceWindowLabels: Record<BalanceWindow['period'], string> = {
  fiveHour: '5 小时',
  week: '周',
  month: '月',
};
export function formatQuotaResetCountdown(resetAt: number | null, now: number): string {
  if (resetAt === null || !Number.isFinite(resetAt) || resetAt <= 0) return '未知';
  const remaining = resetAt - now;
  if (remaining <= 0) return '0m';
  if (remaining < 60000) return '<1m';
  const minutes = Math.floor(remaining / 60000);
  return [
    [Math.floor(minutes / 1440), 'd'],
    [Math.floor(minutes / 60) % 24, 'h'],
    [minutes % 60, 'm'],
  ]
    .filter(([amount]) => amount)
    .map(([amount, unit]) => `${amount}${unit}`)
    .join('');
}
export interface OperationLog {
  id: string;
  at: number;
  source: string;
  actor: string;
  action: string;
  status: 'ok' | 'failed' | 'skipped';
  message: string;
}
