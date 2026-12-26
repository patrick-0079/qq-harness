import type { ModeDefinition, RunRecord } from '@qq-harness/plugin-sdk';

type Lane = ModeDefinition['lane'];
interface Entry<T> {
  job: T;
  order: number;
}
interface LaneState<T> {
  waiting: Map<string, Entry<T>>;
  running: number;
}

/** Only top-level runs take slots. All three lanes share the same partition locks. */
export class RunQueue<T extends { lane: Lane; record: RunRecord }> {
  private lanes = new Map<Lane, LaneState<T>>();
  private partitions = new Set<string>();
  private sequence = 0;

  private state(lane: Lane) {
    let state = this.lanes.get(lane);
    if (!state) {
      state = { waiting: new Map(), running: 0 };
      this.lanes.set(lane, state);
    }
    return state;
  }

  assertSpace(lane: Lane, limit: number) {
    if (this.state(lane).waiting.size >= (lane ? 20 : limit)) throw new Error('运行队列已满');
  }

  enqueue(job: T) {
    this.state(job.lane).waiting.set(job.record.id, { job, order: this.sequence++ });
  }

  remove(job: T) {
    return this.state(job.lane).waiting.delete(job.record.id);
  }

  take(concurrency: number): T | undefined {
    // Pick the oldest runnable entry across lanes. A busy partition must not
    // block later work, but freeing it restores its original place in FIFO.
    let first: Entry<T> | undefined;
    for (const [lane, state] of this.lanes) {
      if (state.running >= (lane ? 1 : concurrency)) continue;
      for (const entry of state.waiting.values()) {
        if (first && entry.order > first.order) break;
        if (this.partitions.has(entry.job.record.partitionKey)) continue;
        first = entry;
        break;
      }
    }
    if (!first) return;
    const job = first.job;
    const state = this.state(job.lane);
    state.waiting.delete(job.record.id);
    state.running++;
    this.partitions.add(job.record.partitionKey);
    return job;
  }

  release(job: T) {
    this.state(job.lane).running--;
    this.partitions.delete(job.record.partitionKey);
  }
}
