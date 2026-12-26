import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { Runtime } from '@qq-harness/kernel';
import { configFile } from '@qq-harness/config-file';
import { modelOpenai } from '@qq-harness/model-openai';
import { deepMerge } from '@qq-harness/files';
import {
  configService,
  modelService,
  modelMiddleware,
  type ModelMiddleware,
  type ModelOptions,
  type ModelMessage,
  type ModelUsageReport,
  traceService,
} from '@qq-harness/domain';
import { z } from 'zod';
import { memoryResponseIssue } from '../plugins/agent-memory/src/protocol.js';
import { failureMetadata } from '../plugins/model-openai/src/messages.js';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
type Call = { url: string; body: Record<string, unknown>; signal: AbortSignal; authorization: string };
const success = () => Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
async function fixture(initial: unknown = {}, middleware?: ModelMiddleware) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-fallback-'));
  cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const runtime = new Runtime();
  const events: { kind: string; title: string; data: unknown }[] = [];
  runtime.install({
    id: 'fixture-model-trace',
    setup(ctx) {
      ctx.provide(traceService, {
        start() {},
        end() {},
        get() {
          return undefined;
        },
        record(_runId, kind, title, data) {
          events.push({ kind, title, data });
          return 'event-' + events.length;
        },
      });
    },
  });
  runtime.install(
    configFile(
      directory,
      deepMerge(
        {
          model: {
            baseUrl: 'https://primary.invalid/v1',
            model: 'primary',
            apiKey: 'fixture-key',
            retries: 0,
          },
          providers: [
            { id: 'backup', name: 'backup', baseUrl: 'https://backup.invalid/v1', apiKey: 'fixture-backup' },
            { id: 'memory', name: 'memory', baseUrl: 'https://memory.invalid/v1', apiKey: 'fixture-memory' },
          ],
          defaults: { modelSelection: { fallbacks: [{ providerId: 'backup', model: 'backup' }] } },
        },
        initial,
      ),
    ),
  );
  if (middleware)
    runtime.install({
      id: 'mock-model-middleware',
      setup(ctx) {
        ctx.provide(modelMiddleware, middleware);
      },
    });
  runtime.install(modelOpenai);
  await runtime.start();
  cleanups.push(() => runtime.stop());
  const calls: Call[] = [];
  const mock = (respond: (call: Call) => Response | Promise<Response>) =>
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      const call = {
        url: String(url),
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
        signal: init.signal!,
        authorization: new Headers(init.headers).get('authorization') ?? '',
      };
      calls.push(call);
      return respond(call);
    });
  const complete = (options?: ModelOptions, signal = new AbortController().signal) =>
    runtime.use(modelService).complete([{ role: 'user', content: 'synthetic fixture' }], [], signal, options);
  return { runtime, config: runtime.use(configService), calls, mock, complete, events };
}
const middleware = (patch: Partial<ModelMiddleware> = {}): ModelMiddleware => ({
  request: async (input) => input,
  response: async (result) => result,
  retry: async () => undefined,
  feedback: () => {},
  ...patch,
});

const finishSchema = z
  .object({ summary: z.string().max(240), outcome: z.enum(['complete', 'no_change']).optional() })
  .strict();
const finishTools = [
  {
    type: 'function' as const,
    function: { name: 'memory_finish', description: 'finish', parameters: z.toJSONSchema(finishSchema) },
  },
];
const validateFinish = (r: import('@qq-harness/domain').ModelResponse) =>
  memoryResponseIssue(r, new Map([['memory_finish', finishSchema]]), 8);
const finishResponse = (args = '{"summary":"done","outcome":"no_change"}', extra = {}) =>
  Response.json({
    choices: [
      {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'f', type: 'function', function: { name: 'memory_finish', arguments: args } }],
        },
        finish_reason: 'tool_calls',
        ...extra,
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 100 },
  });

test('null tool calls mean no tools, while malformed tool entries still use the backup', async () => {
  const f = await fixture();
  f.mock(() =>
    Response.json({ choices: [{ message: { role: 'assistant', content: 'ok', tool_calls: null } }] }),
  );
  expect((await f.complete()).message).toMatchObject({ content: 'ok', tool_calls: undefined });
  expect(f.calls.map((call) => call.body.model)).toEqual(['primary']);
  f.calls.length = 0;
  f.mock(({ body }) =>
    body.model === 'primary'
      ? Response.json({ choices: [{ message: { role: 'assistant', content: 'ok', tool_calls: [null] } }] })
      : success(),
  );
  expect((await f.complete()).billing?.model).toBe('backup');
  expect(f.calls.map((call) => call.body.model)).toEqual(['primary', 'backup']);
});

test('fallback exhaustion distinguishes a configured duplicate from a second actual request', async () => {
  const f = await fixture({
    defaults: { modelSelection: { fallbacks: [{ providerId: '', model: 'primary' }] } },
  });
  f.mock(() => new Response('', { status: 401 }));
  await expect(f.complete({ chatKey: 'group:1', runId: 'fixture' })).rejects.toThrow('HTTP 401');
  expect(f.calls.map((call) => call.body.model)).toEqual(['primary']);
  expect(f.events.filter((entry) => entry.kind === 'model.retry').map((entry) => entry.data)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ category: 'duplicate_candidate', model: 'primary' }),
      expect.objectContaining({
        category: 'fallback_exhausted',
        configuredCandidates: 2,
        requestedCandidates: 1,
        skippedDuplicates: 1,
      }),
    ]),
  );
});

test('truncation escalation is consumed once across rounds and respects remaining output', async () => {
  const f = await fixture();
  const budget = { remainingAttempts: 4, remainingOutputTokens: 3072 };
  const truncationRetry = { maxTokens: 4096, available: true };
  f.mock(() =>
    f.calls.length === 2 || f.calls.at(-1)?.body.model === 'backup'
      ? finishResponse()
      : finishResponse(undefined, { finish_reason: 'length' }),
  );
  const complete = () =>
    f.runtime.use(modelService).complete([], finishTools, new AbortController().signal, {
      chatKey: 'group:1',
      purpose: 'memory',
      maxTokens: 2048,
      budget,
      truncationRetry,
      validateResponse: validateFinish,
    });
  expect((await complete()).billing?.model).toBe('primary');
  expect((await complete()).billing?.model).toBe('backup');
  expect(f.calls.map(({ body }) => [body.model, body.max_tokens])).toEqual([
    ['primary', 2048],
    ['primary', 2972],
    ['primary', 2048],
    ['backup', 2048],
  ]);
  expect(budget).toEqual({ remainingAttempts: 0, remainingOutputTokens: 2672 });
});

test('truncation does not escalate with too little extra output budget', async () => {
  const f = await fixture();
  const budget = { remainingAttempts: 2, remainingOutputTokens: 2600 };
  const truncationRetry = { maxTokens: 4096, available: true };
  f.mock(({ body }) =>
    body.model === 'primary' ? finishResponse(undefined, { finish_reason: 'length' }) : finishResponse(),
  );
  await f.runtime.use(modelService).complete([], finishTools, new AbortController().signal, {
    chatKey: 'group:1',
    purpose: 'memory',
    maxTokens: 2048,
    budget,
    truncationRetry,
    validateResponse: validateFinish,
  });
  expect(f.calls.map(({ body }) => [body.model, body.max_tokens])).toEqual([
    ['primary', 2048],
    ['backup', 2048],
  ]);
  expect(truncationRetry.available).toBe(true);
});

test.each(['invalid_json', 'invalid_tool_arguments', 'truncated_output'] as const)(
  'HTTP 200 %s switches channel before tools and reports every charged response',
  async (issue) => {
    const f = await fixture(),
      reports: ModelUsageReport[] = [];
    f.mock(({ body }) =>
      body.model === 'primary'
        ? issue === 'invalid_json'
          ? finishResponse('{broken')
          : issue === 'invalid_tool_arguments'
            ? finishResponse('{"summary":7}')
            : finishResponse(undefined, { finish_reason: 'length' })
        : finishResponse(),
    );
    const result = await f.runtime
      .use(modelService)
      .complete([{ role: 'user', content: 'fixture' }], finishTools, new AbortController().signal, {
        chatKey: 'group:1',
        runId: 'fixture',
        purpose: 'memory',
        maxTokens: 1024,
        validateResponse: validateFinish,
        onUsage: (r) => reports.push(r),
        budget: { remainingAttempts: 8, remainingOutputTokens: 8192 },
      });
    expect(result.billing?.model).toBe('backup');
    expect(f.calls.map((c) => c.body.model)).toEqual(['primary', 'backup']);
    expect(f.calls[1]!.body.messages).toEqual([{ role: 'user', content: 'fixture' }]);
    expect(reports.map((r) => r.billing?.model)).toEqual(['primary', 'backup']);
    expect(reports.reduce((n, r) => n + r.usage.output, 0)).toBe(200);
    expect(
      f.events.filter((e) => e.title === '模型渠道失败，检查备用渠道').map((e) => e.data),
    ).toContainEqual(
      expect.objectContaining({
        category: 'response_protocol',
        protocolIssue: issue,
        hasNextConfigured: true,
      }),
    );
  },
);

test('all protocol candidates failing still report usage and never retry the same candidate', async () => {
  const f = await fixture(),
    reports: ModelUsageReport[] = [];
  f.mock(() => finishResponse('{broken'));
  await expect(
    f.runtime.use(modelService).complete([], finishTools, new AbortController().signal, {
      chatKey: 'group:1',
      purpose: 'memory',
      validateResponse: validateFinish,
      onUsage: (r) => reports.push(r),
    }),
  ).rejects.toThrow('invalid_json');
  expect(f.calls.map((c) => c.body.model)).toEqual(['primary', 'backup']);
  expect(reports).toHaveLength(2);
});

test('shared output/attempt budget caps the fallback request and survives rounds', async () => {
  const f = await fixture(),
    budget = { remainingAttempts: 2, remainingOutputTokens: 1500 };
  f.mock(({ body }) =>
    Response.json({
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'f',
                type: 'function',
                function: {
                  name: 'memory_finish',
                  arguments: body.model === 'primary' ? '{broken' : '{"summary":"done"}',
                },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: body.model === 'primary' ? 800 : 500 },
    }),
  );
  await f.runtime.use(modelService).complete([], finishTools, new AbortController().signal, {
    chatKey: 'group:1',
    purpose: 'memory',
    maxTokens: 1024,
    budget,
    validateResponse: validateFinish,
  });
  expect(f.calls.map((c) => c.body.max_tokens)).toEqual([1024, 700]);
  expect(budget).toEqual({ remainingAttempts: 0, remainingOutputTokens: 200 });
  await expect(
    f.runtime.use(modelService).complete([], finishTools, new AbortController().signal, {
      chatKey: 'group:1',
      purpose: 'memory',
      budget,
      validateResponse: validateFinish,
    }),
  ).rejects.toThrow('预算');
  expect(f.calls).toHaveLength(2);
});

test('malformed response envelopes retain their usage; middleware cannot hide raw length termination', async () => {
  const f = await fixture({}, middleware({ response: async (r) => ({ ...r, finishReason: 'tool_calls' }) })),
    reports: ModelUsageReport[] = [];
  f.mock(({ body }) =>
    body.model === 'primary'
      ? Response.json({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 50 } })
      : finishResponse(),
  );
  await f.runtime.use(modelService).complete([], finishTools, new AbortController().signal, {
    chatKey: 'group:1',
    purpose: 'memory',
    validateResponse: validateFinish,
    onUsage: (r) => reports.push(r),
  });
  expect(reports.map((r) => r.usage.output)).toEqual([50, 100]);
  f.calls.length = 0;
  f.mock(({ body }) =>
    body.model === 'primary' ? finishResponse(undefined, { finish_reason: 'length' }) : finishResponse(),
  );
  expect(
    (
      await f.runtime.use(modelService).complete([], finishTools, new AbortController().signal, {
        chatKey: 'group:1',
        validateResponse: validateFinish,
      })
    ).billing?.model,
  ).toBe('backup');
});

test('usage observer exceptions do not create extra paid attempts', async () => {
  const f = await fixture();
  f.mock(() => success());
  await f.complete({
    chatKey: 'group:1',
    onUsage: () => {
      throw Error('observer fixture');
    },
  });
  expect(f.calls).toHaveLength(1);
});

test('protocol rejection is skipped in subsequent rounds of this task and resets for another task', async () => {
  const f = await fixture(),
    recovery = { rejectedCandidates: new Set<string>() };
  f.mock(({ body }) => (body.model === 'primary' ? finishResponse('{broken') : finishResponse()));
  const complete = (state?: typeof recovery) =>
    f.runtime.use(modelService).complete([], finishTools, new AbortController().signal, {
      chatKey: 'group:1',
      purpose: 'memory',
      validateResponse: validateFinish,
      recovery: state,
    });
  await complete(recovery);
  await complete(recovery);
  expect(f.calls.map((c) => c.body.model)).toEqual(['primary', 'backup', 'backup']);
  await complete({ rejectedCandidates: new Set() });
  expect(f.calls.map((c) => c.body.model)).toEqual(['primary', 'backup', 'backup', 'primary', 'backup']);
});

test('an explicit shared budget also caps non-memory requests', async () => {
  const f = await fixture();
  f.mock(() => success());
  await f.complete({
    chatKey: 'group:1',
    maxTokens: 20000,
    budget: { remainingAttempts: 1, remainingOutputTokens: 500 },
  });
  expect(f.calls[0]!.body.max_tokens).toBe(500);
});

test('mid-tool fallback reconstructs messages after middleware and preserves reasoning and tool results', async () => {
  const f = await fixture(
    {},
    middleware({
      request: async (input) => ({
        ...input,
        body: {
          ...input.body,
          messages: (input.body.messages as ModelMessage[]).map((m) => ({
            ...m,
            name: null,
            provider_private: 'never-forward',
          })),
        },
      }),
    }),
  );
  f.mock(({ body }) => {
    for (const message of body.messages as Record<string, unknown>[]) {
      expect(message).not.toHaveProperty('name');
      expect(message).not.toHaveProperty('provider_private');
    }
    return body.model === 'primary' ? new Response('', { status: 503 }) : success();
  });
  const messages: ModelMessage[] = [
    { role: 'user', content: 'synthetic fixture' },
    {
      role: 'assistant',
      content: '',
      reasoning_content: 'fixture reasoning',
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'memory_inspect', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call-1', content: '{"records":[]}' },
  ];
  const result = await f.runtime
    .use(modelService)
    .complete(messages, [], new AbortController().signal, { chatKey: 'group:1', purpose: 'memory' });
  expect(result.billing?.model).toBe('backup');
  expect(f.calls).toHaveLength(2);
  expect(f.calls[1]!.body.messages).toEqual(messages);
});

test('upstream optional fields are not returned as replayable response properties', async () => {
  const f = await fixture();
  f.mock(() =>
    Response.json({
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'ok',
            name: null,
            provider_private: 'fixture',
            reasoning_content: 'keep',
          },
        },
      ],
    }),
  );
  expect((await f.complete()).message).toEqual({
    role: 'assistant',
    content: 'ok',
    reasoning_content: 'keep',
  });
  expect(
    failureMetadata(
      JSON.stringify({
        error: { code: 'invalid_request_error', param: 'messages[2].name', message: 'fixture-key' },
      }),
      new Headers({ 'x-request-id': 'req_fixture' }),
    ),
  ).toEqual({ errorCode: 'invalid_request_error', errorParam: 'messages[2].name', requestId: 'req_fixture' });
  expect(
    failureMetadata(
      JSON.stringify({ error: { code: 'fixture-key', param: 'fixture-key', message: 'secret' } }),
      new Headers({ 'x-request-id': 'Bearer fixture-key' }),
    ),
  ).toEqual({});
});

test('manual defaults use configured fallbacks even without options; auxiliary calls share routing', async () => {
  const f = await fixture();
  f.mock(({ body }) => (body.model === 'primary' ? new Response('', { status: 503 }) : success()));
  expect((await f.complete()).billing).toMatchObject({ providerId: 'backup', model: 'backup' });
  await f.complete({ chatKey: 'group:1', purpose: 'auxiliary' });
  expect(f.calls.map((call) => call.body.model)).toEqual(['primary', 'backup', 'primary', 'backup']);
});

test('legacy empty snapshots inherit changing defaults, explicit chains and disabled overrides persist', async () => {
  const f = await fixture({
    profiles: {
      'group:1': { modelSelection: { fallbacks: [] } },
      'group:2': { modelSelection: { fallbacks: [{ providerId: 'memory', model: 'legacy' }] } },
      'group:3': { modelSelection: { fallbackMode: 'override', fallbacks: [] } },
    },
  });
  expect(f.config.get().profiles['group:1']!.modelSelection.fallbackMode).toBe('inherit');
  expect(f.config.get().profiles['group:2']!.modelSelection.fallbackMode).toBe('override');
  f.config.patch({
    defaults: { modelSelection: { fallbacks: [{ providerId: 'backup', model: 'updated' }] } },
  });
  f.mock(({ body }) => (body.model === 'primary' ? new Response('', { status: 401 }) : success()));
  await f.complete({ chatKey: 'group:1' });
  await f.complete({ chatKey: 'group:2' });
  await expect(f.complete({ chatKey: 'group:3' })).rejects.toThrow('HTTP 401');
  expect(f.calls.map((call) => call.body.model)).toEqual([
    'primary',
    'updated',
    'primary',
    'legacy',
    'primary',
  ]);
  f.config.saveProfile('group:4', { online: true });
  expect(f.config.get().profiles['group:4']!.modelSelection.fallbackMode).toBe('inherit');
  f.config.saveProfile('group:4', {
    modelSelection: { fallbacks: [{ providerId: 'memory', model: 'custom' }] },
  });
  expect(f.config.effective('group:4').modelSelection.fallbacks[0]!.model).toBe('custom');
  f.config.restoreProfile('group:4', 'model');
  expect(f.config.effective('group:4').modelSelection.fallbacks[0]!.model).toBe('updated');
  f.config.patch({
    profiles: {
      'group:4': { modelSelection: { fallbacks: [{ providerId: 'backup', model: 'api-patch' }] } },
    },
  });
  expect(f.config.effective('group:4').modelSelection.fallbacks[0]!.model).toBe('api-patch');
  // The settings UI saves a full effective snapshot, including the fallback mode.
  f.config.saveProfile('group:5', f.config.effective('group:5'));
  f.config.patch({ defaults: { modelSelection: { fallbacks: [{ providerId: 'backup', model: 'later' }] } } });
  expect(f.config.effective('group:5').modelSelection.fallbacks[0]!.model).toBe('later');
});

test('dedicated memory model inherits, overrides or disables the fallback chain explicitly', async () => {
  const f = await fixture({
    defaults: { memoryModel: { useChatModel: false, providerId: 'memory', model: 'memory-main' } },
  });
  f.mock(({ body }) => (body.model === 'memory-main' ? new Response('', { status: 401 }) : success()));
  await f.complete({ chatKey: 'group:1', purpose: 'memory' });
  f.config.patch({
    defaults: {
      memoryModel: {
        fallbackMode: 'override',
        fallbacks: [{ providerId: 'backup', model: 'memory-backup' }],
      },
    },
  });
  await f.complete({ chatKey: 'group:1', purpose: 'memory' });
  f.config.patch({ defaults: { memoryModel: { fallbacks: [] } } });
  await expect(f.complete({ chatKey: 'group:1', purpose: 'memory' })).rejects.toThrow('HTTP 401');
  expect(f.calls.map((call) => call.body.model)).toEqual([
    'memory-main',
    'backup',
    'memory-main',
    'memory-backup',
    'memory-main',
  ]);
});

test('dedicated manual memory models and explicit fallbacks cannot be replaced by endpoint middleware', async () => {
  const f = await fixture(
    { defaults: { memoryModel: { useChatModel: false, model: 'dedicated' } } },
    middleware({
      request: async (input) =>
        input.context?.endpointOverride
          ? input
          : {
              ...input,
              api: { ...input.api, model: 'legacy-picked' },
              body: { ...input.body, model: 'legacy-picked' },
            },
    }),
  );
  f.mock(({ body }) => (body.model === 'dedicated' ? new Response('', { status: 401 }) : success()));
  await f.complete({ chatKey: 'group:1', purpose: 'memory' });
  expect(f.calls.map((call) => call.body.model)).toEqual(['dedicated', 'backup']);
});

test('429 immediately fails over, respects Retry-After across calls, and skips same-account alternatives', async () => {
  let now = 1700000000000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const retry = vi.fn(async () => ({ model: 'do-not-retry' }));
  const f = await fixture(
    {
      model: { retries: 3 },
      defaults: {
        modelSelection: {
          fallbacks: [
            { providerId: '', model: 'same-account' },
            { providerId: 'backup', model: 'backup' },
          ],
        },
      },
    },
    middleware({ retry }),
  );
  f.mock(({ body }) =>
    body.model === 'primary'
      ? new Response('', { status: 429, headers: { 'retry-after': '60' } })
      : success(),
  );
  await f.complete();
  await f.complete({ chatKey: 'group:2', purpose: 'auxiliary' });
  expect(f.calls.map((call) => call.body.model)).toEqual(['primary', 'backup', 'backup']);
  expect(retry).not.toHaveBeenCalled();
  now += 60001;
  await f.complete();
  expect(f.calls.map((call) => call.body.model)).toEqual([
    'primary',
    'backup',
    'backup',
    'primary',
    'backup',
  ]);
});

test.each([
  ['HTTP date', new Date(1700000000000 + 90000).toUTCString(), 90000],
  ['unbounded seconds', '999999999', 300000],
  ['invalid value', 'invalid', 30000],
  ['zero seconds', '0', 1000],
])('429 cooldown handles %s and remains bounded', async (_name, header, duration) => {
  let now = 1700000000000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture();
  f.mock(({ body }) =>
    body.model === 'primary'
      ? new Response('', { status: 429, headers: { 'retry-after': header } })
      : success(),
  );
  await f.complete();
  now += duration - 1;
  await f.complete();
  expect(f.calls.filter((call) => call.body.model === 'primary')).toHaveLength(1);
  now += 2;
  await f.complete();
  expect(f.calls.filter((call) => call.body.model === 'primary')).toHaveLength(2);
});

test('cooldowns do not block another account using the same endpoint', async () => {
  const f = await fixture({
    providers: [
      {
        id: 'backup',
        name: 'backup',
        baseUrl: 'https://primary.invalid/v1',
        apiKey: 'different-fixture-key',
      },
    ],
  });
  f.mock(({ body }) => (body.model === 'primary' ? new Response('', { status: 429 }) : success()));
  await f.complete();
  await f.complete();
  expect(f.calls.map((call) => call.body.model)).toEqual(['primary', 'backup', 'backup']);
});

test('caller abort never triggers fallback; candidate timeout can use the fallback', async () => {
  const f = await fixture({ model: { timeoutMs: 100 } });
  const controller = new AbortController();
  f.mock(() => {
    controller.abort(new Error('caller cancelled'));
    throw new Error('request interrupted');
  });
  await expect(f.complete(undefined, controller.signal)).rejects.toThrow('caller cancelled');
  expect(f.calls).toHaveLength(1);
  f.calls.length = 0;
  f.mock(({ body, signal }) =>
    body.model === 'primary'
      ? new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
      : success(),
  );
  await f.complete();
  expect(f.calls.map((call) => call.body.model)).toEqual(['primary', 'backup']);
});

test('explicit auxiliary endpoint overrides remain isolated and duplicate candidates are skipped', async () => {
  const f = await fixture({
    defaults: {
      modelSelection: {
        fallbacks: [
          { providerId: '', model: 'primary' },
          { providerId: 'backup', model: 'backup' },
        ],
      },
    },
  });
  f.mock(({ body }) => (body.model !== 'backup' ? new Response('', { status: 401 }) : success()));
  await expect(
    f.complete({ chatKey: 'group:1', purpose: 'auxiliary', overrides: { model: 'override' } }),
  ).rejects.toThrow('HTTP 401');
  expect(f.calls.map((call) => call.body.model)).toEqual(['override']);
  f.calls.length = 0;
  await f.complete();
  expect(f.calls.map((call) => call.body.model)).toEqual(['primary', 'backup']);
});

test('memory output budget is bounded through middleware retry advice; chat budgets are preserved', async () => {
  const f = await fixture(
    {},
    middleware({ retry: async (input) => ({ ...input.body, max_tokens: 1000000 }) }),
  );
  f.mock(() => success());
  await f.complete({ chatKey: 'group:1', purpose: 'memory' });
  await f.complete({ chatKey: 'group:1', purpose: 'memory', maxTokens: 999999 });
  await f.complete({ chatKey: 'group:1', maxTokens: 20000 });
  expect(f.calls.map((call) => call.body.max_tokens)).toEqual([4096, 8192, 20000]);
  f.calls.length = 0;
  f.mock(() => (f.calls.length === 1 ? new Response('', { status: 400 }) : success()));
  await f.complete({ chatKey: 'group:1', purpose: 'memory', maxTokens: 1024 });
  expect(f.calls.map((call) => call.body.max_tokens)).toEqual([1024, 1024]);
});

test('memory media remains excluded after request and retry middleware', async () => {
  const media = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'verified text' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,fixture' } },
        { type: 'video_url', video_url: { url: 'https://video.invalid/fixture' } },
      ],
    },
  ];
  const request = vi.fn(async (input: Parameters<ModelMiddleware['request']>[0]) => ({
    ...input,
    body: { ...input.body, messages: media },
  }));
  const f = await fixture(
    {},
    middleware({ request, retry: async (input) => ({ ...input.body, messages: media }) }),
  );
  f.mock(() => (f.calls.length === 1 ? new Response('', { status: 400 }) : success()));
  await f.complete({ chatKey: 'group:1', purpose: 'memory' });
  expect(request.mock.calls[0]![0].context?.purpose).toBe('memory');
  expect(f.calls.map((call) => call.body.messages)).toEqual([
    [{ role: 'user', content: 'verified text' }],
    [{ role: 'user', content: 'verified text' }],
  ]);
});

test('deduplication uses the actual middleware endpoint, preserving a distinct manual fallback', async () => {
  const f = await fixture(
    { defaults: { modelSelection: { fallbacks: [{ providerId: '', model: 'primary' }] } } },
    middleware({
      request: async (input) =>
        input.context?.endpointOverride
          ? input
          : {
              ...input,
              api: { ...input.api, baseUrl: 'https://legacy-picked.invalid/v1' },
            },
    }),
  );
  f.mock(({ url }) => (url.includes('legacy-picked') ? new Response('', { status: 401 }) : success()));
  await f.complete();
  expect(f.calls.map((call) => call.url)).toEqual([
    'https://legacy-picked.invalid/v1/chat/completions',
    'https://primary.invalid/v1/chat/completions',
  ]);
});

test.each(['request', 'retry', 'response'] as const)(
  'hanging %s middleware is bounded by candidate timeout and permits fallback',
  async (stage) => {
    const f = await fixture(
      { model: { timeoutMs: 100 } },
      middleware({
        request: async (input) =>
          stage === 'request' && input.api.model === 'primary' ? new Promise(() => {}) : input,
        retry: async (input) =>
          stage === 'retry' && input.api.model === 'primary' ? new Promise(() => {}) : undefined,
        response: async (result, _usage, input) =>
          stage === 'response' && input.api.model === 'primary' ? new Promise(() => {}) : result,
      }),
    );
    f.mock(({ body }) =>
      stage === 'retry' && body.model === 'primary' ? new Response('', { status: 401 }) : success(),
    );
    expect((await f.complete()).billing?.model).toBe('backup');
    expect(f.calls.map((call) => call.body.model)).toEqual(
      stage === 'request' ? ['backup'] : ['primary', 'backup'],
    );
  },
);

test('caller cancellation interrupts legacy middleware and its late result cannot send a request', async () => {
  let finish!: (input: Parameters<ModelMiddleware['request']>[0]) => void;
  let input!: Parameters<ModelMiddleware['request']>[0];
  const f = await fixture(
    {},
    middleware({
      request: (value) => {
        input = value;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    }),
  );
  f.mock(() => success());
  const controller = new AbortController();
  const pending = f.complete(undefined, controller.signal);
  const rejection = expect(pending).rejects.toThrow('cancel while middleware is pending');
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  controller.abort(new Error('cancel while middleware is pending'));
  await rejection;
  finish(input);
  await Promise.resolve();
  expect(f.calls).toHaveLength(0);
});

test('plugin shutdown aborts hanging middleware without invoking fallback', async () => {
  const request = vi.fn(async () => new Promise<Parameters<ModelMiddleware['request']>[0]>(() => {}));
  const f = await fixture({}, middleware({ request }));
  f.mock(() => success());
  const pending = f.complete();
  const rejection = expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  await f.runtime.stop();
  await rejection;
  expect(request).toHaveBeenCalledOnce();
  expect(f.calls).toHaveLength(0);
});
