import type { ImageGenerationStatus } from '@qq-harness/contracts';

export type RemoteTask = ImageGenerationStatus['tasks'][number] & {
  files?: { url: string; size: number; sha256: string }[];
};
export interface ImageBinding {
  requestId: string;
  taskId?: string;
  chatKey: string;
  runId: string;
  autoSend: boolean;
  // Historical bindings omit this flag: an upgrade must not announce old failures.
  notifyFailure?: boolean;
  delivery: 'none' | 'sending' | 'sent' | 'unknown';
  messageId?: string;
  deliveryRunId?: string;
  attempts: number;
  retryAt?: number;
  remote?: RemoteTask;
}

/** Derived indexes only. Storage keeps its existing array of durable QQ receipts. */
export class BindingIndex {
  readonly byRequest = new Map<string, ImageBinding>();
  readonly byTask = new Map<string, ImageBinding>();
  readonly pending = new Set<ImageBinding>();
  private versions = new WeakMap<ImageBinding, number>();
  private observations = new Map<string, RemoteTask>();

  track(binding: ImageBinding) {
    this.byRequest.set(binding.requestId, binding);
    if (binding.taskId) this.byTask.set(binding.taskId, binding);
    if (!binding.taskId || (binding.autoSend && binding.delivery !== 'sent')) this.pending.add(binding);
    else this.pending.delete(binding);
  }

  // A slower poll must not regress a newer scoped read, webhook or delivery check.
  observe(binding: ImageBinding, task: RemoteTask, version: number) {
    if (binding.taskId && task.id !== binding.taskId) throw Error('生图任务标识与会话绑定不一致');
    if (version < (this.versions.get(binding) ?? 0)) return binding.remote!;
    this.versions.set(binding, version);
    binding.remote = task;
    this.observations.set(task.id, task);
    return task;
  }

  // A scoped lookup may see a completion outside the latest 50 global tasks.
  // Keep its newest value until a global refresh hands it to the failure monitor.
  report(global: RemoteTask[], receive: (tasks: RemoteTask[]) => void) {
    const batch = new Map(this.observations);
    for (const task of global) batch.set(task.id, this.byTask.get(task.id)?.remote ?? task);
    receive([...batch.values()]);
    this.observations.clear();
  }
}
