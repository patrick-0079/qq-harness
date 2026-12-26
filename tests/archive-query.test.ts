import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vitest';
import type { Archive, OverviewDto } from '@qq-harness/contracts';
import { findStoredArchive, storageService } from '@qq-harness/domain';
import { createApplication } from '../apps/server/src/app.js';
import { todayAccounting } from '../packages/extension-compat/src/archive-bridge.js';

const apps: Awaited<ReturnType<typeof createApplication>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});
async function boot(storage: 'sqlite' | 'files' = 'sqlite') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-query-'));
  const app = await createApplication({
    dataDir,
    storage,
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: { paused: true, acceptAllSessions: true, defaults: { memory: { enabled: false } } },
  });
  apps.push(app);
  return { ...app, dataDir, store: app.runtime.use(storageService) };
}
const archive = (id: string, extra: Partial<Archive> = {}): Archive => ({
  id,
  chatKey: 'group:1',
  startedAt: Date.now() - 1000,
  endedAt: Date.now(),
  status: 'completed',
  sent: 1,
  trace: [],
  usage: {
    input: 2,
    output: 3,
    models: [{ providerId: 'fixture', model: 'fixture', input: 2, output: 3, currency: 'CNY', cost: 0.01 }],
  },
  ...extra,
});

test.each(['sqlite', 'files'] as const)(
  '%s reports rule stops separately from unexpected failures',
  async (kind) => {
    const { app, store } = await boot(kind);
    store.archive(
      archive('old-limit', {
        status: 'failed',
        reason: '已达到本轮回复消息上限，本轮已终止，禁止自动重试',
      }),
    );
    store.archive(
      archive('new-evidence', {
        mode: 'memory.agent',
        status: 'failed',
        reason: 'PRIVATE_FIXTURE',
        stopReason: 'memory_evidence',
      }),
    );
    store.archive(
      archive('model-error', { mode: 'memory.agent', status: 'failed', reason: 'invalid_tool_arguments' }),
    );

    const status = await (await app.request('/api/operations/status')).json();
    expect(status.recentFailures.map((entry: { id: string }) => entry.id)).toEqual(['model-error']);
    expect(status.recentStops).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'old-limit', stopReason: 'reply_limit' }),
        expect.objectContaining({ id: 'new-evidence', stopReason: 'memory_evidence' }),
      ]),
    );
    expect(JSON.stringify(status)).not.toContain('PRIVATE_FIXTURE');
  },
);

test.each(['sqlite', 'files'] as const)(
  '%s single archive and missing ID never load all archives',
  async (kind) => {
    const { store } = await boot(kind);
    const a = archive('one');
    store.archive(a);
    vi.spyOn(store, 'archives').mockImplementation(() => {
      throw Error('full archive scan forbidden');
    });
    expect(findStoredArchive(store, 'one')).toEqual(a);
    expect(findStoredArchive(store, 'missing')).toBeUndefined();
    expect(findStoredArchive(store, '../outside')).toBeUndefined();
  },
);

test('SQLite accounting projection preserves caches, unknown prices, currencies and corrected usage without loading legacy bodies', async () => {
  const { store, dataDir } = await boot(),
    now = Date.now(),
    a = archive('one', {
      legacy: { messages: 'PRIVATE_LARGE_BODY'.repeat(20000) },
      usage: {
        input: 10,
        output: 5,
        extra: { cached_tokens: 3 },
        models: [{ providerId: 'fixture', model: 'fixture', input: 10, output: 5, currency: 'CNY', cost: 1 }],
      },
    });
  store.archive(a);
  store.archive(archive('old', { startedAt: now - 40 * 86400000 }));
  store.archive(archive('unknown', { usage: { input: 1, output: 2 } }));
  const full = store
    .archives()
    .filter((r) => r.startedAt >= now - 86400000)
    .map(({ startedAt, usage }) => ({ startedAt, usage }));
  const rows = store.archiveUsageRows!(now - 86400000);
  expect(rows.sort((a, b) => a.usage.input - b.usage.input)).toEqual(
    full.sort((a, b) => a.usage.input - b.usage.input),
  );
  expect(JSON.stringify(rows)).not.toContain('PRIVATE_LARGE_BODY');
  expect(todayAccounting(rows, now)).toEqual(todayAccounting(full, now));
  const corrected = archive('one', {
    startedAt: now - 10 * 86400000,
    status: 'failed',
    usage: { input: 20, output: 10 },
  });
  store.archive(corrected);
  expect(store.archiveUsageRows!(now - 86400000).map((r) => r.usage.input)).toEqual([1]);
  expect(store.archiveUsageRows!(now - 20 * 86400000).some((r) => r.usage.input === 20)).toBe(true);
  expect(store.recentArchiveFailures!(10).map((r) => r.id)).toContain('one');
  store.archive({ ...corrected, status: 'completed' });
  expect(store.recentArchiveFailures!(10)).toEqual([]);
  const db = new DatabaseSync(path.join(dataDir, 'harness.sqlite'), { readOnly: true });
  try {
    expect(
      db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT json_extract(payload,'$.startedAt'),json_extract(payload,'$.usage') FROM runs INDEXED BY runs_usage WHERE json_extract(payload,'$.startedAt')>=?",
        )
        .all(0)
        .map((r) => String(r.detail))
        .join(' '),
    ).toContain('runs_usage');
  } finally {
    db.close();
  }
});

test('operations status/usage and paged chat statistics avoid global archive reads and retain scope and totals', async () => {
  const { app, store } = await boot(),
    now = Date.now();
  for (let i = 0; i < 125; i++)
    store.archive(
      archive('run-' + i, {
        chatKey: i < 120 ? 'group:1' : 'group:2',
        startedAt: now - 1000,
        endedAt: now - 990,
        trace: [{ type: 'tool', text: 'fixture_tool: done', timestamp: now }],
        legacy: { body: 'PRIVATE_LEGACY'.repeat(1000) },
      }),
    );
  store.archive(archive('failed', { chatKey: 'group:2', status: 'failed', sent: 1 }));
  vi.spyOn(store, 'archives').mockImplementation(() => {
    throw Error('global archive read forbidden');
  });
  const status = await (await app.request('/api/operations/status')).json();
  expect(status.recentFailures[0]?.id).toBe('failed');
  const usage = await (await app.request('/api/operations/usage')).json();
  expect(usage.periods.today).toMatchObject({ runs: 126, input: 252, output: 378, currency: 'CNY' });
  expect(usage.periods.today.cost).toBeCloseTo(1.26);
  let yielded = false,
    calls = 0;
  const original = store.archiveStatRows!;
  const paging = vi.spyOn(store, 'archiveStatRows').mockImplementation((keys, page, pageSize) => {
    expect(pageSize).toBe(50);
    if (++calls === 1) expect(yielded).toBe(false);
    else expect(yielded).toBe(true);
    return original(keys, page, pageSize);
  });
  setImmediate(() => {
    yielded = true;
  });
  const response = await app.request('/api/chats/group%3A1/stats'),
    stats = await response.json();
  expect(response.status).toBe(200);
  expect(paging).toHaveBeenCalledTimes(3);
  expect(stats).toMatchObject({
    runs: 120,
    usage: { input: 240, output: 360 },
    currency: 'CNY',
    durationMs: 1200,
    tools: { fixture_tool: 120 },
    periods: { today: 120, week: 120, month: 120 },
  });
  expect(stats.cost).toBeCloseTo(1.2);
  expect(stats.models).toHaveLength(120);
  const denied = await app.request('/api/archives/failed/retry', { method: 'POST' });
  expect(denied.status).toBe(409);
  expect(JSON.stringify(await denied.json())).toContain('只允许重试尚未发言');
});

test('indexed message statistics preserve unknown historical trigger rates, scope, self messages and metadata corrections', async () => {
  const { store, dataDir } = await boot(),
    now = Date.now();
  const base = {
    chatKey: 'group:1',
    senderId: '2',
    senderName: 'fixture',
    text: 'fixture',
    atMe: false,
    timestamp: now,
  };
  store.append({ ...base, id: 'yes', metadata: { triggered: true } });
  store.append({ ...base, id: 'no', metadata: { triggered: false } });
  store.append({ ...base, id: 'self', metadata: { triggered: true } }, true);
  store.append({ ...base, id: 'foreign', chatKey: 'group:2' });
  expect(store.messageMetrics!(['group:1'])).toMatchObject({ received: 2, sent: 1, triggered: 1 });
  const unknown = store.append({ ...base, id: 'unknown', metadata: { image: 'A'.repeat(1024 * 1024) } });
  expect(store.messageMetrics!(['group:1'])).toMatchObject({ received: 3, sent: 1, triggered: null });
  store.updateMessage!('group:1', unknown.localId, { metadata: { triggered: false } });
  expect(store.messageMetrics!(['group:1'])).toMatchObject({ received: 3, sent: 1, triggered: 1 });
  expect(store.messageMetrics!([])).toMatchObject({ received: 0, sent: 0, triggered: 0, daily: [] });
  const db = new DatabaseSync(path.join(dataDir, 'harness.sqlite'), { readOnly: true });
  try {
    expect(
      db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT SUM(self=0),SUM(json_extract(payload,'$.metadata.triggered')) FROM messages INDEXED BY messages_metrics WHERE chat_key=?",
        )
        .all('group:1')
        .map((r) => String(r.detail))
        .join(' '),
    ).toMatch(/COVERING INDEX messages_metrics/);
  } finally {
    db.close();
  }
});

test.each(['sqlite', 'files'] as const)(
  '%s dashboard counts all runs but only reads eight summaries',
  async (storage) => {
    const { store, app } = await boot(storage);
    for (let i = 0; i < 30; i++) {
      store.archive(
        archive('overview-' + i, {
          startedAt: 10000 + i,
          endedAt: 11000 + i,
          sent: i,
          trace: [{ text: 'private trace'.repeat(1000), type: 'test', timestamp: 10000 + i }],
        }),
      );
    }
    const url = 'http://127.0.0.1/api/';
    const alias = await app.request(url + 'chats/group%3A1', {
      method: 'PATCH',
      body: JSON.stringify({ alias: '列表别名' }),
    });
    expect(alias.status).toBe(200);
    const all = vi.spyOn(store, 'archives');
    const directory = vi.spyOn(store, 'chats');
    const result = await app.request(url + 'overview');
    expect(result.status).toBe(200);
    const summary = (await result.json()) as OverviewDto;
    expect(summary.archived).toBe(30);
    expect(summary.recent).toHaveLength(8);
    expect(summary.recent[0]).toEqual({
      id: 'overview-29',
      chatKey: 'group:1',
      displayName: '列表别名',
      sent: 29,
      startedAt: 10029,
      status: 'completed',
    });
    expect(summary.recent.at(-1)?.id).toBe('overview-22');
    expect(JSON.stringify(summary)).not.toContain('private trace');
    expect(all).not.toHaveBeenCalled();
    expect(directory).not.toHaveBeenCalled();
    store.archive(archive('overview-29', { startedAt: 10029, sent: 0 }));
    expect(store.archiveOverview?.(1)).toMatchObject({ total: 30, recent: [{ id: 'overview-29', sent: 0 }] });
  },
);

test('compact SSE coalesces bursts without logs, result bodies or dropped subscriptions', async () => {
  const { app, runtime } = await boot();
  const response = await app.request('http://127.0.0.1/api/events', {
    headers: { 'X-Harness-Events': 'refresh' },
  });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const until = async (type: string) => {
    let frames = '';
    while (!frames.includes('event: ' + type + '\n')) {
      const { done, value } = await reader.read();
      if (done) throw Error('event stream closed');
      frames += value;
    }
    return frames;
  };
  try {
    await until('hello');
    const payload = { chatKey: 'group:1', result: 'unneeded'.repeat(10000) };
    for (let i = 0; i < 250; i++) {
      runtime.publish('run.trace', payload);
      runtime.publish('test.changed', payload);
    }
    const first = await until('test.changed');
    expect(first).toContain('data: {"chatKey":"group:1"}');
    expect(first).not.toMatch(/run\.trace|unneeded/);
    runtime.publish('test.changed', payload);
    runtime.publish('test.changed', { chatKey: 'group:2' });
    const second = await until('test.changed');
    expect(second).toContain('data: {}');
    runtime.publish('another.changed', {});
    expect(await until('another.changed')).not.toContain('event: test.changed');
  } finally {
    await reader.cancel();
  }
});

test('ordinary event streams still forward full event payloads', async () => {
  const { app, runtime } = await boot();
  const response = await app.request('http://127.0.0.1/api/events');
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  try {
    expect((await reader.read()).value).toContain('event: hello');
    runtime.publish('test.changed', { result: 'legacy payload' });
    let frames = '';
    while (!frames.includes('event: test.changed')) {
      const chunk = await reader.read();
      if (chunk.done) throw Error('event stream closed');
      frames += chunk.value;
    }
    expect(frames).toContain('"payload":{"result":"legacy payload"}');
  } finally {
    await reader.cancel();
  }
});

test.each(['sqlite', 'files'] as const)(
  '%s archive list searches trace but sends it only on demand',
  async (storage) => {
    const { store, app } = await boot(storage);
    const first = archive('with-trace', {
      trace: [{ type: 'test', text: 'hidden-in-list', timestamp: 100 }],
      reason: 'summary reason',
    });
    store.archive(first);
    store.archive(archive('different'));
    const url = 'http://127.0.0.1/api/archives';
    const q = '?page=1&pageSize=1&query=hidden-in-list&chat=group%3A1';
    const all = vi.spyOn(store, 'archives');
    const summary = await (await app.request(url + q + '&view=summary')).json();
    expect(all).not.toHaveBeenCalled();
    expect(summary.items[0]).not.toHaveProperty('mode');
    expect(summary).toMatchObject({
      items: [{ id: first.id, reason: first.reason, usage: { input: 2, output: 3 }, sent: 1 }],
      total: 1,
      pageSize: 1,
    });
    expect(JSON.stringify(summary)).not.toContain('hidden-in-list');
    expect(await (await app.request(url + q)).json()).toMatchObject({ items: [{ trace: first.trace }] });
    expect(await (await app.request(url + '/with-trace/trace')).json()).toEqual(first.trace);
    expect((await app.request(url + '/not-found/trace')).status).toBe(404);
  },
);
