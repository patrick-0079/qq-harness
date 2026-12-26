import { afterEach, expect, test, vi } from 'vitest';
import type { ModeDefinition, RunRecord } from '@qq-harness/plugin-sdk';
import { RunQueue } from '../packages/kernel/src/run-queue.js';
import { Runs } from '../packages/kernel/src/runs.js';

type Lane = ModeDefinition['lane'];
type Job = { lane: Lane; record: RunRecord };
const lanes: Lane[] = [undefined, 'background', 'control'];
const pools: Runs[] = [];
afterEach(async () => {
  for (const runs of pools.splice(0)) await runs.stop();
  vi.useRealTimers();
});

test('混合队列在插入、撤销、扩缩容时始终选取全局最早可运行项', () => {
  const queue = new RunQueue<Job>();
  const waiting: Job[] = [],
    running: Job[] = [];
  let seed = 73;
  const next = (bound: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % bound;
  };
  for (let i = 0; i < 3000; i++) {
    if (running.length && next(5) < 3) queue.release(running.splice(next(running.length), 1)[0]!);
    if (waiting.length && next(3) === 0) {
      const removed = waiting.splice(next(waiting.length), 1)[0]!;
      expect(queue.remove(removed)).toBe(true);
      expect(queue.remove(removed)).toBe(false);
    }
    const job: Job = {
      lane: lanes[next(lanes.length)],
      record: { id: String(i), mode: 'test', partitionKey: String(next(9)), status: 'queued', createdAt: 0 },
    };
    queue.enqueue(job);
    waiting.push(job);
    const concurrency = 1 + next(5);
    while (true) {
      const index = waiting.findIndex(
        (item) =>
          !running.some((active) => active.record.partitionKey === item.record.partitionKey) &&
          running.filter((active) => active.lane === item.lane).length < (item.lane ? 1 : concurrency),
      );
      const actual = queue.take(concurrency);
      expect(actual).toBe(waiting[index]);
      if (index < 0) break;
      running.push(waiting.splice(index, 1)[0]!);
    }
  }
});

function fixture() {
  const changes: RunRecord[] = [];
  const pool = new Runs(
    (_, record) => changes.push(record as RunRecord),
    () => 1,
    1,
  );
  pools.push(pool);
  const unblock = new Map<string, () => void>();
  for (const lane of lanes) {
    pool.register(
      'fixture',
      {
        id: lane ?? 'main',
        lane,
        input: { parse: (input) => String(input) },
        async execute(run, input) {
          await new Promise<void>((resolve) => unblock.set(run.id, resolve));
          return { input };
        },
      },
      () => true,
    );
  }
  const submit = (key: string, mode = 'main', maxWaitMs?: number) =>
    pool.submit({ mode, input: key, partitionKey: key, timeoutMs: 0, maxWaitMs });
  return { pool, changes, submit, unblock };
}

test('三个通道共享分区锁，阻塞项被跳过后仍保留提交次序', async () => {
  const { pool, changes, submit } = fixture();
  const owner = submit('a'),
    control = submit('a', 'control'),
    regular = submit('a');
  const background = submit('b', 'background'),
    free = submit('c');
  expect([owner.status, control.status, regular.status, background.status, free.status]).toEqual([
    'running',
    'queued',
    'queued',
    'running',
    'queued',
  ]);
  pool.cancel(owner.id);
  await pool.wait(owner.id);
  const started = () => changes.filter((r) => r.status === 'running').map((r) => r.id);
  expect(started()).toEqual([owner.id, background.id, control.id, free.id]);
  pool.cancel(free.id);
  await pool.wait(free.id);
  expect(started()).not.toContain(regular.id);
  pool.cancel(control.id);
  await pool.wait(control.id);
  expect(started().at(-1)).toBe(regular.id);
});

test('排队超时和手动撤销立即归还各自通道的容量，停止期间不再接收任务', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { pool, submit, changes } = fixture();
  pool.configure(1, 1);
  submit('active');
  const timed = submit('wait', 'main', 5);
  expect(() => submit('full')).toThrow('队列已满');
  submit('maintenance', 'control');
  const queued = Array.from({ length: 20 }, (_, i) => submit(String(i), 'control'));
  expect(() => submit('extra', 'control')).toThrow('队列已满');
  expect(pool.cancel(queued[0]!.id)).toBe(true);
  expect(pool.cancel(queued[0]!.id)).toBe(false);
  expect(submit('extra', 'control').status).toBe('queued');
  await vi.advanceTimersByTimeAsync(5);
  expect(await pool.wait(timed.id)).toMatchObject({ status: 'cancelled', error: '排队超时' });
  expect(submit('replacement').status).toBe('queued');
  await pool.stop();
  expect(changes.filter((r) => r.status === 'running')).toHaveLength(2);
  expect(pool.list().every((r) => r.status === 'cancelled')).toBe(true);
  expect(() => submit('late')).toThrow('运行时关闭');
});

test('等待者、事件监听器和历史查询互不共享可变结果', async () => {
  const { pool, submit, changes, unblock } = fixture();
  const job = submit('original');
  const a = pool.wait(job.id),
    b = pool.wait(job.id);
  await Promise.resolve();
  unblock.get(job.id)!();
  const first = await a;
  (first.result as { input: string }).input = 'mutated';
  changes.at(-1)!.result = 'listener';
  expect((await b).result).toEqual({ input: 'original' });
  expect((await pool.wait(job.id)).result).toEqual({ input: 'original' });
  expect(pool.list()[0]?.result).toEqual({ input: 'original' });
  expect(pool.cancel(job.id)).toBe(false);
});

test('运行事件内同步提交时能立即使用空闲槽，无法抢占事件所属分区', async () => {
  const nested: RunRecord[] = [];
  const pool = new Runs(
    (_, payload) => {
      const record = payload as RunRecord;
      if (record.status === 'running' && record.partitionKey === 'first' && !nested.length) {
        nested.push(pool.submit({ mode: 'work', partitionKey: 'first', input: 2 }));
        nested.push(pool.submit({ mode: 'work', partitionKey: 'other', input: 3 }));
      }
    },
    () => 1,
    2,
  );
  pools.push(pool);
  pool.register(
    'fixture',
    { id: 'work', input: { parse: Number }, execute: async (_, value) => value },
    () => true,
  );
  pool.submit({ mode: 'work', partitionKey: 'first', input: 1 });
  expect(nested.map((r) => r.status)).toEqual(['queued', 'running']);
  expect((await Promise.all(nested.map((r) => pool.wait(r.id)))).map((r) => r.result)).toEqual([2, 3]);
});

test('保留运行中的任务，历史超限时按提交顺序淘汰已结束项', async () => {
  const { pool, submit } = fixture();
  const first = submit('locked');
  const removed = submit('locked');
  pool.cancel(removed.id);
  for (let i = 0; i < 501; i++) pool.cancel(submit('locked').id);
  expect(pool.list()).toHaveLength(500);
  expect(pool.list().at(-1)?.id).toBe(first.id);
  await expect(pool.wait(removed.id)).rejects.toThrow('运行不存在');
  pool.cancel(first.id);
  expect((await pool.wait(first.id)).status).toBe('cancelled');
});
