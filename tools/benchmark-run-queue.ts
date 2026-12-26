import assert from 'node:assert/strict';
import { Runs } from '../packages/kernel/src/runs.js';

// Submit synchronously before the mode executors run. Timings exclude draining the queue.
const count = 500;
for (const concurrency of [1, 32, 64]) {
  const samples: number[] = [];
  for (let round = 0; round < 12; round++) {
    const pool = new Runs(
      () => {},
      () => 0,
      concurrency,
    );
    pool.configure(concurrency, count);
    pool.register(
      'benchmark',
      {
        id: 'work',
        input: { parse: Number },
        execute: async () => {},
      },
      () => true,
    );
    const submit = (i: number) =>
      pool.submit({ mode: 'work', partitionKey: 'part-' + i, input: i, timeoutMs: 0 });
    try {
      for (let i = 0; i < concurrency; i++) assert.equal(submit(i).status, 'running');
      const start = performance.now();
      for (let i = 0; i < count; i++) submit(concurrency + i);
      const ms = performance.now() - start;
      assert.equal(pool.list().filter((r) => r.status === 'queued').length, count);
      if (round >= 3) samples.push(ms);
    } finally {
      await pool.stop();
    }
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({ concurrency, count, samples: samples.length, medianMs: samples[4] }));
}
