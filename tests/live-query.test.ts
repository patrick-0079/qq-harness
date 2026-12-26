import { afterEach, expect, test, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { createQueryEventInvalidator } from '../packages/client-sdk/src/live-query.js';
import { ApiClient } from '../packages/client-sdk/src/index.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
test('SSE decodes split CRLF and UTF-8, cancels the stream and skips later events on disposal', async () => {
  const scope = new AbortController();
  const events: [string, unknown][] = [];
  const cancel = vi.fn();
  const bytes = new TextEncoder().encode('event: update\r\ndata: {"payload":"月"}\r\n\r\n');
  const stream = new ReadableStream({
    start(controller) {
      for (const byte of bytes.slice(0, -1)) controller.enqueue(Uint8Array.of(byte));
      controller.enqueue(new TextEncoder().encode('\nevent: late\ndata: {}\n\n'));
    },
    cancel,
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream)));
  await new ApiClient(() => '').scoped(scope.signal).events((type, payload) => {
    events.push([type, payload]);
    if (type !== 'hello') scope.abort();
  }, AbortSignal.timeout(1000));
  expect(events).toEqual([['hello', undefined], ['update', '月']]);
  expect(cancel).toHaveBeenCalledOnce();
  expect(stream.locked).toBe(false);
});
test('SSE forwards parsed host payload to scoped subscriptions', async () => {
  const abort = new AbortController(),
    events: [string, unknown][] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'event: memory.changed\ndata: {"type":"memory.changed","payload":{"chatKey":"group:1"}}\n\n',
              ),
            );
            controller.close();
          },
        }),
      ),
    ),
  );
  await new ApiClient(() => '').events((type, payload) => {
    events.push([type, payload]);
    if (type === 'memory.changed') abort.abort();
  }, abort.signal);
  expect(events).toContainEqual(['memory.changed', { chatKey: 'group:1' }]);
});
test('scoped event bursts refresh only subscribed records; tasks and legacy refresh never re-read them', async () => {
  vi.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const reads = [
    vi.fn(async () => 'records'),
    vi.fn(async () => 'other'),
    vi.fn(async () => 'tasks'),
    vi.fn(async () => 'legacy'),
  ];
  const observers = [
    { events: ['memory.changed'], eventScope: { chatKey: 'group:1' } },
    { events: ['memory.changed'], eventScope: { chatKey: 'group:2' } },
    { events: ['memory.request.changed'], eventScope: { chatKey: 'group:1' } },
    undefined,
  ].map(
    (meta, index) => new QueryObserver(client, { queryKey: [String(index)], queryFn: reads[index], meta }),
  );
  const unsubscribe = observers.map((observer) => observer.subscribe(() => {}));
  await vi.advanceTimersByTimeAsync(1);
  const live = createQueryEventInvalidator(client);
  for (let i = 0; i < 100; i++) live.event('memory.request.changed', { chatKey: 'group:1' });
  await vi.advanceTimersByTimeAsync(250);
  expect(reads.map((read) => read.mock.calls.length)).toEqual([1, 1, 2, 1]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(reads.map((read) => read.mock.calls.length)).toEqual([1, 1, 2, 2]);
  live.event('memory.changed', { chatKey: 'group:1' });
  await vi.advanceTimersByTimeAsync(250);
  expect(reads.map((read) => read.mock.calls.length)).toEqual([2, 1, 2, 2]);
  live.event('hello');
  await vi.advanceTimersByTimeAsync(250);
  expect(reads.map((read) => read.mock.calls.length)).toEqual([3, 2, 3, 3]);
  live.dispose();
  unsubscribe.forEach((off) => off());
  client.clear();
});
