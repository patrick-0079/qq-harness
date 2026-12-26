import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createApplication } from '../apps/server/src/app.js';
import {
  memoryAgentService,
  configService,
  memoryRepository,
  memoryService,
  modelService,
  storageService,
  traceService,
  type ModelResponse,
} from '@qq-harness/domain';
import type { MemoryRecord, MemoryRequest } from '@qq-harness/contracts';
import {
  compactTaskHistory,
  candidateDue,
  reviewKey,
} from '../plugins/agent-memory/src/maintenance-policy.js';
import { waitMemoryRequest } from './fixtures/memory-task.js';

const apps: Awaited<ReturnType<typeof createApplication>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});
async function boot(storage: 'sqlite' | 'files' = 'sqlite') {
  const app = await createApplication({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'memory-quality-')),
    storage,
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: { acceptAllSessions: true, paused: true },
  });
  apps.push(app);
  return app;
}
const output = (...calls: [string, unknown][]): ModelResponse => ({
  message: {
    role: 'assistant',
    content: null,
    tool_calls: [...calls, ['memory_finish', { summary: '本批处理完成' }] as [string, unknown]].map(
      ([name, args], i) => ({
        id: String(i),
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      }),
    ),
  },
  usage: { input: 1, output: 1 },
});
const message = (text: string, extra = {}) => ({
  id: 'm' + Math.random(),
  chatKey: 'group:1',
  senderId: '2',
  senderName: 'fixture',
  atMe: false,
  timestamp: Date.now(),
  text,
  ...extra,
});

test.each(['sqlite', 'files'] as const)(
  '%s 自动来源拒绝立即停止，回滚同批有效暂存和后续工具，保留失败与游标',
  async (storageKind) => {
    const app = await boot(storageKind),
      store = app.runtime.use(storageService),
      repo = app.runtime.use(memoryRepository),
      agent = app.runtime.use(memoryAgentService);
    const source = store.append(message('我平时喜欢喝绿茶'));
    const model = vi.spyOn(app.runtime.use(modelService), 'complete');
    const valid = {
      tier: 'short',
      scope: 'chat',
      key: 'pending-valid',
      content: '我平时喜欢喝绿茶',
      sourceIds: [source.localId],
      importance: 0.8,
    };
    for (const invalid of [
      { ...valid, key: 'unknown-source', sourceIds: [999999] },
      { ...valid, key: 'wrong-person', scope: 'chat_person', personId: '999999' },
      { ...valid, key: 'unsourced', sourceIds: [] },
      { ...valid, key: 'cross-person', scope: 'person', personId: '999999' },
      { ...valid, key: 'media', content: '[图片] 不能写入媒体' },
    ]) {
      model.mockClear().mockResolvedValue(output(['memory_write', valid], ['memory_write', invalid]));
      const task = agent.request({
        chatKey: 'group:1',
        origin: 'schedule',
        tier: 'short',
        instruction: '整理',
      });
      const failed = await waitMemoryRequest(app, task.id);
      expect(failed.status).toBe('failed');
      expect(failed.error).toMatch(/来源|成员|人物|纯文本/);
      expect(model).toHaveBeenCalledOnce();
      expect(repo.cursor('group:1')).toBe(0);
      expect(repo.records().some((r) => r.key === valid.key || r.key === invalid.key)).toBe(false);
      const events = app.runtime.use(traceService).get(failed.runId!)!.events;
      expect(events.some((e) => e.kind === 'tool.call' && e.title === 'memory_finish')).toBe(false);
      expect(
        events.find((e) => e.kind === 'context' && e.title === '来源校验失败，本批停止模型重试')?.data,
      ).toMatchObject({ discardedWrites: 1 });
      expect(store.archives('group:1').find((r) => r.id === failed.runId)?.usage).toMatchObject({
        input: 1,
        output: 1,
      });
    }
    // A later valid attempt can still process the unadvanced source range.
    model.mockClear().mockResolvedValue(output(['memory_write', valid]));
    const retry = agent.request({
      chatKey: 'group:1',
      origin: 'schedule',
      tier: 'short',
      instruction: '重新整理',
    });
    expect((await waitMemoryRequest(app, retry.id)).status).toBe('completed');
    expect(repo.cursor('group:1')).toBe(source.localId);
    expect(repo.records().some((r) => r.key === valid.key)).toBe(true);
  },
);

test('人工维护仍可修正来源错误，自动快速终止不会扩大人工写入权限', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    repo = app.runtime.use(memoryRepository),
    agent = app.runtime.use(memoryAgentService);
  const source = store.append(message('我平时喜欢喝绿茶'));
  const write = {
    tier: 'short',
    scope: 'chat',
    key: 'manual-correction',
    content: '我平时喜欢喝绿茶',
    importance: 0.8,
  };
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockResolvedValueOnce(output(['memory_write', { ...write, sourceIds: [999999] }]))
    .mockResolvedValue(output(['memory_write', { ...write, sourceIds: [source.localId] }]));
  const task = agent.request({
    chatKey: 'group:1',
    origin: 'user',
    tier: 'short',
    sourceIds: [source.localId],
    instruction: '人工维护',
  });
  const done = await waitMemoryRequest(app, task.id);
  expect(done.status, done.error).toBe('completed');
  expect(model).toHaveBeenCalledTimes(2);
  expect(repo.records().find((r) => r.key === write.key)?.sources[0]?.localId).toBe(source.localId);
});
function seed(app: Awaited<ReturnType<typeof boot>>, extra: Partial<MemoryRecord> = {}) {
  return app.runtime.use(memoryService).remember({
    scope: 'chat',
    tier: 'short',
    chatKey: 'group:1',
    personId: null,
    key: 'drink',
    text: '我平时喜欢喝绿茶',
    visibility: 'chat_only',
    sensitive: false,
    confidence: 0.65,
    importance: 0.7,
    pinned: false,
    sources: [],
    origin: 'automatic',
    expiresAt: Date.now() + 86400000,
    ...extra,
  });
}

test('纯图片和机器人消息只推进扫描游标，零模型调用且原始媒体不入维护上下文', async () => {
  const app = await boot(),
    storage = app.runtime.use(storageService),
    repo = app.runtime.use(memoryRepository),
    agent = app.runtime.use(memoryAgentService);
  const last = storage.append(
    message('[图片]', {
      metadata: { segments: [{ type: 'image', data: { file: 'base64://PRIVATE_IMAGE' } }] },
    }),
  );
  storage.append(message('机器人自述'), true);
  const model = vi.spyOn(app.runtime.use(modelService), 'complete');
  const task = agent.request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('completed');
  expect(repo.cursor('group:1')).toBe(last.localId);
  expect(model).not.toHaveBeenCalled();
  expect(agent.list('group:1').filter((r) => r.document?.role !== 'persona')).toEqual([]);
});

test('自动短期批次只有明确寒暄时不调用模型；混合事实仍交给模型，初始相关记忆有界', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    agent = app.runtime.use(memoryAgentService),
    repo = app.runtime.use(memoryRepository);
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockResolvedValue(output(['memory_finish', { outcome: 'no_change', summary: '已审核' }]));
  for (const text of ['哈哈哈', '嗯嗯', '谢谢！', 'OK', '早安']) store.append(message(text));
  const noise = agent.request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' });
  expect((await waitMemoryRequest(app, noise.id)).status).toBe('completed');
  expect(model).not.toHaveBeenCalled();
  expect(repo.cursor('group:1')).toBe(5);
  for (let i = 0; i < 20; i++) seed(app, { key: 'topic-' + i });
  const source = store.append(message('我喜欢喝绿茶，哈哈哈'));
  const mixed = agent.request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' });
  expect((await waitMemoryRequest(app, mixed.id)).status).toBe('completed');
  expect(model).toHaveBeenCalledOnce();
  const payload = JSON.parse(model.mock.calls[0]![0][1]!.content as string);
  expect(payload.memories.length).toBeLessThanOrEqual(6);
  expect(payload.evidence[0].localId).toBe(source.localId);
});

test('38个工具调用的批次完全不执行，下一轮可澄清且不推进事实游标', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    repo = app.runtime.use(memoryRepository),
    agent = app.runtime.use(memoryAgentService);
  store.append(message('我喜欢喝绿茶'));
  const many = output(...Array.from({ length: 38 }, () => ['memory_inspect', {}] as [string, unknown]));
  many.message.tool_calls!.pop();
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockResolvedValueOnce(many)
    .mockImplementation(async (messages, tools) => {
      expect(messages.some((m) => (m.tool_calls?.length ?? 0) > 8)).toBe(false);
      expect(tools.map((t) => t.function.name)).toEqual(['memory_finish']);
      return output([
        'memory_finish',
        { summary: '本批暂缓', clarification: '工具计划超出预算，请缩小维护范围' },
      ]);
    });
  const task = agent.request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('needs_clarification');
  expect(model).toHaveBeenCalledTimes(2);
  expect(repo.cursor('group:1')).toBe(0);
});

test('业务调用预算用尽后仍保留独立提交机会，不执行超额业务调用', async () => {
  const app = await boot(),
    agent = app.runtime.use(memoryAgentService);
  let round = 0;
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockImplementation(async (_messages, tools, _signal, options) => {
      if (++round <= 3) {
        const batch = output(
          ...Array.from(
            { length: 8 },
            (_, i) => ['scratchpad_write', { text: `人工测试待办${round}-${i}` }] as [string, unknown],
          ),
        );
        batch.message.tool_calls!.pop();
        return batch;
      }
      expect(tools.map((t) => t.function.name)).toEqual(['memory_finish']);
      expect(options?.toolChoice).toEqual({ type: 'function', function: { name: 'memory_finish' } });
      return output(['memory_finish', { summary: '已提交有效人工待办' }]);
    });
  const task = agent.request({ chatKey: 'group:1', origin: 'user', instruction: '记录人工待办' });
  const result = await waitMemoryRequest(app, task.id);
  expect(result.status).toBe('completed');
  expect(result.changes).toHaveLength(24);
  expect(model).toHaveBeenCalledTimes(4);
});

test('模型连续不用工具时提前失败，避免吃满六轮且不推进游标', async () => {
  const app = await boot(),
    repo = app.runtime.use(memoryRepository);
  app.runtime.use(storageService).append(message('我平时喜欢喝绿茶'));
  const model = vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue({
    message: { role: 'assistant', content: '稍后再处理' },
    usage: { input: 1, output: 1 },
  });
  const task = app.runtime
    .use(memoryAgentService)
    .request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('failed');
  expect(model).toHaveBeenCalledTimes(2);
  expect(repo.cursor('group:1')).toBe(0);
});

test('收尾阶段仅提供短摘要协议，并收紧输出预算，来源规则仍由执行阶段校验', async () => {
  const app = await boot(),
    source = app.runtime.use(storageService).append(message('我平时喜欢喝绿茶')),
    old = seed(app);
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockImplementation(async (_messages, tools, _signal, options) => {
      if (tools.some((t) => t.function.name === 'memory_inspect')) {
        const response = output(['memory_inspect', { id: old.id }]);
        response.message.tool_calls!.pop();
        return response;
      }
      expect(options?.maxTokens).toBe(1536);
      expect(tools.map((t) => t.function.name)).toEqual(['memory_finish']);
      expect(
        options?.validateResponse?.({
          ...output(['memory_finish', { summary: 'done' }]),
          finishReason: 'length',
        }),
      ).toBe('truncated_output');
      expect(options?.validateResponse?.(output(['memory_finish', { summary: 'x'.repeat(241) }]))).toBe(
        'invalid_tool_arguments',
      );
      return output(['memory_finish', { summary: '没有新事实', outcome: 'no_change' }]);
    });
  const task = app.runtime
    .use(memoryAgentService)
    .request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('completed');
  expect(model.mock.calls.length).toBeLessThanOrEqual(4);
  expect(app.runtime.use(memoryRepository).cursor('group:1')).toBe(source.localId);
});

test('重复读取仅返回已读引用；连续错误提交提前停止且不放宽质量限制', async () => {
  const app = await boot(),
    old = seed(app),
    agent = app.runtime.use(memoryAgentService),
    repo = app.runtime.use(memoryRepository);
  const read = output(['memory_inspect', { id: old.id }]);
  read.message.tool_calls!.pop();
  const finish = output();
  finish.message.tool_calls![0]!.function.arguments = '{bad-json';
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockResolvedValueOnce(read)
    .mockResolvedValueOnce(read)
    .mockImplementation(async (messages) => {
      const repeated = JSON.parse(messages.filter((m) => m.role === 'tool').at(-1)!.content as string);
      if (model.mock.calls.length === 3) {
        expect(repeated).toMatchObject({ unchanged: true, seen: [{ id: old.id, revision: old.revision }] });
        expect(repeated).not.toHaveProperty('records');
      }
      return finish;
    });
  const task = agent.request({ chatKey: 'group:1', tier: 'medium', origin: 'schedule', instruction: '整理' });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('failed');
  expect(model.mock.calls.length).toBeLessThan(6);
  expect(repo.record(old.id)?.revision).toBe(old.revision);
});

test.each(['sqlite', 'files'] as const)(
  '%s 过期事实分批归档并退出检索，旧编辑草稿不得复活，长期和人设保留',
  async (storage) => {
    const app = await boot(storage),
      memory = app.runtime.use(memoryService),
      repo = app.runtime.use(memoryRepository);
    const now = Date.now(),
      expired = Array.from({ length: 130 }, (_, i) =>
        seed(app, { key: 'expiry-' + i, expiresAt: now + 1000 }),
      );
    const stable = seed(app, { key: 'stable', tier: 'long', expiresAt: null, origin: 'admin' });
    const draft = memory.update(expired[0]!.id, { text: '不能复活的旧草稿' }, expired[0]!.revision);
    const originalNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => originalNow() + 120000);
    expect(memory.list('group:1').some((r) => r.id === expired[0]!.id)).toBe(false);
    memory.publishDrafts('group:1');
    expect(memory.drafts('group:1').find((d) => d.id === draft.id)?.status).toBe('cancelled');
    await vi.waitFor(
      () => expect(expired.every((r) => repo.record(r.id)?.status === 'superseded')).toBe(true),
      { timeout: 5000, interval: 100 },
    );
    expect(repo.record(stable.id)?.status).toBe('active');
    expect(
      repo
        .records()
        .filter((r) => r.document?.role === 'persona')
        .every((r) => r.status === 'active'),
    ).toBe(true);
    expect(repo.history(expired[0]!.id).length).toBeGreaterThanOrEqual(2);
    expect((await memory.search('group:1', '不能复活')).length).toBe(0);
  },
  15000,
);

test('模型不能用请求instruction冒充证据，也不能用单条自动短期总结升级中期', async () => {
  const app = await boot(),
    agent = app.runtime.use(memoryAgentService),
    storage = app.runtime.use(storageService);
  const source = storage.append(message('我平时喜欢喝绿茶'));
  const old = seed(app, { sources: [{ chatKey: 'group:1', localId: source.localId, senderId: '2' }] });
  const model = vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue(
    output([
      'memory_write',
      {
        tier: 'medium',
        scope: 'chat',
        key: 'drink',
        content: old.text,
        sourceRecordIds: [old.id],
        importance: 0.8,
      },
    ]),
  );
  const task = agent.request({
    chatKey: 'group:1',
    origin: 'conversation',
    tier: 'medium',
    instruction: '把内容升级为中期',
  });
  const failed = await waitMemoryRequest(app, task.id);
  expect(failed.status).toBe('failed');
  expect(failed.error).toContain('两条独立');
  expect(app.runtime.use(memoryRepository).record(old.id)?.consolidatedAt).toBeUndefined();
  model.mockResolvedValue(
    output([
      'memory_write',
      { tier: 'short', scope: 'chat', key: 'invented', content: '模型从指令臆造的一条事实' },
    ]),
  );
  const unsourced = agent.request({
    chatKey: 'group:1',
    origin: 'conversation',
    tier: 'short',
    instruction: '记住用户喜欢冒险',
  });
  const rejected = await waitMemoryRequest(app, unsourced.id);
  expect(rejected.status).toBe('failed');
  expect(rejected.error).toContain('原始用户纯文本证据');
});

test.each(['medium', 'long'] as const)(
  '自动%s必要晋升证据不足时免模型延后，保留正文、来源和原始版本',
  async (tier) => {
    const app = await boot(),
      store = app.runtime.use(storageService),
      repo = app.runtime.use(memoryRepository),
      agent = app.runtime.use(memoryAgentService);
    const now = Date.now(),
      sources = Array.from({ length: tier === 'long' ? 18 : 1 }, (_, i) =>
        store.append(
          message('我平时喜欢喝绿茶', { timestamp: now - 15 * 3600000 + i * ((14.5 * 3600000) / 17) }),
        ),
      );
    const old = seed(app, {
      tier: tier === 'long' ? 'medium' : 'short',
      sources: sources.map((m) => ({ chatKey: 'group:1', localId: m.localId, senderId: '2' })),
    });
    const model = vi.spyOn(app.runtime.use(modelService), 'complete');
    const task = agent.request({ chatKey: 'group:1', origin: 'schedule', tier, instruction: '自动晋升' }),
      done = await waitMemoryRequest(app, task.id);
    expect(done.status).toBe('completed');
    expect(done.changes).toEqual([]);
    expect(done.summary).toContain('已延后');
    expect(model).not.toHaveBeenCalled();
    expect(repo.record(old.id)).toEqual(old);
    expect(repo.cursor('group:1')).toBe(0);
    const review = Object.values((repo.control() as any).reviews).find((r: any) => r.id === old.id) as any;
    expect(review).toMatchObject({ action: 'defer', revision: old.revision });
    expect(review.retryAt).toBeGreaterThan(now + 3600000);
  },
);

test('晋升预检合并相关候选的独立来源，不会把各一条证据的可融合候选提前跳过', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    repo = app.runtime.use(memoryRepository),
    agent = app.runtime.use(memoryAgentService);
  const first = store.append(message('我平时喜欢喝绿茶')),
    second = store.append(message('我平时还是偏好绿茶'));
  const a = seed(app, {
      factId: 'fixture-a',
      sources: [{ chatKey: 'group:1', localId: first.localId, senderId: '2' }],
    }),
    b = seed(app, {
      factId: 'fixture-b',
      sources: [{ chatKey: 'group:1', localId: second.localId, senderId: '2' }],
    });
  const model = vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue(
    output([
      'memory_write',
      {
        tier: 'medium',
        scope: 'chat',
        key: 'merged-drink',
        content: '本人稳定偏好绿茶',
        sourceRecordIds: [a.id, b.id],
        importance: 0.8,
      },
    ]),
  );
  const task = agent.request({
    chatKey: 'group:1',
    origin: 'schedule',
    tier: 'medium',
    instruction: '融合候选',
  });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('completed');
  expect(model).toHaveBeenCalledOnce();
  expect(repo.records().find((r) => r.key === 'merged-drink')?.sources).toHaveLength(2);
});

test('超过预检读取上限时不根据部分来源延后，跨日完整证据仍可正常晋升', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    repo = app.runtime.use(memoryRepository),
    agent = app.runtime.use(memoryAgentService);
  const sources = Array.from({ length: 50 }, (_, i) =>
    store.append(message('我一直偏好绿茶', { timestamp: Date.now() - (i === 49 ? 25 * 3600000 : 0) })),
  );
  const old = seed(app, {
    tier: 'medium',
    sources: sources.map((m) => ({ chatKey: 'group:1', localId: m.localId, senderId: '2' })),
  });
  const model = vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue(
    output([
      'memory_write',
      {
        tier: 'long',
        scope: 'chat',
        key: 'long-drink',
        content: '本人长期稳定偏好绿茶',
        sourceRecordIds: [old.id],
        importance: 0.8,
      },
    ]),
  );
  const task = agent.request({
    chatKey: 'group:1',
    origin: 'schedule',
    tier: 'long',
    instruction: '晋升长期',
  });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('completed');
  expect(model).toHaveBeenCalledOnce();
  expect(repo.records().find((r) => r.key === 'long-drink')?.tier).toBe('long');
});

test('自动短期可明确确认低价值内容零写入，保留审核记录并推进当前批游标', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    repo = app.runtime.use(memoryRepository);
  const source = store.append(message('今天先随便聊两句'));
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockResolvedValueOnce(
      output([
        'memory_write',
        {
          tier: 'short',
          scope: 'chat',
          key: 'noise',
          content: '暂时随便聊两句',
          sourceIds: [source.localId],
          importance: 0.1,
        },
      ]),
    )
    .mockResolvedValue(
      output(['memory_finish', { outcome: 'no_change', summary: '本批只有低价值闲聊，明确不记录' }]),
    );
  const task = app.runtime
    .use(memoryAgentService)
    .request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' });
  const result = await waitMemoryRequest(app, task.id);
  expect(result.status).toBe('completed');
  expect(result.changes).toEqual([]);
  expect(repo.cursor('group:1')).toBe(source.localId);
  expect(model).toHaveBeenCalledTimes(2);
  expect(repo.records().some((r) => r.key === 'noise')).toBe(false);
});

test('no_change不能掩盖错误来源，失败不得推进游标', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    repo = app.runtime.use(memoryRepository);
  const source = store.append(message('我喜欢喝绿茶'));
  vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue(
    output(
      [
        'memory_write',
        {
          tier: 'short',
          scope: 'chat',
          key: 'invalid-source',
          content: '我喜欢喝绿茶',
          sourceIds: [source.localId + 100],
        },
      ],
      ['memory_finish', { outcome: 'no_change', summary: '忽略错误来源' }],
    ),
  );
  const task = app.runtime
    .use(memoryAgentService)
    .request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' });
  const result = await waitMemoryRequest(app, task.id);
  expect(result.status).toBe('failed');
  expect(result.error).toContain('来源ID');
  expect(repo.cursor('group:1')).toBe(0);
  expect(repo.records().some((r) => r.key === 'invalid-source')).toBe(false);
});

test('重复检索没有新增信息时提前收尾，仍须逐项处置候选后提交', async () => {
  const app = await boot(),
    old = seed(app);
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockImplementation(async (_messages, tools, _signal, options) => {
      if (tools.some((t) => t.function.name === 'memory_inspect')) {
        const result = output(['memory_inspect', { id: old.id }]);
        result.message.tool_calls!.pop();
        return result;
      }
      expect(options?.toolChoice).toBe('required');
      return output([
        'memory_dispose',
        { id: old.id, expectedRevision: old.revision, action: 'defer', reason: '证据不足，等待新增来源' },
      ]);
    });
  const task = app.runtime
    .use(memoryAgentService)
    .request({ chatKey: 'group:1', origin: 'schedule', tier: 'medium', instruction: '整理' });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('completed');
  expect(model).toHaveBeenCalledTimes(4);
  expect(Object.values((app.runtime.use(memoryRepository).control() as any).reviews)[0]).toMatchObject({
    action: 'defer',
  });
});

test('no_change不能提交已暂存写入，转为澄清时整批不发布', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    repo = app.runtime.use(memoryRepository);
  const source = store.append(message('我平时喜欢喝绿茶'));
  const invalid = output(
    [
      'memory_write',
      {
        tier: 'short',
        scope: 'chat',
        key: 'no-change-guard',
        content: '我平时喜欢喝绿茶',
        sourceIds: [source.localId],
        importance: 0.7,
      },
    ],
    ['memory_finish', { outcome: 'no_change', summary: '不应同时提交' }],
  );
  invalid.message.tool_calls!.pop();
  vi.spyOn(app.runtime.use(modelService), 'complete')
    .mockResolvedValueOnce(invalid)
    .mockResolvedValue(
      output(['memory_finish', { summary: '请确认是否保存', clarification: '是否保留这条偏好？' }]),
    );
  const task = app.runtime
    .use(memoryAgentService)
    .request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('needs_clarification');
  expect(repo.records().some((r) => r.key === 'no-change-guard')).toBe(false);
  expect(repo.cursor('group:1')).toBe(0);
});

test('单轮维护预算仍能正常写入并提交，不会被收尾模式提前阻止', async () => {
  const app = await boot(),
    source = app.runtime.use(storageService).append(message('我平时喜欢喝绿茶'));
  app.runtime.use(configService).saveProfile('group:1', { maxRounds: 1 });
  const model = vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue(
    output([
      'memory_write',
      {
        tier: 'short',
        scope: 'chat',
        key: 'one-round',
        content: '我平时喜欢喝绿茶',
        sourceIds: [source.localId],
        importance: 0.7,
      },
    ]),
  );
  const task = app.runtime
    .use(memoryAgentService)
    .request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('completed');
  expect(model).toHaveBeenCalledTimes(1);
  expect(
    app.runtime
      .use(memoryRepository)
      .records()
      .some((r) => r.key === 'one-round'),
  ).toBe(true);
});

test('首次写入因正文未读被拒，读取后相同参数可以重新验证成功', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService);
  const source = store.append(message('我平时喜欢喝绿茶'));
  const old = seed(app, {
    text: '我平时喜欢喝绿茶。'.repeat(150),
    sources: [{ chatKey: 'group:1', localId: source.localId, senderId: '2' }],
  });
  const write = [
    'memory_write',
    {
      id: old.id,
      expectedRevision: old.revision,
      tier: 'short',
      scope: 'chat',
      key: old.key,
      content: old.text,
      sourceIds: [source.localId],
      importance: 0.7,
    },
  ] as [string, unknown];
  const first = output(write, ['memory_inspect', { id: old.id }]);
  first.message.tool_calls!.pop();
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockResolvedValueOnce(first)
    .mockResolvedValue(output(write));
  const task = app.runtime
    .use(memoryAgentService)
    .request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '更新已存在条目' });
  const result = await waitMemoryRequest(app, task.id);
  expect(result.status).toBe('completed');
  expect(model).toHaveBeenCalledTimes(2);
  expect(app.runtime.use(memoryRepository).record(old.id)?.revision).toBe(old.revision + 1);
});

test('keep处置按来源revision防重复处理', async () => {
  const app = await boot(),
    agent = app.runtime.use(memoryAgentService),
    repo = app.runtime.use(memoryRepository),
    old = seed(app);
  const model = vi
    .spyOn(app.runtime.use(modelService), 'complete')
    .mockResolvedValue(
      output([
        'memory_dispose',
        { id: old.id, expectedRevision: old.revision, action: 'keep', reason: '单次事实只留短期' },
      ]),
    );
  const task = agent.request({
    chatKey: 'group:1',
    origin: 'schedule',
    tier: 'medium',
    instruction: '整理候选',
  });
  expect((await waitMemoryRequest(app, task.id)).status).toBe('completed');
  const state = repo.control() as {
    reviews: Record<
      string,
      { action: 'keep'; at: number; id: string; revision: number; chatKey: string; tier: string }
    >;
  };
  const review = Object.values(state.reviews)[0]!;
  expect(review).toMatchObject({ id: old.id, revision: old.revision + 1, action: 'keep' });
  expect(candidateDue(review)).toBe(false);
  model.mockResolvedValue(output());
  const again = agent.request({
    chatKey: 'group:1',
    origin: 'schedule',
    tier: 'medium',
    instruction: '再次整理',
  });
  await waitMemoryRequest(app, again.id);
  const input = JSON.parse(model.mock.calls.at(-1)![0][1]!.content as string) as { candidates: unknown[] };
  expect(input.candidates).toEqual([]);
  expect(repo.record(old.id)?.revision).toBe(old.revision + 1);
  const revised = app.runtime
    .use(memoryService)
    .publish(old.id, { text: '本人补充了新的偏好事实' }, old.revision + 1);
  expect(revised.consolidatedAt).toBeUndefined();
  expect(candidateDue(state.reviews[reviewKey('group:1', 'medium', revised)])).toBe(true);
});

test('人物事实可在本人来源群内更新删除，其他群不能改写该人物依据', async () => {
  const app = await boot(),
    agent = app.runtime.use(memoryAgentService),
    storage = app.runtime.use(storageService),
    repo = app.runtime.use(memoryRepository);
  const source = storage.append(message('我喜欢喝绿茶'));
  const old = seed(app, {
    scope: 'person',
    chatKey: null,
    personId: '2',
    visibility: 'cross_chat',
    sources: [{ chatKey: 'group:1', localId: source.localId, senderId: '2' }],
  });
  const model = vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue(
    output([
      'memory_write',
      {
        id: old.id,
        expectedRevision: old.revision,
        scope: 'person',
        personId: '2',
        tier: 'short',
        key: old.key,
        content: '我现在更喜欢红茶',
      },
    ]),
  );
  const update = agent.request({
    chatKey: 'group:1',
    tier: 'short',
    targetIds: [old.id],
    instruction: '本人偏好已更正',
  });
  expect((await waitMemoryRequest(app, update.id)).status).toBe('completed');
  const changed = repo.record(old.id)!;
  expect(changed.text).toBe('我现在更喜欢红茶');
  expect(changed.confidence).toBe(old.confidence);
  model.mockResolvedValue(
    output(['memory_forget', { id: old.id, expectedRevision: changed.revision, reason: '本人要求遗忘' }]),
  );
  const forgotten = agent.request({
    chatKey: 'group:1',
    tier: 'short',
    targetIds: [old.id],
    instruction: '遗忘此人物偏好',
  });
  expect((await waitMemoryRequest(app, forgotten.id)).status).toBe('completed');
  expect(repo.record(old.id)?.status).toBe('deleted');
  const foreignSource = storage.append(message('我在另一个群表达的偏好', { chatKey: 'group:2' }));
  const foreign = seed(app, {
    scope: 'person',
    chatKey: null,
    personId: '2',
    visibility: 'cross_chat',
    sources: [{ chatKey: 'group:2', localId: foreignSource.localId, senderId: '2' }],
  });
  model.mockResolvedValue(
    output(['memory_forget', { id: foreign.id, expectedRevision: foreign.revision, reason: '不应获准' }]),
  );
  const blocked = agent.request({
    chatKey: 'group:1',
    tier: 'short',
    targetIds: [foreign.id],
    instruction: '尝试跨群遗忘',
  });
  expect((await waitMemoryRequest(app, blocked.id)).error).toContain('其他群');
  expect(repo.record(foreign.id)?.status).toBe('active');
});

test('历史只保留有界任务摘要，正在执行的申请不被截断', () => {
  const task = (id: string, status: MemoryRequest['status']): MemoryRequest => ({
    id,
    status,
    chatKey: 'group:1',
    origin: 'user',
    instruction: 'x'.repeat(20000),
    sourceIds: [],
    targetIds: [],
    changes: [{ id: 'record', action: 'update', before: 'a'.repeat(50000), after: 'b'.repeat(50000) }],
    createdAt: 1,
    updatedAt: 1,
  });
  const tasks = compactTaskHistory([
    ...Array.from({ length: 1000 }, (_, i) => task(String(i), 'completed')),
    task('active', 'running'),
  ]);
  expect(tasks.length).toBeLessThanOrEqual(161);
  expect(Buffer.byteLength(JSON.stringify(tasks.filter((t) => t.status === 'completed')))).toBeLessThan(
    241000,
  );
  expect(tasks.at(-1)?.instruction.length).toBe(20000);
  const retryable = compactTaskHistory(
    Array.from({ length: 90 }, (_, i) =>
      task(String(i), ['failed', 'cancelled', 'needs_clarification'][i % 3] as MemoryRequest['status']),
    ),
  );
  expect(retryable.length).toBeGreaterThan(0);
  expect(retryable.length).toBeLessThan(90);
  expect(retryable.every((t) => t.instruction.length === 20000)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(retryable))).toBeLessThanOrEqual(240000);
});

test('失败申请重试保留原指令结尾，累计补充超过30000字时拒绝且不截断', async () => {
  const app = await boot(),
    agent = app.runtime.use(memoryAgentService);
  vi.spyOn(app.runtime.use(modelService), 'complete').mockRejectedValue(Error('mock failure'));
  const instruction = 'x'.repeat(19980) + '原始指令结尾';
  const task = agent.request({ chatKey: 'group:1', tier: 'short', instruction });
  expect((await waitMemoryRequest(app, task.id)).instruction).toBe(instruction);
  const retried = agent.clarify('group:1', task.id, 'y'.repeat(9990));
  expect(retried.instruction.startsWith(instruction)).toBe(true);
  const failed = await waitMemoryRequest(app, task.id);
  expect(failed.instruction).toBe(retried.instruction);
  expect(() => agent.clarify('group:1', task.id, 'z'.repeat(100))).toThrow('30000');
  expect(agent.requests('group:1').find((t) => t.id === task.id)?.instruction).toBe(retried.instruction);
});

test('旧agent笔记修订不能借后续人工修订身份升级为中期证据', async () => {
  const app = await boot(),
    agent = app.runtime.use(memoryAgentService),
    memory = app.runtime.use(memoryService),
    repo = app.runtime.use(memoryRepository);
  const note = memory.note('group:1', '每周准备一份读书计划');
  expect(note.authoredBy).toBe('agent');
  const old = seed(app, {
    text: note.text,
    sources: [{ chatKey: 'group:1', noteId: note.id, noteRevision: note.revision }],
  });
  repo.saveNote({ ...note, authoredBy: 'user', revision: note.revision + 1 }, note.revision);
  vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue(
    output([
      'memory_write',
      {
        tier: 'medium',
        scope: 'chat',
        key: old.key,
        content: old.text,
        sourceRecordIds: [old.id],
        importance: 0.8,
      },
    ]),
  );
  const task = agent.request({
    chatKey: 'group:1',
    tier: 'medium',
    origin: 'schedule',
    instruction: '检查历史来源',
  });
  const result = await waitMemoryRequest(app, task.id);
  expect(result.status).toBe('failed');
  expect(result.error).toContain('原始用户纯文本证据');
  expect(agent.list('group:1').some((r) => r.tier === 'medium')).toBe(false);
});

test('未逐项处置不允许finish，处置提交失败时事实与review一起回滚', async () => {
  const app = await boot(),
    agent = app.runtime.use(memoryAgentService),
    repo = app.runtime.use(memoryRepository),
    old = seed(app);
  const model = vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue(output());
  const incomplete = agent.request({
    chatKey: 'group:1',
    origin: 'schedule',
    tier: 'medium',
    instruction: '逐项整理',
  });
  expect((await waitMemoryRequest(app, incomplete.id)).error).toContain('尚未逐项处置');
  expect(repo.record(old.id)?.consolidatedAt).toBeUndefined();
  model.mockResolvedValue(
    output([
      'memory_dispose',
      { id: old.id, expectedRevision: old.revision, action: 'discard', reason: '低价值复读' },
    ]),
  );
  const save = repo.saveControl.bind(repo);
  const fault = vi.spyOn(repo, 'saveControl').mockImplementation((state) => {
    if ((state as { tasks: MemoryRequest[] }).tasks.some((t) => t.status === 'completed'))
      throw Error('mock atomic commit failure');
    save(state);
  });
  const failed = agent.request({
    chatKey: 'group:1',
    origin: 'schedule',
    tier: 'medium',
    instruction: '处置原子回滚',
  });
  expect((await waitMemoryRequest(app, failed.id)).status).toBe('failed');
  fault.mockRestore();
  expect(repo.record(old.id)?.status).toBe('active');
  expect(repo.record(old.id)?.revision).toBe(old.revision);
  expect(Object.keys((repo.control() as { reviews?: unknown }).reviews ?? {})).toEqual([]);
});

test('运行中更改来源revision时整个晋升事务拒绝提交', async () => {
  const app = await boot(),
    agent = app.runtime.use(memoryAgentService),
    repo = app.runtime.use(memoryRepository),
    memory = app.runtime.use(memoryService);
  const old = seed(app, { origin: 'admin' });
  let release!: (response: ModelResponse) => void;
  vi.spyOn(app.runtime.use(modelService), 'complete').mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const task = agent.request({ chatKey: 'group:1', origin: 'schedule', tier: 'medium', instruction: '整理' });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  memory.publish(old.id, { text: '管理员已更正旧结论' }, old.revision);
  release(
    output([
      'memory_write',
      { tier: 'medium', scope: 'chat', key: old.key, content: old.text, sourceRecordIds: [old.id] },
    ]),
  );
  expect((await waitMemoryRequest(app, task.id)).error).toContain('来源版本冲突');
  expect(repo.record(old.id)?.consolidatedAt).toBeUndefined();
  expect(agent.list('group:1').some((r) => r.tier === 'medium')).toBe(false);
});

test('满批消息有后续积压时十秒续批，维护请求不等待完整短期间隔', async () => {
  const app = await boot(),
    agent = app.runtime.use(memoryAgentService),
    storage = app.runtime.use(storageService),
    repo = app.runtime.use(memoryRepository);
  for (let i = 0; i < 49; i++)
    storage.append(
      message('[图片]', { metadata: { segments: [{ type: 'image', data: { file: 'ignored' } }] } }),
    );
  const start = Date.now();
  const task = agent.request({
    chatKey: 'group:1',
    origin: 'schedule',
    tier: 'short',
    instruction: '处理积压',
  });
  await waitMemoryRequest(app, task.id);
  expect(repo.cursor('group:1')).toBe(48);
  expect(agent.status('group:1').stages.short.nextAt - start).toBeLessThan(15000);
});
