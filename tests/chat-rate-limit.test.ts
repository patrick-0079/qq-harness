import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { createApplication } from '../apps/server/src/app.js';
import { chatSettingsSchema, type ChatDirectoryEntry } from '@qq-harness/contracts';
import {
  adapterService,
  configService,
  conversationService,
  modelService,
  outboundService,
  storageService,
  systemControlService,
  type ModelResponse,
} from '@qq-harness/domain';

const apps: Awaited<ReturnType<typeof createApplication>>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0).reverse()) await app.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const answer = (messages = ['答复']): ModelResponse => ({
  message: {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: 'send',
        type: 'function',
        function: {
          name: 'send_message',
          arguments: JSON.stringify({ messages, stop: true }),
        },
      },
    ],
  },
  usage: { input: 0, output: 0 },
});
async function boot(dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-chat-rate-'))) {
  if (!vi.isFakeTimers()) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-31T00:00:00Z'));
  }
  const app = await createApplication({
    dataDir,
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: {
      acceptAllSessions: true,
      operations: { privateEnabled: true, allowedIds: ['11111'] },
      send: { minIntervalMs: 0, dedupeMs: 0, perMinute: 10000, perHour: 100000 },
      defaults: {
        wakeDelayMs: 10,
        drainDelayMs: 10,
        maxReplyMessages: 0,
        memory: { enabled: false },
        behavior: {
          rateLimit: { enabled: true, windowMinutes: 1, maxMessages: 1, maxPendingMessages: 2 },
          reply: { other: { enabled: true, probability: 0 } },
        },
      },
    },
  });
  apps.push(app);
  const config = app.runtime.use(configService),
    storage = app.runtime.use(storageService),
    conversation = app.runtime.use(conversationService),
    outbound = app.runtime.use(outboundService),
    adapter = app.runtime.use(adapterService),
    model = vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue(answer());
  app.runtime.install({
    id: 'rate-limit-send-fixture',
    setup(ctx) {
      ctx.mode({
        id: 'rate-limit.send',
        input: z.object({ chatKey: z.string(), text: z.string() }),
        execute: (run, input) => outbound.send(run, input.chatKey, input.text),
      });
    },
  });
  await app.runtime.settled();
  await vi.advanceTimersByTimeAsync(0);
  return {
    ...app,
    dataDir,
    config,
    storage,
    conversation,
    outbound,
    adapter,
    model,
    async ingest(text: string, chatKey = 'group:1', atMe = true, metadata = {}) {
      return conversation.ingest({
        id: randomUUID(),
        chatKey,
        text,
        senderId: '11111',
        senderName: '测试',
        atMe,
        timestamp: Date.now(),
        metadata,
      });
    },
    async send(text: string, chatKey = 'group:1') {
      const run = app.runtime.submit({
        mode: 'rate-limit.send',
        partitionKey: randomUUID(),
        input: { chatKey, text },
      });
      return app.runtime.wait(run.id);
    },
  };
}
const tick = () => vi.advanceTimersByTimeAsync(30);

test('默认不限流，参数校验及会话快照、恢复默认和重启持久化', async () => {
  expect(chatSettingsSchema.parse({}).behavior.rateLimit.enabled).toBe(false);
  for (const rateLimit of [
    { windowMinutes: 0 },
    { windowMinutes: 1.5 },
    { maxMessages: 0 },
    { maxMessages: '2' },
    { maxPendingMessages: 0 },
    { maxPendingMessages: 10001 },
  ])
    expect(chatSettingsSchema.safeParse({ behavior: { rateLimit } }).success).toBe(false);
  const f = await boot();
  f.config.saveProfile('group:1', { behavior: { rateLimit: { windowMinutes: 3, maxMessages: 7 } } });
  f.config.patch({ defaults: { behavior: { rateLimit: { enabled: false } } } });
  expect(f.config.effective('group:1').behavior.rateLimit).toMatchObject({
    enabled: true,
    windowMinutes: 3,
    maxMessages: 7,
  });
  expect(f.config.effective('group:2').behavior.rateLimit.enabled).toBe(false);
  await f.stop();
  const next = await boot(f.dataDir);
  expect(next.config.effective('group:1').behavior.rateLimit.maxMessages).toBe(7);
  next.config.restoreProfile('group:1', 'chat');
  expect(next.config.effective('group:1').behavior.rateLimit.enabled).toBe(false);
});

test('额度用完后所有消息不触发，按上限堆积，窗口结束自动消费，无需下一条消息', async () => {
  const f = await boot();
  f.config.patch({ defaults: { behavior: { rateLimit: { maxMessages: 2 } } } });
  const intercept = vi.fn((v: any) => v),
    guard = vi.fn(() => true);
  f.runtime.install({
    id: 'rate-observer',
    setup(ctx) {
      ctx.on('message.intercept', intercept);
      ctx.on('trigger.evaluate', guard);
    },
  });
  await f.runtime.settled();
  f.model.mockResolvedValueOnce(answer(['甲', '乙', '超额丙']));
  await f.ingest('首次触发');
  await tick();
  expect(f.adapter.sent).toHaveLength(2);
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.storage.archives()[0]).toMatchObject({
    status: 'completed',
    sent: 2,
    reason: expect.stringContaining('限流'),
  });
  expect(f.outbound.rateLimitStatus!('group:1').limited).toBe(true);
  intercept.mockClear();
  guard.mockClear();
  await f.ingest('普通消息', 'group:1', false);
  await f.ingest('提及消息');
  await f.ingest('拍一拍', 'group:1', false, { poke: true });
  await tick();
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(intercept).not.toHaveBeenCalled();
  expect(guard).not.toHaveBeenCalled();
  const retained = f.storage.unread('group:1');
  expect(retained.map((m) => m.text)).toEqual(['提及消息', '拍一拍']);
  expect(
    retained.every((m) => m.metadata?.triggerReason === 'rate-limited' && m.metadata.triggered === false),
  ).toBe(true);
  expect(f.storage.messages('group:1').some((m) => m.text === '普通消息')).toBe(true);
  expect(f.conversation.rateLimitSnapshot!('group:1')).toMatchObject({
    enabled: true,
    used: 2,
    remaining: 0,
    limited: true,
    backlog: { pendingMessages: 2, maxPendingMessages: 2, oldestMessageAt: retained[0]!.timestamp },
  });
  await vi.advanceTimersByTimeAsync(60100);
  expect(f.model).toHaveBeenCalledTimes(2);
  expect(f.adapter.sent).toHaveLength(3);
  expect(f.storage.unread('group:1')).toHaveLength(0);
  expect(f.conversation.rateLimitSnapshot!('group:1').backlog).toMatchObject({
    pendingMessages: 0,
    oldestMessageAt: null,
  });
  expect(f.storage.archives().find((a) => a.triggerIds?.includes(retained[0]!.localId))?.triggerIds).toEqual(
    retained.map((m) => m.localId),
  );
});

test('会话互相独立，手动触发、主动与扩展唤醒同样受限，默认关闭可照常发送', async () => {
  const f = await boot();
  await f.ingest('第一群');
  await tick();
  expect(() => f.conversation.force('group:1')).toThrow('限流');
  expect(() => f.conversation.wake('group:1', { reason: 'extension' })).toThrow('限流');
  await f.ingest('第二群', 'group:2');
  await tick();
  await f.ingest('私聊', 'private:11111');
  await tick();
  expect(f.adapter.sent?.map((m) => m.chatKey)).toEqual(['group:1', 'group:2', 'private:11111']);
  f.config.saveProfile('group:3', { behavior: { rateLimit: { enabled: false } } });
  expect((await f.send('不限制一', 'group:3')).status).toBe('completed');
  expect((await f.send('不限制二', 'group:3')).status).toBe('completed');
});

test('并发扩展与跨会话发送在同一出口逐条占用，拆分也不能超出窗口额度', async () => {
  const f = await boot();
  const results = await Promise.all(['一', '二', '三'].map((t) => f.send(t)));
  expect(results.filter((r) => r.status === 'completed')).toHaveLength(1);
  expect(results.filter((r) => r.error?.includes('限流'))).toHaveLength(2);
  expect(f.adapter.sent).toHaveLength(1);
  f.config.saveProfile('group:2', { behavior: { rateLimit: { maxMessages: 2 } } });
  f.config.patch({ send: { hardSplitAt: 2 } });
  expect((await f.send('甲乙丙丁戊己', 'group:2')).status).toBe('completed');
  expect(f.adapter.sent?.filter((m) => m.chatKey === 'group:2').map((m) => m.text)).toEqual(['甲乙', '丙丁']);
  expect(f.outbound.rateLimitStatus!('group:2').used).toBe(2);
});

test('去重不计数、明确发送失败退还、结果未知保守占用额度', async () => {
  const f = await boot();
  f.config.patch({ send: { dedupeMs: 10000 }, defaults: { behavior: { rateLimit: { maxMessages: 2 } } } });
  const original = f.adapter.send.bind(f.adapter);
  vi.spyOn(f.adapter, 'send').mockImplementation((chat, text, signal) =>
    text === '失败'
      ? Promise.reject(Object.assign(Error('明确拒绝'), { definiteFailure: true }))
      : text === '未知'
        ? Promise.reject(Error('连接中断'))
        : original(chat, text, signal),
  );
  expect((await f.send('失败')).status).toBe('failed');
  expect(f.outbound.rateLimitStatus!('group:1').used).toBe(0);
  expect(f.conversation.rateLimitSnapshot!('group:1')).toMatchObject({ used: 0, remaining: 2 });
  await f.send('成功');
  await f.send('成功');
  expect(f.outbound.rateLimitStatus!('group:1').used).toBe(1);
  expect((await f.send('未知')).status).toBe('failed');
  expect(f.outbound.rateLimitStatus!('group:1').limited).toBe(true);
  expect(f.conversation.rateLimitSnapshot!('group:1')).toMatchObject({
    used: 2,
    remaining: 0,
    limited: true,
  });
  expect((await f.send('超额')).error).toContain('限流');
  expect(f.adapter.sent).toHaveLength(1);
});

test('发送等待期间配置收紧也必须在实际发送前重新核验', async () => {
  const f = await boot();
  f.config.patch({ send: { minIntervalMs: 50 }, defaults: { behavior: { rateLimit: { maxMessages: 2 } } } });
  await f.send('第一次');
  const waiting = f.send('等待中的第二次');
  await vi.advanceTimersByTimeAsync(0);
  f.config.patch({ defaults: { behavior: { rateLimit: { maxMessages: 1 } } } });
  await vi.advanceTimersByTimeAsync(100);
  expect((await waiting).error).toContain('限流');
  expect(f.adapter.sent).toHaveLength(1);
});

test('发送耗时跨过窗口，成功确认时仍占额度，不能立即再发一条', async () => {
  const f = await boot();
  const original = f.adapter.send.bind(f.adapter);
  let release!: () => void;
  vi.spyOn(f.adapter, 'send').mockImplementationOnce(async (chat, text, signal) => {
    await new Promise<void>((r) => {
      release = r;
    });
    return original(chat, text, signal);
  });
  const waiting = f.send('慢发送');
  await vi.advanceTimersByTimeAsync(0);
  vi.setSystemTime(Date.now() + 61000);
  release();
  expect((await waiting).status).toBe('completed');
  expect(f.outbound.rateLimitStatus!('group:1').limited).toBe(true);
  expect((await f.send('立即再发')).error).toContain('限流');
  expect(f.adapter.sent).toHaveLength(1);
});

test('恢复堆积时仍执行扩展触发守卫，不能绕过拒绝规则', async () => {
  const f = await boot();
  await f.ingest('先发送');
  await tick();
  await f.ingest('受保护的堆积');
  f.runtime.install({
    id: 'rate-resume-deny',
    setup(ctx) {
      ctx.on('trigger.evaluate', () => false);
    },
  });
  await f.runtime.settled();
  await vi.advanceTimersByTimeAsync(60100);
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.storage.unread('group:1')).toHaveLength(0);
});

test('重启保留窗口计数和堆积定时恢复，不重新获得额度', async () => {
  const f = await boot();
  await f.ingest('先发送');
  await tick();
  await f.ingest('等待恢复');
  await f.stop();
  const next = await boot(f.dataDir);
  expect(next.outbound.rateLimitStatus!('group:1').limited).toBe(true);
  expect(next.conversation.rateLimitSnapshot!('group:1')).toMatchObject({
    used: 1,
    remaining: 0,
    limited: true,
    backlog: { pendingMessages: 1 },
  });
  expect(next.model).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60100);
  expect(next.model).toHaveBeenCalledTimes(1);
  expect(next.adapter.sent).toHaveLength(1);
  expect(next.storage.unread('group:1')).toHaveLength(0);
});

test.each(['disable', 'increase'])('配置 %s 后立即重新判断并恢复消费，旧定时器不会重复触发', async (mode) => {
  const f = await boot();
  await f.ingest('先发送');
  await tick();
  await f.ingest('被保留');
  f.config.patch({
    defaults: { behavior: { rateLimit: mode === 'disable' ? { enabled: false } : { maxMessages: 2 } } },
  });
  await tick();
  expect(f.model).toHaveBeenCalledTimes(2);
  expect(f.storage.unread('group:1')).toHaveLength(0);
  expect(f.conversation.rateLimitSnapshot!('group:1')).toMatchObject({
    enabled: mode !== 'disable',
    backlog: { pendingMessages: 0 },
  });
  await vi.advanceTimersByTimeAsync(60100);
  expect(f.model).toHaveBeenCalledTimes(2);
});

test.each(['system', 'chat'])('限流期间 %s 下线后跳过积压，上线只处理新消息', async (mode) => {
  const f = await boot(),
    control = f.runtime.use(systemControlService);
  await f.ingest('先发送');
  await tick();
  await f.ingest('旧积压');
  if (mode === 'system') control.change({ state: 'offline', requestId: randomUUID() }, 'test', 'test');
  else f.config.saveProfile('group:1', { online: false });
  await vi.advanceTimersByTimeAsync(60100);
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.conversation.rateLimitSnapshot!('group:1').backlog.pendingMessages).toBe(0);
  if (mode === 'system') control.change({ state: 'online', requestId: randomUUID() }, 'test', 'test');
  else f.config.saveProfile('group:1', { online: true });
  await tick();
  expect(f.model).toHaveBeenCalledTimes(1);
  await f.ingest('新消息');
  await tick();
  expect(f.model).toHaveBeenCalledTimes(2);
});

test('排队任务取得执行槽时再次核验额度，不消费未读，窗口到期后处理', async () => {
  const f = await boot();
  f.config.patch({ execution: { concurrency: 1 } });
  let release!: () => void;
  f.runtime.install({
    id: 'rate-blocker',
    setup(ctx) {
      ctx.mode({
        id: 'rate.block',
        input: z.object({}),
        execute: () =>
          new Promise<void>((r) => {
            release = r;
          }),
      });
    },
  });
  await f.runtime.settled();
  const block = f.runtime.submit({ mode: 'rate.block', partitionKey: 'block', input: {} });
  await f.ingest('已入队');
  await tick();
  expect(f.conversation.queue().some((q) => q.status === 'queued')).toBe(true);
  f.storage.setState('outbound-chat-rate-limit', 'group:1', [{ id: 'restored-send', at: Date.now() }]);
  release();
  await f.runtime.wait(block.id);
  await tick();
  expect(f.model).not.toHaveBeenCalled();
  expect(f.storage.unread('group:1')).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(60100);
  expect(f.model).toHaveBeenCalledTimes(1);
});

test('模型执行中额度被另一运行用完，不继续调用模型，未产生发送的触发消息归还堆积', async () => {
  const f = await boot();
  let resolve!: (v: ModelResponse) => void;
  f.model.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  await f.ingest('原触发');
  await tick();
  expect(f.model).toHaveBeenCalledTimes(1);
  expect((await f.send('外部推送')).status).toBe('completed');
  resolve(answer(['不应发出']));
  await tick();
  expect(f.adapter.sent?.map((m) => m.text)).toEqual(['外部推送']);
  expect(f.storage.unread('group:1').map((m) => m.text)).toEqual(['原触发']);
  await vi.advanceTimersByTimeAsync(60100);
  expect(f.model).toHaveBeenCalledTimes(2);
  expect(f.adapter.sent).toHaveLength(2);
});

test('限流期间授权私聊运维正常工作，其回执不占聊天窗口额度', async () => {
  const f = await boot();
  await f.ingest('普通私聊', 'private:11111');
  await tick();
  expect(f.outbound.rateLimitStatus!('private:11111').used).toBe(1);
  await f.ingest('/ctrl 状态', 'private:11111');
  expect(f.adapter.sent?.at(-1)?.text).toContain('系统：在线');
  expect(f.model).toHaveBeenCalledTimes(1);
  expect(f.outbound.rateLimitStatus!('private:11111').used).toBe(1);
});

test('快照只读，普通未读不计入限流积压，关闭时无限额度显式为 null', async () => {
  const f = await boot();
  await f.ingest('概率未命中的普通未读', 'group:1', false);
  expect(f.storage.unread('group:1')).toHaveLength(1);
  const write = vi.spyOn(f.storage, 'setState');
  const mark = vi.spyOn(f.storage, 'markRead');
  const submit = vi.spyOn(f.runtime, 'submit');
  const before = f.storage.state('outbound-chat-rate-limit', 'group:1');
  for (let i = 0; i < 3; i++)
    expect(f.conversation.rateLimitSnapshot!('group:1')).toMatchObject({
      sampledAt: Date.now(),
      enabled: true,
      windowMinutes: 1,
      maxMessages: 1,
      used: 0,
      remaining: 1,
      limited: false,
      retryAt: null,
      backlog: { pendingMessages: 0, oldestMessageAt: null },
    });
  expect(write).not.toHaveBeenCalled();
  expect(mark).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(f.storage.state('outbound-chat-rate-limit', 'group:1')).toEqual(before);
  f.config.saveProfile('group:2', { behavior: { rateLimit: { enabled: false } } });
  const disabled = f.conversation.rateLimitSnapshot!('group:2');
  expect(disabled).toMatchObject({ enabled: false, used: 0, remaining: null, limited: false, retryAt: null });
  expect(JSON.parse(JSON.stringify(disabled))).toEqual(disabled);
});

test('快照按滚动窗口计算，调低上限后等待足够条数过期，无新消息也释放额度', async () => {
  const f = await boot();
  f.config.patch({ defaults: { behavior: { rateLimit: { maxMessages: 3 } } } });
  const first = Date.now();
  await f.send('第一条');
  await vi.advanceTimersByTimeAsync(10000);
  await f.send('第二条');
  await vi.advanceTimersByTimeAsync(10000);
  await f.send('第三条');
  f.config.patch({ defaults: { behavior: { rateLimit: { maxMessages: 1 } } } });
  expect(f.conversation.rateLimitSnapshot!('group:1')).toMatchObject({
    used: 3,
    maxMessages: 1,
    remaining: 0,
    limited: true,
    retryAt: first + 80000,
  });
  await vi.advanceTimersByTimeAsync(40000);
  expect(f.conversation.rateLimitSnapshot!('group:1')).toMatchObject({
    used: 2,
    limited: true,
    retryAt: first + 80000,
  });
  await vi.advanceTimersByTimeAsync(20000);
  const durable = f.storage.state('outbound-chat-rate-limit', 'group:1');
  expect(f.conversation.rateLimitSnapshot!('group:1')).toMatchObject({
    used: 0,
    remaining: 1,
    limited: false,
    retryAt: null,
  });
  expect(f.storage.state('outbound-chat-rate-limit', 'group:1')).toEqual(durable);
});

test('目录逐会话附带快照，损坏计数和卸载会话服务不影响目录可用性', async () => {
  const f = await boot();
  f.config.patch({ admissions: ['group:1', 'group:2', 'group:3'] });
  f.config.saveProfile('group:3', { behavior: { rateLimit: { enabled: false } } });
  f.storage.setState('outbound-chat-rate-limit', 'group:1', [{ corrupt: true }]);
  const directory = async () => {
    const response = await f.app.request('http://127.0.0.1/api/chats');
    expect(response.status).toBe(200);
    return (await response.json()) as ChatDirectoryEntry[];
  };
  const rows = await directory();
  expect(rows.find((r) => r.chatKey === 'group:1')?.rateLimit).toBeNull();
  expect(rows.find((r) => r.chatKey === 'group:2')?.rateLimit).toMatchObject({
    enabled: true,
    used: 0,
    remaining: 1,
  });
  expect(rows.find((r) => r.chatKey === 'group:3')?.rateLimit).toMatchObject({
    enabled: false,
    remaining: null,
  });
  await f.runtime.setEnabled('conversation', false);
  expect((await directory()).every((r) => r.rateLimit === null)).toBe(true);
});
