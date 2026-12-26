import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, expect, test, vi } from 'vitest';
import { Runtime } from '@qq-harness/kernel';
import { configFile } from '@qq-harness/config-file';
import { modelOpenai } from '@qq-harness/model-openai';
import {
  configService,
  modelService,
  type ModelMessage,
  type ModelOptions,
  type ToolSpec,
} from '@qq-harness/domain';
import { createApplication } from '../apps/server/src/app.js';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function temporaryDirectory() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-model-channels-'));
  cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
async function fixture() {
  const calls: { url: string; authorization: string; body: Record<string, any> }[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls.push({ url: req.url!, authorization: req.headers.authorization ?? '', body });
    res.setHeader('content-type', 'application/json');
    if (body.model === 'reject') {
      res.writeHead(401).end(JSON.stringify({ error: 'provider-secret should never appear' }));
      return;
    }
    if (body.model === 'slow') return;
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content:
                body.model === 'empty'
                  ? null
                  : body.model === 'echo-key'
                    ? '你好 provider-secret'
                    : '你好，连接正常。',
            },
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 3 },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const providers = [
    {
      id: 'chat',
      name: '聊天渠道',
      baseUrl: baseUrl + '/chat/v1',
      apiKey: 'provider-secret',
      models: ['chat-model', 'other'],
    },
    {
      id: 'memory',
      name: '记忆渠道',
      baseUrl: baseUrl + '/memory/v1',
      apiKey: 'memory-secret',
      models: ['memory-model'],
    },
  ];
  return { calls, providers };
}

test('默认、会话和记忆请求直接引用渠道配置，更新渠道立即生效', async () => {
  const f = await fixture();
  const runtime = new Runtime();
  runtime.install(
    configFile(temporaryDirectory(), {
      providers: f.providers,
      model: { retries: 0 },
      defaults: {
        modelSelection: { providerId: 'chat', model: 'chat-model' },
        memoryModel: { useChatModel: false, providerId: 'memory', model: 'memory-model' },
      },
      profiles: { 'group:1': { modelSelection: { model: 'other' } } },
    }),
  );
  runtime.install(modelOpenai);
  await runtime.start();
  cleanups.push(() => runtime.stop());
  const complete = (options?: ModelOptions) =>
    runtime
      .use(modelService)
      .complete([{ role: 'user', content: 'fixture' }], [], new AbortController().signal, options);
  expect((await complete()).billing).toMatchObject({ providerId: 'chat', model: 'chat-model' });
  await complete({ chatKey: 'group:2' });
  await complete({ chatKey: 'group:2', purpose: 'memory' });
  await complete({ chatKey: 'group:1' });
  expect(f.calls.map((call) => [call.url, call.authorization, call.body.model])).toEqual([
    ['/chat/v1/chat/completions', 'Bearer provider-secret', 'chat-model'],
    ['/chat/v1/chat/completions', 'Bearer provider-secret', 'chat-model'],
    ['/memory/v1/chat/completions', 'Bearer memory-secret', 'memory-model'],
    ['/chat/v1/chat/completions', 'Bearer provider-secret', 'other'],
  ]);
  runtime.use(configService).patch({
    providers: f.providers.map((p) =>
      p.id === 'chat'
        ? { ...p, baseUrl: p.baseUrl.replace('/chat/', '/updated/'), apiKey: 'updated-secret' }
        : p,
    ),
  });
  await complete();
  expect(f.calls.at(-1)).toMatchObject({
    url: '/updated/v1/chat/completions',
    authorization: 'Bearer updated-secret',
  });
});

test('官方 OpenAI 渠道通过 Responses API 处理图片、工具和无状态工具回合', async () => {
  const runtime = new Runtime();
  runtime.install(
    configFile(temporaryDirectory(), {
      providers: [
        {
          id: 'native',
          name: 'OpenAI',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'native-fixture',
          models: ['gpt-6-luna'],
        },
      ],
      model: { retries: 0 },
      defaults: { modelSelection: { providerId: 'native', model: 'gpt-6-luna' } },
    }),
  );
  runtime.install(modelOpenai);
  await runtime.start();
  cleanups.push(() => runtime.stop());
  const image = 'data:image/png;base64,AA==';
  const messages: ModelMessage[] = [
    { role: 'system', content: 'Follow the fixture instructions.' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Describe the picture.' },
        { type: 'image_url', image_url: { url: image } },
      ],
    },
  ];
  const parameters = {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false,
  };
  const tools: ToolSpec[] = [
    { type: 'function', function: { name: 'lookup', description: 'Fixture lookup', parameters } },
  ];
  const toolArguments = '{"query":"fixture"}';
  const fetchModel = vi.fn<typeof fetch>();
  fetchModel.mockResolvedValueOnce(
    Response.json({
      id: 'resp_first',
      status: 'completed',
      output: [
        {
          type: 'function_call',
          id: 'fc_item_id',
          call_id: 'call_fixture',
          name: 'lookup',
          arguments: toolArguments,
          status: 'completed',
        },
      ],
      usage: {
        input_tokens: 42,
        output_tokens: 17,
        total_tokens: 59,
        input_tokens_details: { cached_tokens: 7 },
        output_tokens_details: { reasoning_tokens: 5 },
      },
    }),
  );
  fetchModel.mockResolvedValueOnce(
    Response.json({
      id: 'resp_second',
      status: 'completed',
      output: [
        {
          type: 'message',
          id: 'msg_fixture',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'The lookup finished.', annotations: [] }],
        },
      ],
      usage: { input_tokens: 55, output_tokens: 6, total_tokens: 61 },
    }),
  );
  vi.stubGlobal('fetch', fetchModel);
  const model = runtime.use(modelService);
  const signal = new AbortController().signal;
  const budget = { remainingAttempts: 3, remainingOutputTokens: 512 };
  const options = { chatKey: 'default', maxTokens: 256, budget };
  const first = await model.complete(messages, tools, signal, options);
  expect(first).toMatchObject({
    message: {
      role: 'assistant',
      tool_calls: [
        { id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: toolArguments } },
      ],
    },
    usage: { input: 42, output: 17 },
    extraUsage: { cached_tokens: 7, reasoning_tokens: 5 },
  });
  const second = await model.complete(
    [...messages, first.message, { role: 'tool', tool_call_id: 'call_fixture', content: 'fixture result' }],
    tools,
    signal,
    options,
  );
  expect(second).toMatchObject({
    message: { role: 'assistant', content: 'The lookup finished.' },
    usage: { input: 55, output: 6 },
  });
  expect(budget).toEqual({ remainingAttempts: 1, remainingOutputTokens: 489 });

  expect(fetchModel).toHaveBeenCalledTimes(2);
  const [url, init] = fetchModel.mock.calls[0]!;
  expect(String(url)).toBe('https://api.openai.com/v1/responses');
  expect(init?.method).toBe('POST');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer native-fixture');
  const firstBody = JSON.parse(String(init?.body));
  expect(firstBody).toMatchObject({
    model: 'gpt-6-luna',
    store: false,
    max_output_tokens: 256,
    tools: [{ type: 'function', name: 'lookup', parameters }],
    input: expect.arrayContaining([
      expect.objectContaining({
        role: 'user',
        content: [
          { type: 'input_text', text: 'Describe the picture.' },
          expect.objectContaining({ type: 'input_image', image_url: image }),
        ],
      }),
    ]),
  });
  expect(firstBody).not.toHaveProperty('messages');
  expect(firstBody).not.toHaveProperty('max_tokens');
  const [secondUrl, secondInit] = fetchModel.mock.calls[1]!;
  expect(String(secondUrl)).toBe(String(url));
  const secondBody = JSON.parse(String(secondInit?.body));
  expect(secondBody).toMatchObject({ store: false });
  expect(secondBody).not.toHaveProperty('previous_response_id');
  expect(secondBody.input.slice(-2)).toEqual([
    expect.objectContaining({
      type: 'function_call',
      call_id: 'call_fixture',
      name: 'lookup',
      arguments: toolArguments,
    }),
    { type: 'function_call_output', call_id: 'call_fixture', output: 'fixture result' },
  ]);
});

async function application() {
  const f = await fixture();
  const app = await createApplication({
    dataDir: temporaryDirectory(),
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: {
      providers: f.providers,
      model: { retries: 0, timeoutMs: 1000 },
      defaults: { modelSelection: { providerId: 'chat', model: 'chat-model' } },
      plugins: { 'model-mock': false },
    },
    plugins: [modelOpenai],
  });
  cleanups.push(app.stop);
  const request = (body: unknown) =>
    app.app.request('http://127.0.0.1/api/models/test', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  return { ...f, app, request };
}

test('连通测试使用未保存的模型选择发送真实文字，不保存配置或产生聊天记录', async () => {
  const f = await application();
  const before = f.app.runtime.use(configService).get();
  const response = await f.request({ providerId: 'memory', model: 'memory-model' });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    model: 'memory-model',
    reply: '你好，连接正常。',
    elapsedMs: expect.any(Number),
  });
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).toMatchObject({
    url: '/memory/v1/chat/completions',
    authorization: 'Bearer memory-secret',
    body: { model: 'memory-model', messages: [{ role: 'user', content: expect.any(String) }] },
  });
  expect(f.calls[0]!.body.tools).toBeUndefined();
  expect(f.app.runtime.use(configService).get()).toEqual(before);
  const defaultResponse = await f.request({});
  expect(defaultResponse.status).toBe(200);
  expect(f.calls.at(-1)!.body.model).toBe('chat-model');
  const redacted = await f.request({ model: 'echo-key' });
  expect(await redacted.text()).not.toContain('provider-secret');
});

test('连通测试拒绝外部地址、未知渠道，并区分 HTTP 错误、空回复和超时', async () => {
  const f = await application();
  expect((await f.request({ baseUrl: 'https://untrusted.invalid', apiKey: 'injected' })).status).toBe(400);
  expect((await f.request({ providerId: 'missing', model: 'x' })).status).toBe(409);
  expect(f.calls).toHaveLength(0);
  const rejected = await f.request({ model: 'reject' });
  expect(rejected.status).toBe(409);
  const rejectedText = await rejected.text();
  expect(rejectedText).toContain('HTTP 401');
  expect(rejectedText).not.toContain('provider-secret');
  expect(await (await f.request({ model: 'empty' })).text()).toContain('未返回文字');
  f.app.runtime.use(configService).patch({ model: { timeoutMs: 100 } });
  expect(await (await f.request({ model: 'slow' })).text()).toContain('请求超时');
});

test('记忆模型引用的渠道不能删除', async () => {
  const f = await application();
  f.app.runtime.use(configService).patch({
    defaults: {
      memoryModel: { useChatModel: false, providerId: 'memory', model: 'memory-model' },
    },
  });
  const response = await f.app.app.request('http://127.0.0.1/api/catalogs/providers', {
    method: 'PUT',
    body: JSON.stringify({ items: [f.providers[0]] }),
  });
  expect(response.status).toBe(409);
});
