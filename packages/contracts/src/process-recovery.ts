import { z } from 'zod';

export const processRecoverySettingsSchema = z.object({
  autoStart: z.boolean().default(false),
  autoRestart: z.boolean().default(false),
  maxConsecutiveFailures: z.number().int().min(1).max(20).default(3),
  retryDelayMs: z.number().int().min(1000).max(300000).default(5000),
});
export type ProcessRecoverySettings = z.infer<typeof processRecoverySettingsSchema>;
export interface ProcessRecoveryStatus {
  consecutiveFailures: number;
  exhausted: boolean;
  suspended: boolean;
  nextRetryAt: number | null;
}
