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
  expect(events).toEqual([
    ['hello', undefined],
    ['update', '月'],
  ]);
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

test('one hello per connection, a missing heartbeat cancels the reader and reconnects', async () => {
  vi.useFakeTimers();
  const abort = new AbortController();
  const cancel = vi.fn();
  const events: [string, unknown][] = [];
  const disconnected = vi.fn();
  let revision = 0;
  const fetch = vi.fn(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'event: hello\ndata: {"revision":' + ++revision + '}\n\nevent: heartbeat\ndata: {}\n\n',
              ),
            );
          },
          cancel,
        }),
      ),
  );
  vi.stubGlobal('fetch', fetch);
  const running = new ApiClient(() => '').events(
    (type, payload) => {
      events.push([type, payload]);
      if (revision === 2) abort.abort();
    },
    abort.signal,
    { compact: true, onDisconnect: disconnected },
  );
  await vi.advanceTimersByTimeAsync(44999);
  expect(events).toEqual([['hello', { revision: 1 }]]);
  expect(fetch).toHaveBeenCalledWith(
    '/api/events',
    expect.objectContaining({
      headers: { 'X-Harness-Events': 'refresh' },
    }),
  );
  expect(disconnected).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(501);
  await running;
  expect(events).toEqual([
    ['hello', { revision: 1 }],
    ['hello', { revision: 2 }],
  ]);
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(disconnected).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test('a query in flight receives one trailing update, never losing a newer snapshot', async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  const live = createQueryEventInvalidator(client);
  let release!: (value: string) => void;
  const pending = new Promise<string>((resolve) => {
    release = resolve;
  });
  const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValue('new');
  const observer = new QueryObserver(client, {
    queryKey: ['overview'],
    queryFn: read,
    meta: { events: ['changed'] },
  });
  const stop = observer.subscribe(() => {});
  for (let i = 0; i < 250; i++) live.event('changed');
  await vi.advanceTimersByTimeAsync(350);
  expect(read).toHaveBeenCalledOnce();
  release('old');
  await vi.advanceTimersByTimeAsync(1);
  expect(observer.getCurrentResult().data).toBe('new');
  expect(read).toHaveBeenCalledTimes(2);
  live.dispose();
  stop();
  client.clear();
});

test('failed streams back off and disposal cancels a pending retry', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const abort = new AbortController();
  const running = new ApiClient(() => '').events(() => {}, abort.signal);
  await vi.advanceTimersByTimeAsync(1500);
  expect(fetch).toHaveBeenCalledTimes(3);
  abort.abort();
  await running;
  await vi.advanceTimersByTimeAsync(20000);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});
