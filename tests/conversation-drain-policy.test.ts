import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createApplication } from '../apps/server/src/app.js';
import {
  adapterService,
  conversationService,
  modelService,
  storageService,
  type ModelResponse,
} from '@qq-harness/domain';

const apps: Awaited<ReturnType<typeof createApplication>>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0).reverse()) await app.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const spoken = (): ModelResponse => ({
  message: {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: 'send',
        type: 'function',
        function: { name: 'send_message', arguments: JSON.stringify({ messages: ['合成回复'], stop: true }) },
      },
    ],
  },
  usage: { input: 0, output: 0 },
});
async function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-31T06:00:00Z'));
  const app = await createApplication({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'harness-drain-policy-')),
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: {
      acceptAllSessions: true,
      send: { minIntervalMs: 0, dedupeMs: 0 },
      defaults: {
        wakeDelayMs: 10,
        drainDelayMs: 10,
        memory: { enabled: false },
        behavior: {
          chatActive: { enabled: true },
          reply: {
            mention: { enabled: true, probability: 100 },
            other: { enabled: true, probability: 0 },
            keyword: { enabled: true, probability: 100 },
          },
          keywordRules: [{ id: 'wake', pattern: '合成关键词' }],
        },
      },
    },
  });
  apps.push(app);
  const conversation = app.runtime.use(conversationService),
    storage = app.runtime.use(storageService);
  let seq = 0,
    release!: (response: ModelResponse) => void;
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValue(spoken());
  const ingest = (text: string, atMe = false) =>
    conversation.ingest({
      id: String(++seq),
      chatKey: 'group:1',
      senderId: '2',
      senderName: '测试',
      text,
      atMe,
      timestamp: Date.now(),
    });
  await ingest('首次提及', true);
  await vi.advanceTimersByTimeAsync(30);
  expect(model).toHaveBeenCalledTimes(1);
  return {
    ...app,
    storage,
    model,
    ingest,
    release: () => release(spoken()),
    sent: app.runtime.use(adapterService).sent!,
  };
}

test('运行中新消息概率未命中不能在本轮结束后自行续批，未读保留给后续真正命中', async () => {
  const f = await fixture();
  await f.ingest('未命中新消息');
  expect(f.storage.unread('group:1')[0]?.metadata?.triggered).toBe(false);
  f.release();
  await vi.advanceTimersByTimeAsync(100);
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.sent).toHaveLength(1);
  expect(f.storage.unread('group:1').map((m) => m.text)).toEqual(['未命中新消息']);
  await f.ingest('后续真正提及', true);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.model).toHaveBeenCalledTimes(2);
  expect(f.storage.unread('group:1')).toHaveLength(0);
});

test.each(['mention', 'keyword', 'active'])(
  '运行中 %s 已命中的新消息仍可续批，未命中消息仅随批作上下文',
  async (channel) => {
    const f = await fixture();
    const guard = vi.fn(() => true);
    f.runtime.install({
      id: 'drain-guard',
      setup(ctx) {
        ctx.on('trigger.evaluate', guard);
      },
    });
    await f.runtime.settled();
    await f.ingest('仅作上下文');
    if (channel === 'active') f.storage.setState('conversation-active', 'group:1', Date.now() + 60000);
    await f.ingest(channel === 'keyword' ? '合成关键词' : '有效新触发', channel === 'mention');
    f.release();
    await vi.advanceTimersByTimeAsync(100);
    expect(f.model).toHaveBeenCalledTimes(2);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(f.sent).toHaveLength(2);
    expect(f.storage.unread('group:1')).toHaveLength(0);
  },
);

test('续批补做扩展触发守卫，拒绝不会消费普通概率未命中的上下文或启动模型', async () => {
  const f = await fixture(),
    guard = vi.fn(() => false);
  f.runtime.install({
    id: 'drain-deny',
    setup(ctx) {
      ctx.on('trigger.evaluate', guard);
    },
  });
  await f.runtime.settled();
  await f.ingest('概率未命中');
  await f.ingest('等待守卫的命中', true);
  f.release();
  await vi.advanceTimersByTimeAsync(100);
  expect(guard).toHaveBeenCalledTimes(1);
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.storage.unread('group:1').map((m) => m.text)).toEqual(['概率未命中']);
});
