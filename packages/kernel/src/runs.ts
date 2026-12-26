import { randomUUID } from 'node:crypto';
import type { Disposer, ModeDefinition, RunContext, RunRecord, RunRequest } from '@qq-harness/plugin-sdk';
import { RunQueue } from './run-queue.js';

interface Mode {
  owner: string;
  definition: ModeDefinition;
  active: () => boolean;
}
interface Job {
  record: RunRecord;
  request: RunRequest;
  mode: Mode;
  lane: ModeDefinition['lane'];
  controller: AbortController;
  resolve: () => void;
  promise: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  operation: boolean;
}
export class Runs {
  private modes = new Map<string, Mode>();
  private jobs = new Map<string, Job>();
  private records = new Map<string, RunRecord>();
  private queue = new RunQueue<Job>();
  private stopping = false;
  private operationParents = new Set<string>();
  private queueLimit = 200;
  private guards = new Set<(owner: string, mode: string) => void>();
  guard(fn: (owner: string, mode: string) => void): Disposer {
    this.guards.add(fn);
    return () => {
      this.guards.delete(fn);
    };
  }
  private admit(mode: Mode) {
    for (const guard of this.guards) guard(mode.owner, mode.definition.id);
  }
  configure(concurrency: number, queueLimit: number) {
    if (
      !Number.isInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > 64 ||
      !Number.isInteger(queueLimit) ||
      queueLimit < 1
    )
      throw Error('运行池配置无效');
    this.concurrency = concurrency;
    this.queueLimit = queueLimit;
    this.pump();
  }
  constructor(
    private publish: (type: string, payload: unknown) => void,
    private revision: () => number,
    private concurrency = 2,
  ) {}
  register<T>(owner: string, definition: ModeDefinition<T>, active: () => boolean): Disposer {
    if (this.modes.has(definition.id)) throw new Error(`重复运行模式：${definition.id}`);
    const entry: Mode = {
      owner,
      definition: definition as ModeDefinition,
      active,
    };
    this.modes.set(definition.id, entry);
    return () => {
      if (this.modes.get(definition.id) === entry) this.modes.delete(definition.id);
      for (const job of this.jobs.values()) if (job.mode === entry) this.cancel(job.record.id);
    };
  }
  private track(mode: Mode, request: RunRequest, partitionKey: string, parentId?: string): Job {
    const record: RunRecord = {
      id: randomUUID(),
      ...(parentId ? { parentId } : {}),
      owner: mode.owner,
      mode: request.mode,
      partitionKey,
      status: 'queued',
      createdAt: Date.now(),
    };
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const job: Job = {
      record,
      request,
      mode,
      lane: mode.definition.lane,
      controller: new AbortController(),
      promise,
      resolve,
      operation: parentId !== undefined,
    };
    this.jobs.set(record.id, job);
    this.records.set(record.id, record);
    return job;
  }
  submit<T>(request: RunRequest<T>): RunRecord {
    if (this.stopping) throw new Error('运行时关闭');
    const mode = this.modes.get(request.mode);
    if (!mode?.active()) throw new Error(`运行模式未就绪：${request.mode}`);
    this.admit(mode);
    this.queue.assertSpace(mode.definition.lane, this.queueLimit);
    const input = mode.definition.input.parse(request.input);
    const partitionKey = mode.definition.partitionKey?.(input) ?? request.partitionKey;
    const job = this.track(mode, { ...request, input }, partitionKey);
    const { record } = job;
    this.queue.enqueue(job);
    if (request.maxWaitMs && request.maxWaitMs > 0)
      job.timer = setTimeout(() => this.cancel(record.id, '排队超时'), request.maxWaitMs);
    this.publish('run.changed', structuredClone(record));
    this.pump();
    return structuredClone(record);
  }
  private pump(): void {
    while (!this.stopping) {
      const job = this.queue.take(this.concurrency);
      if (!job) return;
      if (job.timer) clearTimeout(job.timer);
      void this.execute(job);
    }
  }
  async operation<T>(parent: RunContext, request: RunRequest<T>): Promise<RunRecord> {
    parent.assertActive();
    const parentJob = this.jobs.get(parent.id),
      mode = this.modes.get(request.mode);
    if (!parentJob || parentJob.record.status !== 'running' || parentJob.operation)
      throw new Error('操作必须绑定正在执行的顶层运行');
    if (this.operationParents.has(parent.id)) throw new Error('父运行已有执行中的操作');
    if (!mode?.active() || !mode.definition.operation) throw new Error('该模式不支持绑定操作');
    this.admit(mode);
    const input = mode.definition.input.parse(request.input),
      partitionKey = mode.definition.partitionKey?.(input) ?? request.partitionKey;
    const remaining = parent.deadline - Date.now();
    if (remaining <= 0) throw new Error('父运行期限已过');
    const timeoutMs =
      request.timeoutMs === 0
        ? Number.isFinite(remaining)
          ? remaining
          : 0
        : Math.min(request.timeoutMs ?? 120000, remaining);
    parent.signal.throwIfAborted();
    const job = this.track(mode, { ...request, input, timeoutMs }, partitionKey, parent.id);
    const { record } = job;
    const abort = () => this.cancel(record.id, '父运行已取消');
    this.operationParents.add(parent.id);
    parent.signal.addEventListener('abort', abort, { once: true });
    try {
      // 操作不占用另一个顶层槽，也不等待父运行持有的会话锁。操作模式必须自行串行化副作用。
      await this.execute(job);
      return structuredClone(record);
    } finally {
      parent.signal.removeEventListener('abort', abort);
      this.operationParents.delete(parent.id);
    }
  }
  private async execute(job: Job): Promise<void> {
    const { record, controller, mode, request } = job;
    record.status = 'running';
    record.startedAt = Date.now();
    const timeout = request.timeoutMs ?? 120000;
    const run: RunContext = {
      id: record.id,
      signal: controller.signal,
      deadline: timeout === 0 ? Infinity : Date.now() + timeout,
      revision: this.revision(),
      assertActive: () => {
        controller.signal.throwIfAborted();
        if (record.status !== 'running') throw new Error('运行已经结束');
        if (!mode.active()) throw new Error('模式所属插件已停用');
        this.admit(mode);
      },
    };
    if (timeout > 0) job.timer = setTimeout(() => this.cancel(record.id, '运行超时'), timeout);
    this.publish('run.changed', structuredClone(record));
    let abort!: () => void;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => {
          run.assertActive();
          return mode.definition.execute(run, request.input);
        }),
        new Promise<never>((_, reject) => {
          abort = () => reject(controller.signal.reason);
          controller.signal.addEventListener('abort', abort, { once: true });
        }),
      ]);
      run.assertActive();
      record.result = structuredClone(result);
      record.status = 'completed';
    } catch (error) {
      record.status = controller.signal.aborted ? 'cancelled' : 'failed';
      record.error = error instanceof Error ? error.message : String(error);
    } finally {
      controller.signal.removeEventListener('abort', abort);
      if (job.timer) clearTimeout(job.timer);
      record.endedAt = Date.now();
      if (!job.operation) this.queue.release(job);
      this.finish(job);
      this.pump();
    }
  }
  private finish(job: Job): void {
    // History must not retain request payloads, abort listeners or unloaded plugin instances.
    this.jobs.delete(job.record.id);
    job.resolve();
    this.publish('run.changed', structuredClone(job.record));
    if (this.records.size > 500) {
      for (const [id, record] of this.records) {
        if (record.endedAt !== undefined) this.records.delete(id);
        if (this.records.size <= 500) break;
      }
    }
  }
  cancel(id: string, reason = '运行已取消'): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.controller.abort(new Error(reason));
    if (job.record.status === 'queued' && this.queue.remove(job)) {
      if (job.timer) clearTimeout(job.timer);
      job.record.status = 'cancelled';
      job.record.error = reason;
      job.record.endedAt = Date.now();
      this.finish(job);
      this.pump();
    }
    return true;
  }
  list(options?: { includeResult?: boolean }): RunRecord[] {
    const rows = [...this.records.values()].reverse();
    // All fields other than result are scalars. Status panels only need the headers.
    return options?.includeResult === false
      ? rows.map(({ result: _result, ...record }) => record)
      : rows.map((record) => structuredClone(record));
  }
  async wait(id: string): Promise<RunRecord> {
    const record = this.records.get(id);
    if (!record) throw new Error('运行不存在');
    const job = this.jobs.get(id);
    if (job) await job.promise;
    return structuredClone(record);
  }
  async stop(): Promise<void> {
    this.stopping = true;
    for (const id of this.jobs.keys()) this.cancel(id, '运行时关闭');
    await Promise.all([...this.jobs.values()].map((job) => job.promise));
  }
}
