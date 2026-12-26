import { expect, test } from 'vitest';
import { Runtime } from '@qq-harness/kernel';
import { z } from 'zod';

test('维护单槽独立于聊天和管理运行，第二个维护任务有界排队', async () => {
  const runtime = new Runtime({ concurrency: 1 });
  const release: (() => void)[] = [];
  runtime.install({ id: 'lane-fixture', setup(ctx) {
    for (const lane of ['background', 'control', undefined] as const) ctx.mode({
      id: lane ?? 'chat', lane, input: z.object({}),
      execute: () => new Promise<void>(resolve => release.push(resolve)),
    });
  } });
  await runtime.start();
  try {
    const background = runtime.submit({ mode: 'background', input: {}, partitionKey: 'maintenance-1' });
    const queued = runtime.submit({ mode: 'background', input: {}, partitionKey: 'maintenance-2' });
    const chat = runtime.submit({ mode: 'chat', input: {}, partitionKey: 'chat-1' });
    const control = runtime.submit({ mode: 'control', input: {}, partitionKey: 'control-1' });
    const states = new Map(runtime.listRuns().map(run => [run.id, run.status]));
    expect(states.get(background.id)).toBe('running');
    expect(states.get(queued.id)).toBe('queued');
    expect(states.get(chat.id)).toBe('running');
    expect(states.get(control.id)).toBe('running');
    runtime.cancel(queued.id);
    await Promise.resolve();
    release.splice(0).forEach(done => done());
    await Promise.all([runtime.wait(background.id), runtime.wait(chat.id), runtime.wait(control.id)]);
  } finally { await runtime.stop(); }
});
