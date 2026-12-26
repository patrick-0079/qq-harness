import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createApplication } from '../apps/server/src/app.js';
import { modelOpenai } from '@qq-harness/model-openai';
import { memoryAgentService, memoryRepository, storageService, traceService } from '@qq-harness/domain';
import { waitMemoryRequest } from './fixtures/memory-task.js';
const apps: Awaited<ReturnType<typeof createApplication>>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function boot() {
  const app = await createApplication({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'memory-http-protocol-')),
    v2Managers: false,
    extensionHotReload: false,
    plugins: [modelOpenai],
    initialConfig: {
      acceptAllSessions: true,
      paused: true,
      plugins: { 'model-mock': false },
      model: {
        baseUrl: 'https://primary.invalid/v1',
        apiKey: 'fixture-primary',
        model: 'primary',
        retries: 0,
      },
      providers: [
        { id: 'backup', name: 'backup', baseUrl: 'https://backup.invalid/v1', apiKey: 'fixture-backup' },
      ],
      defaults: { modelSelection: { fallbacks: [{ providerId: 'backup', model: 'backup' }] } },
    },
  });
  apps.push(app);
  return app;
}
const call = (name: string, args: unknown, id: string) => ({
  id,
  type: 'function',
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
});
const response = (calls: unknown[], input: number, output: number, finishReason = 'tool_calls') =>
  Response.json({
    choices: [
      { message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: finishReason },
    ],
    usage: { prompt_tokens: input, completion_tokens: output },
  });
test('invalid primary batch never stages a partial write; fallback completes and archive includes both billed attempts', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    agent = app.runtime.use(memoryAgentService),
    repo = app.runtime.use(memoryRepository);
  const source = store.append({
    id: 'fixture',
    chatKey: 'group:1',
    senderId: '2',
    senderName: 'fixture',
    text: '我平时喜欢喝绿茶',
    atMe: false,
    timestamp: Date.now(),
  });
  const models: string[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    expect(['primary.invalid', 'backup.invalid']).toContain(new URL(url).host);
    const body = JSON.parse(String(init.body));
    models.push(body.model);
    expect(body.max_tokens).toBe(2048);
    const write = {
      tier: 'short',
      scope: 'chat',
      key: body.model === 'primary' ? 'must-not-stage' : 'tea',
      content: source.text,
      sourceIds: [source.localId],
      importance: 0.7,
    };
    return body.model === 'primary'
      ? response(
          [
            call('memory_write', write, 'w'),
            call('memory_finish', { summary: 'fixture', unsupported: 'private detail' }, 'f'),
          ],
          10,
          200,
        )
      : response(
          [call('memory_write', write, 'w'), call('memory_finish', { summary: '已保存本人明确偏好' }, 'f')],
          20,
          50,
        );
  });
  const task = agent.request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' }),
    done = await waitMemoryRequest(app, task.id);
  expect(done.status).toBe('completed');
  expect(models).toEqual(['primary', 'backup']);
  expect(repo.records().some((r) => r.key === 'must-not-stage')).toBe(false);
  expect(repo.records().some((r) => r.key === 'tea')).toBe(true);
  expect(repo.cursor('group:1')).toBe(source.localId);
  const archive = store.archives('group:1').find((r) => r.id === done.runId)!;
  expect(archive.usage).toMatchObject({ input: 30, output: 250 });
  expect(archive.usage.models?.map((r) => ({ model: r.model, input: r.input, output: r.output }))).toEqual([
    { model: 'primary', input: 10, output: 200 },
    { model: 'backup', input: 20, output: 50 },
  ]);
  expect(
    app.runtime
      .use(traceService)
      .get(done.runId!)
      ?.events.some((e) => e.kind === 'model.retry' && (e.data as any)?.category === 'response_protocol'),
  ).toBe(true);
  expect(
    app.runtime
      .use(traceService)
      .get(done.runId!)
      ?.events.find((e) => e.title === '记忆工具参数未通过校验')?.data,
  ).toEqual({ category: 'tool_arguments_schema', tool: 'memory_finish', code: 'unrecognized_keys' });
});

test('a short-memory truncation is retried once before tools execute and both requests are accounted for', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    agent = app.runtime.use(memoryAgentService),
    repo = app.runtime.use(memoryRepository);
  const source = store.append({
    id: 'fixture',
    chatKey: 'group:1',
    senderId: '2',
    senderName: 'fixture',
    text: '我平时喜欢喝绿茶',
    atMe: false,
    timestamp: Date.now(),
  });
  const requests: [string, number][] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    expect(new URL(url).host).toBe('primary.invalid');
    const body = JSON.parse(String(init.body));
    requests.push([body.model, body.max_tokens]);
    if (requests.length > 1) {
      return response([call('memory_finish', { summary: '无需记录', outcome: 'no_change' }, 'f')], 10, 100);
    }
    return response(
      [
        call(
          'memory_write',
          {
            tier: 'short',
            key: 'must-not-stage',
            content: source.text,
            sourceIds: [source.localId],
          },
          'w',
        ),
      ],
      10,
      2048,
      'length',
    );
  });
  const task = agent.request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' }),
    done = await waitMemoryRequest(app, task.id);
  expect(done.status).toBe('completed');
  expect(requests).toEqual([
    ['primary', 2048],
    ['primary', 4096],
  ]);
  expect(repo.records().some((r) => r.key === 'must-not-stage')).toBe(false);
  expect(repo.cursor('group:1')).toBe(source.localId);
  expect(store.archives('group:1').find((r) => r.id === done.runId)?.usage).toMatchObject({
    input: 20,
    output: 2148,
  });
});
test.each([
  ['unavailable', undefined],
  ['missing first-person evidence', 'memory_evidence'],
] as const)(
  '%s source rejection does not trigger model failover or advance cursor',
  async (sourceIssue, stopReason) => {
    const app = await boot(),
      store = app.runtime.use(storageService),
      agent = app.runtime.use(memoryAgentService),
      repo = app.runtime.use(memoryRepository);
    const source = store.append({
      id: 'fixture',
      chatKey: 'group:1',
      senderId: '2',
      senderName: 'fixture',
      text: '据说小明平时喜欢喝绿茶',
      atMe: false,
      timestamp: Date.now(),
    });
    const models: string[] = [];
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      expect(new URL(url).host).toBe('primary.invalid');
      const body = JSON.parse(String(init.body));
      models.push(body.model);
      return response(
        [
          call(
            'memory_write',
            {
              tier: 'short',
              ...(sourceIssue === 'unavailable' ? { scope: 'chat' } : { scope: 'person', personId: '2' }),
              key: 'invalid',
              content: '没有真实来源的结论',
              sourceIds: [sourceIssue === 'unavailable' ? 999999 : source.localId],
              importance: 0.8,
            },
            'w',
          ),
          call('memory_finish', { summary: '不应提交', outcome: 'no_change' }, 'f'),
        ],
        10,
        20,
      );
    });
    const task = agent.request({
        chatKey: 'group:1',
        origin: 'schedule',
        tier: 'short',
        instruction: '整理',
      }),
      done = await waitMemoryRequest(app, task.id);
    expect(done.status).toBe('failed');
    expect(models).toEqual(['primary']);
    expect(store.archives('group:1').find((r) => r.id === done.runId)?.stopReason).toBe(stopReason);
    expect(repo.cursor('group:1')).toBe(0);
    expect(repo.records().some((r) => r.key === 'invalid')).toBe(false);
  },
);
test('all channels rejected still leave billed usage in failed archive and no writes', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    agent = app.runtime.use(memoryAgentService),
    repo = app.runtime.use(memoryRepository);
  store.append({
    id: 'fixture',
    chatKey: 'group:1',
    senderId: '2',
    senderName: 'fixture',
    text: '我喜欢喝绿茶',
    atMe: false,
    timestamp: Date.now(),
  });
  vi.stubGlobal('fetch', async () => response([call('memory_finish', '{broken', 'f')], 12, 100));
  const task = agent.request({ chatKey: 'group:1', origin: 'schedule', tier: 'short', instruction: '整理' }),
    done = await waitMemoryRequest(app, task.id);
  expect(done.status).toBe('failed');
  expect(done.error).toContain('invalid_json');
  expect(store.archives('group:1').find((r) => r.id === done.runId)?.usage).toMatchObject({
    input: 24,
    output: 200,
  });
  expect(repo.cursor('group:1')).toBe(0);
});
