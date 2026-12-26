import { z } from 'zod';
import type { PluginContext } from '@qq-harness/plugin-sdk';
import {
  configService,
  storageService,
  accessService,
  adapterService,
  outboundService,
  systemControlService,
  operationsAlertService,
  type OperationsAlert,
  type OutboundAttempt,
} from '@qq-harness/domain';
import { redactKnownSecrets } from '@qq-harness/files';

interface Alert extends OperationsAlert {
  at: number;
  ownerId: string;
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'unknown';
  attempts: number;
  retryAt?: number;
  messageId?: string;
  runId?: string;
}
const schema = z
  .object({
    id: z.string().min(1).max(200),
    source: z.string().regex(/^[a-z0-9-]{1,80}$/),
    title: z.string().min(1).max(120),
    message: z.string().min(1).max(2000),
  })
  .strict();
/** Generic durable owner notifications, without image-specific policy. */
export function registerAlerts(ctx: PluginContext) {
  const config = ctx.use(configService),
    storage = ctx.use(storageService),
    control = ctx.use(systemControlService);
  const records = (storage.state('operations-alerts', 'outbox') ?? []) as Alert[];
  const active = new Set<string>();
  const save = () => storage.setState('operations-alerts', 'outbox', records);
  for (const record of records) if (record.status === 'sending') record.status = 'unknown';
  save();
  ctx.mode({
    id: 'ops.alert',
    lane: 'control',
    partitionKey: () => 'ops-alerts',
    input: z.object({ id: z.string() }).strict(),
    execute: async (run, input) => {
      const record = records.find((a) => a.id === input.id);
      if (!record || record.status !== 'pending') return { ignored: true };
      const text = `[运维报警] ${record.title}\n${record.message}`;
      const revoke = control.grantAlert(run, record.ownerId, text);
      record.status = 'sending';
      record.attempts++;
      record.runId = run.id;
      save();
      try {
        const receipt = await ctx.use(outboundService).send(run, 'private:' + record.ownerId, text);
        record.status = 'sent';
        record.messageId = receipt.id;
        save();
        control.log({
          source: record.source,
          actor: 'system',
          action: 'alert',
          status: 'ok',
          message: '运维报警已发送给主人 QQ',
        });
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        const attempts = (storage.state('outbound-attempts', run.id) ?? []) as OutboundAttempt[];
        const uncertain = attempts.some(
          (a) => a.status === 'pending' || a.status === 'unknown' || a.status === 'delivered',
        );
        record.status = uncertain ? 'unknown' : record.attempts < 3 ? 'pending' : 'failed';
        record.retryAt = Date.now() + 30000;
        save();
        control.log({
          source: record.source,
          actor: 'system',
          action: 'alert',
          status: 'failed',
          message: uncertain ? '报警送达结果未知，停止自动重发' : '报警尚未发送，检查连接与接收人权限',
        });
      } finally {
        revoke();
      }
      return { status: record.status };
    },
  });
  const pump = () => {
    if (ctx.signal.aborted || !ctx.use(adapterService).connected()) return;
    const settings = config.get().operations.alerts;
    const access = ctx.use(accessService);
    if (!(access.withinBoundary ?? access.allowed)('private:' + settings.ownerId, settings.ownerId)) return;
    for (const record of records) {
      if (
        record.status !== 'pending' ||
        active.has(record.id) ||
        (record.retryAt ?? 0) > Date.now() ||
        !settings.enabled ||
        record.ownerId !== settings.ownerId
      )
        continue;
      active.add(record.id);
      try {
        const run = ctx.host.submit({
          mode: 'ops.alert',
          partitionKey: 'ops-alerts',
          input: { id: record.id },
          timeoutMs: 15000,
          maxWaitMs: 30000,
        });
        void ctx.host
          .wait(run.id)
          .finally(() => {
            active.delete(record.id);
          })
          .catch(() => {});
      } catch {
        active.delete(record.id);
      }
    }
  };
  ctx.provide(operationsAlertService, {
    alert(input) {
      const safe = schema.parse(redactKnownSecrets(input, config.get()));
      const previous = records.find((a) => a.id === safe.id);
      if (previous) return;
      const settings = config.get().operations.alerts;
      if (!settings.enabled || !settings.ownerId) {
        control.log({
          source: safe.source,
          actor: 'system',
          action: 'alert',
          status: 'skipped',
          message: '运维报警未开启或未配置主人 QQ，跳过通知',
        });
        return;
      }
      if (records.length >= 100) {
        const index = records.findIndex((a) => !['pending', 'sending'].includes(a.status));
        if (index < 0) {
          control.log({
            source: safe.source,
            actor: 'system',
            action: 'alert',
            status: 'failed',
            message: '报警队列已满',
          });
          return;
        }
        records.splice(index, 1);
      }
      records.push({ ...safe, ownerId: settings.ownerId, at: Date.now(), attempts: 0, status: 'pending' });
      save();
      pump();
    },
  });
  const timer = setInterval(pump, 1000);
  timer.unref?.();
  ctx.effect(() => clearInterval(timer));
  ctx.effect(
    ctx.host.subscribe((e) => {
      if (e.type === 'adapter.changed' || e.type === 'config.changed') pump();
    }),
  );
  return {
    list: () =>
      records
        .slice()
        .reverse()
        .map((a) => ({ ...a })),
  };
}
