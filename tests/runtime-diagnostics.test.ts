import { afterEach, expect, test, vi } from 'vitest';
import { instrumentSyncOperations, measureSyncOperation } from '@qq-harness/domain';
import { SlowOperationBuffer } from '../plugins/ops-control/src/memory-monitor.js';

afterEach(() => vi.restoreAllMocks());

test('slow synchronous spans preserve receivers, results and transaction errors; contain no arguments', () => {
  const publish = vi.fn();
  const clock = vi.spyOn(performance, 'now');
  const store = instrumentSyncOperations(
    {
      calls: 0,
      read(_secret: string) {
        return ++this.calls;
      },
      fail(error: Error): never {
        throw error;
      },
    },
    'storage-sqlite',
    'store',
    publish,
  );
  clock.mockReturnValueOnce(0).mockReturnValueOnce(140);
  expect(store.read('PRIVATE_ARGUMENT')).toBe(1);
  expect(publish).toHaveBeenCalledWith(
    'runtime.slow-operation',
    expect.objectContaining({
      pluginId: 'storage-sqlite',
      operation: 'store.read',
      durationMs: 140,
    }),
  );
  const failure = new Error('PRIVATE_ERROR');
  clock.mockReturnValueOnce(200).mockReturnValueOnce(450);
  expect(() => store.fail(failure)).toThrow(failure);
  expect(JSON.stringify(publish.mock.calls)).not.toMatch(/PRIVATE_/);
  clock.mockReturnValueOnce(500).mockReturnValueOnce(501);
  expect(store.read('FAST_ARGUMENT')).toBe(2);
  expect(publish).toHaveBeenCalledTimes(2);
});

test('diagnostic sink failures cannot replace application return values or thrown errors', () => {
  vi.spyOn(performance, 'now')
    .mockReturnValueOnce(0)
    .mockReturnValueOnce(101)
    .mockReturnValueOnce(200)
    .mockReturnValueOnce(301);
  const publish = () => {
    throw Error('diagnostic sink unavailable');
  };
  expect(measureSyncOperation(publish, 'fixture', 'read', () => 7)).toBe(7);
  const original = new Error('original');
  expect(() =>
    measureSyncOperation(publish, 'fixture', 'write', () => {
      throw original;
    }),
  ).toThrow(original);
});

test('slow-operation buffer bounds long idle periods and strips private payloads and invalid labels', () => {
  const buffer = new SlowOperationBuffer();
  for (let i = 0; i < 1000; i++)
    buffer.record({
      at: i,
      pluginId: 'fixture',
      operation: 'store.read',
      durationMs: 100 + i,
      args: 'PRIVATE_BODY',
    });
  buffer.record({ at: 1, pluginId: 'fixture', operation: 'body contains private text', durationMs: 5000 });
  buffer.record({ at: 1, pluginId: 'fixture', operation: 'store.read', durationMs: Infinity });
  const spans = buffer.drain();
  expect(spans).toHaveLength(20);
  expect(spans[0]?.durationMs).toBe(1099);
  expect(spans.at(-1)?.durationMs).toBe(1080);
  expect(JSON.stringify(spans)).not.toContain('PRIVATE_BODY');
  expect(buffer.drain()).toEqual([]);
});
