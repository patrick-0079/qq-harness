import { expect, test, vi } from 'vitest';
import {
  BindingIndex,
  type ImageBinding,
  type RemoteTask,
} from '../plugins/image-generation/src/bindings.js';
import { ScopeRefresh } from '../plugins/image-generation/src/refresh.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

test('同一批并发刷新共用读取，读取期间的新请求合并到下一次，其他会话独立完成', async () => {
  const first = gate(),
    started = gate();
  const read = vi.fn(async (scope?: string) => {
    if (scope === 'a' && read.mock.calls.length === 1) {
      started.release();
      await first.wait;
    }
  });
  const queue = new ScopeRefresh(new AbortController().signal, read);
  const batch = Array.from({ length: 20 }, () => queue.request('a'));
  await started.wait;
  const later = Array.from({ length: 20 }, () => queue.request('a'));
  await Promise.all([queue.request('b'), queue.request()]);
  expect(read.mock.calls).toEqual([['a'], ['b'], [undefined]]);
  first.release();
  await Promise.all([...batch, ...later]);
  expect(read.mock.calls.at(-1)).toEqual(['a']);
  expect(read).toHaveBeenCalledTimes(4);
});

test('刷新失败不阻断后续请求，插件卸载后不启动已排队读取', async () => {
  const controller = new AbortController(),
    first = gate(),
    second = gate();
  let n = 0;
  const queue = new ScopeRefresh(controller.signal, async () => {
    if (++n === 1) {
      await first.wait;
      throw Error('offline');
    }
    await second.wait;
  });
  const a = queue.request();
  await Promise.resolve();
  const b = queue.request();
  first.release();
  await expect(a).rejects.toThrow('offline');
  await Promise.resolve();
  expect(n).toBe(2);
  const c = queue.request();
  controller.abort(new Error('disposed'));
  second.release();
  await b;
  await expect(c).rejects.toThrow('disposed');
  await expect(queue.request()).rejects.toThrow('disposed');
  expect(n).toBe(2);
});

test('迟到的轮询结果不能覆盖回调确认的终态，已发送的绑定退出待处理索引', () => {
  const b: ImageBinding = {
    requestId: 'request',
    chatKey: 'group:1',
    runId: 'run',
    autoSend: true,
    delivery: 'none',
    attempts: 0,
  };
  const done: RemoteTask = {
    id: 'task',
    state: 'succeeded',
    model: 'star3',
    submittedAt: 1,
    archived: true,
    archiveError: false,
    delivery: 'none',
    autoSend: false,
  };
  const bindings = new BindingIndex();
  bindings.track(b);
  expect(bindings.byRequest.get(b.requestId)).toBe(b);
  b.taskId = done.id;
  bindings.track(b);
  expect(bindings.byTask.get(done.id)).toBe(b);
  expect(bindings.pending.has(b)).toBe(true);
  bindings.observe(b, done, 10);
  expect(bindings.observe(b, { ...done, state: 'pending', archived: false }, 9)).toBe(done);
  expect(b.remote).toBe(done);
  expect(() => bindings.observe(b, { ...done, id: 'other' }, 11)).toThrow('不一致');
  b.delivery = 'sent';
  bindings.track(b);
  expect(bindings.pending.size).toBe(0);
  expect(bindings.byTask.get(done.id)?.delivery).toBe('sent');
  const receive = vi.fn<(tasks: RemoteTask[]) => void>();
  const unbound = { ...done, id: 'unbound' };
  bindings.report([{ ...done, state: 'pending' }, unbound], receive);
  expect(receive).toHaveBeenLastCalledWith([done, unbound]);
  bindings.report([], receive);
  expect(receive).toHaveBeenLastCalledWith([]);
  // A later callback can complete outside the global page, even if reporting failed once.
  const changed = { ...done, completedAt: 123 };
  bindings.observe(b, changed, 12);
  expect(() =>
    bindings.report([], () => {
      throw Error('busy');
    }),
  ).toThrow('busy');
  bindings.report([], receive);
  expect(receive).toHaveBeenLastCalledWith([changed]);
});
