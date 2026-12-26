import type { PluginContext } from '@qq-harness/plugin-sdk';
import {
  configService,
  storageService,
  systemControlService,
  operationsAlertService,
} from '@qq-harness/domain';
interface State {
  armedAt: number;
  at: number;
  ids: string[];
  failures: number;
  latched: boolean;
  presenceRevision: number;
}
/** Cursor and streak only: task observations remain owned by Console. */
export class ImageFailureMonitor {
  private state: State;
  constructor(private ctx: PluginContext) {
    this.state = (ctx.use(storageService).state('image-generation', 'failure-monitor') as State) ?? {
      armedAt: Date.now(),
      at: 0,
      ids: [],
      failures: 0,
      latched: false,
      presenceRevision: ctx.use(systemControlService).get().revision,
    };
    this.save();
  }
  private save() {
    this.ctx.use(storageService).setState('image-generation', 'failure-monitor', this.state);
  }
  policyChanged() {
    const presence = this.ctx.use(systemControlService).get();
    if (presence.revision === this.state.presenceRevision) return;
    this.state.presenceRevision = presence.revision;
    if (presence.state === 'online') {
      this.state.failures = 0;
      this.state.latched = false;
    }
    this.save();
  }
  observe(tasks: { id: string; state: string; completedAt?: number }[]) {
    this.policyChanged();
    const config = this.ctx.use(configService);
    const limit = (config.section?.('imageGeneration') ?? config.get().imageGeneration).failureThreshold;
    const ordered = tasks
      .filter(
        (t) =>
          ['succeeded', 'failed', 'cancelled'].includes(t.state) &&
          Number.isFinite(t.completedAt) &&
          t.completedAt! >= this.state.armedAt,
      )
      .sort((a, b) => a.completedAt! - b.completedAt! || a.id.localeCompare(b.id));
    for (const task of ordered) {
      const at = task.completedAt!;
      if (at < this.state.at || (at === this.state.at && this.state.ids.includes(task.id))) continue;
      if (at > this.state.at) {
        this.state.at = at;
        this.state.ids = [];
      }
      this.state.ids.push(task.id);
      if (!limit || task.state === 'succeeded') {
        this.state.failures = 0;
        this.state.latched = false;
      } else if (task.state === 'failed' && !this.state.latched) this.state.failures++;
      const trigger = limit > 0 && this.state.failures >= limit && !this.state.latched;
      if (trigger) this.state.latched = true;
      this.save();
      if (!trigger) continue;
      const control = this.ctx.use(systemControlService);
      control.change(
        {
          state: 'offline',
          reason: `AI生图连续失败${this.state.failures}次`,
          requestId: 'image-failure:' + task.id,
        },
        'image-generation',
        'system',
      );
      let alerts;
      try {
        alerts = this.ctx.use(operationsAlertService);
      } catch {
        /* Optional capability. */
      }
      if (alerts)
        alerts.alert({
          id: 'image-failure:' + task.id,
          source: 'image-generation',
          title: 'AI生图连续失败，系统已下线',
          message: `连续失败：${this.state.failures}次（阈值${limit}次）。\n最近任务：${task.id}\n请检查 Image Console 失败原因及日志，排查后可用 /ctrl 上线 恢复。`,
        });
      else
        control.log({
          source: 'image-generation',
          actor: 'system',
          action: 'alert',
          status: 'skipped',
          message: '连续生图失败已下线；运维报警接口不可用，跳过通知',
        });
    }
  }
}
