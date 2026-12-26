import { z } from 'zod';
import { processRecoverySettingsSchema, type ProcessRecoveryStatus } from './process-recovery.js';

export const snowlumaStatusCommandSchema = z
  .object({
    enabled: z.boolean().default(true),
    text: z
      .string()
      .max(8000)
      .refine((value) => value.trim().length > 0, '响应文案不能为空')
      .default('小鲸鲸状态\n版本: V4.1-1017\n平台: 硅基不精密大脑\n运行时长: {uptime}'),
  })
  .strict();

export const snowlumaSettingsSchema = z.object({
  ...processRecoverySettingsSchema.shape,
  mode: z.enum(['external', 'managed']).default('external'),
  directory: z.string().max(2000).default(''),
  nodePath: z.string().max(2000).default(''),
  acceptEula: z.boolean().default(false),
  acceptPrivacy: z.boolean().default(false),
  statusCommand: snowlumaStatusCommandSchema.default(() => snowlumaStatusCommandSchema.parse({})),
});
export type SnowlumaSettings = z.infer<typeof snowlumaSettingsSchema>;
export interface SnowlumaLog {
  at: number;
  stream: 'stdout' | 'stderr' | 'host';
  text: string;
}
export interface SnowlumaStatus {
  phase: 'unconfigured' | 'stopped' | 'external' | 'starting' | 'running' | 'stopping' | 'failed';
  installed: boolean;
  owned: boolean;
  pid: number | null;
  webuiReady: boolean;
  webuiUrl: string;
  onebotConnected: boolean;
  hookAutoLoad: boolean | null;
  allowLaunch: boolean;
  message: string;
  recovery?: ProcessRecoveryStatus;
  statusCommandPatched?: boolean;
}
