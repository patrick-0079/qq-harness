import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import sharp from 'sharp';
import net from 'node:net';
import type { PluginContext } from '@qq-harness/plugin-sdk';
import { ConsoleConnection } from '../plugins/image-generation/src/console.js';
import { createApplication } from '../apps/server/src/app.js';
import {
  configService,
  imageGenerationService,
  toolService,
  adapterService,
  storageService,
  conversationService,
  modelService,
  mediaService,
  type ToolContext,
} from '@qq-harness/domain';
import { ImageGenerationBridge } from '../plugins/image-generation/src/bridge.js';
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
  vi.restoreAllMocks();
});

test('image-to-image transfers current-chat bytes; Console crops an explicit conflicting direction before upload', async () => {
  const upload = vi.fn(async (bytes: Buffer) => {
    const meta = await sharp(bytes).metadata();
    expect(meta.width).toBe(768);
    expect(meta.height).toBe(1024);
    return 'https://fixture.invalid/uploaded.png';
  });
  const submit = vi.fn(async (_task: unknown) => 'mock-edit');
  const f = await fixture({
    providerFactory: () => ({ upload, submit, query: async () => ({ generateStatus: 6, pointsCost: 0 }) }),
  });
  f.enable();
  const bytes = await sharp({ create: { width: 12, height: 8, channels: 3, background: 'green' } })
    .png()
    .toBuffer();
  const source = f.runtime.use(storageService).append({
    id: 'source',
    chatKey: 'group:1',
    senderId: '11',
    senderName: '',
    text: '[图片]',
    atMe: false,
    timestamp: Date.now(),
    metadata: { segments: [{ type: 'image', data: { file: 'base64://' + bytes.toString('base64') } }] },
  });
  vi.spyOn(f.runtime.use(storageService), 'messages').mockImplementation(() => {
    throw Error('Reference lookup must not hydrate full chat history');
  });
  vi.spyOn(f.runtime.use(mediaService), 'image').mockResolvedValue({ bytes, mime: 'image/png' });
  const r = await f.run('group:1', (c) =>
    f.bridge.generate(c, { prompt: 'edit cat', aspect: 'portrait', messageId: source.id, imageIndex: 0 }),
  );
  expect(r.status).toBe('completed');
  await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(upload).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0]![0]).toMatchObject({
    input: { body: { generateParams: { sourceImage: 'https://fixture.invalid/uploaded.png', imgCount: 1 } } },
  });
});

test('message references preserve oldest source/local ID matching and deny foreign or blocked senders without hydrating chat history', async () => {
  const upload = vi.fn(async (_bytes: Buffer) => 'https://fixture.invalid/reference.png');
  const f = await fixture({
    providerFactory: () => ({
      upload,
      submit: async () => 'fixture-' + randomUUID(),
      query: async () => ({ generateStatus: 6, pointsCost: 0 }),
    }),
  });
  f.enable();
  const store = f.runtime.use(storageService),
    media = f.runtime.use(mediaService);
  const append = (id: string, chatKey = 'group:1') =>
    store.append({
      id,
      chatKey,
      senderId: '11',
      senderName: 'fixture',
      text: '[图片]',
      timestamp: Date.now(),
      atMe: false,
      metadata: { segments: [{ type: 'image', data: { url: 'https://fixture.invalid/source.png' } }] },
    });
  const source = append('2');
  append('other');
  append('foreign-source', 'group:2');
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'green' } })
    .png()
    .toBuffer();
  const image = vi.spyOn(media, 'image').mockResolvedValue({ bytes, mime: 'image/png' });
  const full = vi.spyOn(store, 'messages').mockImplementation(() => {
    throw Error('full history forbidden');
  });
  for (const messageId of ['2', String(source.localId)]) {
    const result = await f.run('group:1', (c) =>
      f.bridge.generate(c, { prompt: 'edit', messageId, imageIndex: 0 }),
    );
    expect(result.status).toBe('completed');
    expect(image.mock.calls.at(-1)?.slice(0, 3)).toEqual(['group:1', source.localId, 0]);
  }
  const before = upload.mock.calls.length;
  const foreign = await f.run('group:1', (c) =>
    f.bridge.generate(c, { prompt: 'edit', messageId: 'foreign-source', imageIndex: 0 }),
  );
  expect(foreign.status).toBe('failed');
  expect(foreign.error).toContain('当前会话没有该参考图片消息');
  f.config.patch({ deniedUsers: ['11'] });
  const blocked = await f.run('group:1', (c) =>
    f.bridge.generate(c, { prompt: 'edit', messageId: '2', imageIndex: 0 }),
  );
  expect(blocked.status).toBe('failed');
  expect(blocked.error).toContain('未获准入');
  expect(upload).toHaveBeenCalledTimes(before);
  expect(full).not.toHaveBeenCalled();
});

test('persona reference is scoped, optional for ordinary images, and supplied as original bytes for a self portrait', async () => {
  const submit = vi.fn(async (_task: unknown) => 'persona-' + randomUUID());
  const upload = vi.fn(async (_bytes: Buffer) => 'https://fixture.invalid/persona.png');
  const f = await fixture({
    providerFactory: () => ({ upload, submit, query: async () => ({ generateStatus: 6, pointsCost: 0 }) }),
  });
  f.enable();
  f.enable('group:2');
  const bytes = await sharp({ create: { width: 32, height: 48, channels: 3, background: 'purple' } })
    .png()
    .toBuffer();
  const uploaded = await f.app.request('/api/image-assets/group%3A1', {
    method: 'POST',
    body: new Uint8Array(bytes),
  });
  expect(uploaded.status).toBe(201);
  const asset = await uploaded.json();
  const saved = await f.app.request('/api/image-generation/chat/group%3A1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      personaImage: { assetId: asset.id, instruction: 'Use this persona only for my own appearance.' },
    }),
  });
  expect(saved.status).toBe(200);
  expect((await saved.json()).personaImage.assetId).toBe(asset.id);
  expect(await f.bridge.context(true, true, 'group:1')).toContain(
    'Use this persona only for my own appearance.',
  );
  expect(await f.bridge.context(true, true, 'group:2')).not.toContain(asset.id);
  expect(await f.bridge.context(false, true, 'group:1')).not.toContain(asset.id);
  const foreign = await f.app.request('/api/image-generation/chat/group%3A2', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaImage: { assetId: asset.id } }),
  });
  expect(foreign.status).toBe(409);
  expect(f.config.effective('group:2').imageGeneration.personaImage).toBeNull();
  const ordinary = await f.run('group:1', (c) =>
    f.bridge.generate(c, { prompt: 'A green tree', imageIndex: 0 }),
  );
  expect(ordinary.status).toBe('completed');
  await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(upload).not.toHaveBeenCalled();
  expect(submit.mock.calls[0]![0]).toMatchObject({
    input: { submitPath: '/api/generate/webui/text2img/ultra' },
  });
  const portrait = await f.run('group:1', (c) =>
    f.bridge.generate(c, {
      prompt: 'The same character is drinking tea',
      usePersonaImage: true,
      imageIndex: 0,
    }),
  );
  expect(portrait.status).toBe('completed');
  await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1), { timeout: 7000 });
  expect(Buffer.from(upload.mock.calls[0]![0]).equals(bytes)).toBe(true);
  await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1]![0]).toMatchObject({
    input: { submitPath: '/api/generate/webui/img2img/ultra' },
  });
  f.config.saveProfile('group:1', { imageGeneration: { enabled: false } });
  expect(await f.bridge.context(true, true, 'group:1')).toBe('');
}, 15000);

test('Agent receives editable persona guidance and opts in to the configured reference for a self image', async () => {
  const submit = vi.fn(async () => 'agent-persona');
  const f = await fixture({
    providerFactory: () => ({
      upload: async () => 'https://fixture.invalid/self.png',
      submit,
      query: async () => ({ generateStatus: 6, pointsCost: 0 }),
    }),
  });
  f.enable();
  const bytes = await sharp({ create: { width: 12, height: 8, channels: 3, background: 'green' } })
    .png()
    .toBuffer();
  const asset = await f.runtime
    .use(mediaService)
    .saveImage('group:1', { bytes, mime: 'image/png' }, { kind: 'upload', key: 'persona' });
  f.config.saveProfile('group:1', {
    imageGeneration: {
      personaImage: { assetId: asset.id, instruction: 'Self images use usePersonaImage=true.' },
    },
  });
  let round = 0;
  vi.spyOn(f.runtime.use(modelService), 'complete').mockImplementation(async (messages, tools) => {
    expect(JSON.stringify(messages.filter((m) => m.role === 'system'))).toContain(
      'Self images use usePersonaImage=true.',
    );
    expect(
      tools.find((t) => t.function.name === 'generate_image')!.function.parameters.properties,
    ).toHaveProperty('usePersonaImage');
    return {
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'persona-call-' + round,
            type: 'function',
            function:
              round++ === 0
                ? {
                    name: 'generate_image',
                    arguments: JSON.stringify({
                      prompt: 'The reference character is reading a book',
                      usePersonaImage: true,
                    }),
                  }
                : { name: 'finish', arguments: JSON.stringify({ mode: 'spoken' }) },
          },
        ],
      },
      usage: { input: 1, output: 1 },
    };
  });
  const id = f.runtime.use(conversationService).force('group:1', '画一张你在看书的照片');
  expect((await f.runtime.wait(id)).status).toBe('completed');
  await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  f.config.saveProfile('group:1', {
    imageGeneration: { personaImage: { assetId: asset.id, instruction: '' } },
  });
  expect(await f.bridge.context(true, true, 'group:1')).not.toContain(asset.id);
});

test('persona opt-in cannot silently fall back when missing or read another chat, and remains subject to the session switch', async () => {
  const f = await fixture();
  f.enable();
  const first = await f.run('group:1', (c) =>
    f.bridge.generate(c, { prompt: 'self image', usePersonaImage: true, imageIndex: 0 }),
  );
  expect(first.status).toBe('failed');
  expect(first.error).toContain('尚未配置');
  const bytes = await sharp({ create: { width: 12, height: 8, channels: 3, background: 'green' } })
    .png()
    .toBuffer();
  const other = await f.runtime
    .use(mediaService)
    .saveImage('group:2', { bytes, mime: 'image/png' }, { kind: 'upload', key: 'foreign' });
  // A generic settings write must not turn an asset ID into cross-chat authority.
  f.config.saveProfile('group:1', { imageGeneration: { personaImage: { assetId: other.id } } });
  const foreign = await f.run('group:1', (c) =>
    f.bridge.generate(c, { prompt: 'self image', usePersonaImage: true, imageIndex: 0 }),
  );
  expect(foreign.status).toBe('failed');
  expect(foreign.error).toContain('当前会话没有');
  expect((await f.bridge.refresh('group:1')).tasks).toHaveLength(0);
  const disabled = await f.app.request('/api/image-generation/chat/group%3A1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  expect(disabled.status).toBe(200);
  expect(
    (
      await f.run('group:1', (c) =>
        f.bridge.generate(c, { prompt: 'self image', usePersonaImage: true, imageIndex: 0 }),
      )
    ).status,
  ).toBe('failed');
  expect(() =>
    f.config.patch({ defaults: { imageGeneration: { personaImage: { assetId: other.id } } } }),
  ).toThrow('具体会话');
});

test('persona combines with explicit references without changing the first image or duplicating the persona', async () => {
  const f = await fixture();
  f.enable();
  await f.bridge.connection.request(
    '/api/generation/settings',
    { imageModel: 'gpt-image-2-2026-04-21' },
    'PATCH',
  );
  await f.bridge.connection.request('/api/settings', { paused: true }, 'PATCH');
  const media = f.runtime.use(mediaService);
  const save = async (key: string, background: string) => {
    const bytes = await sharp({ create: { width: 12, height: 8, channels: 3, background } })
      .png()
      .toBuffer();
    return {
      ...(await media.saveImage('group:1', { bytes, mime: 'image/png' }, { kind: 'upload', key })),
      bytes,
    };
  };
  const persona = await save('persona', 'purple'),
    scene = await save('scene', 'green');
  f.config.saveProfile('group:1', { imageGeneration: { personaImage: { assetId: persona.id } } });
  const original = f.bridge.connection.request.bind(f.bridge.connection);
  const bodies: any[] = [];
  vi.spyOn(f.bridge.connection, 'request').mockImplementation(async (endpoint, body, method) => {
    if (endpoint === '/api/generation/tasks') bodies.push(body);
    return original(endpoint, body, method);
  });
  await f.run('group:1', (c) =>
    f.bridge.generate(c, {
      prompt: 'character in this scene',
      assetId: scene.id,
      usePersonaImage: true,
      imageIndex: 0,
    }),
  );
  expect(bodies[0].reference).toBeUndefined();
  expect(bodies[0].references).toEqual([scene.bytes.toString('base64'), persona.bytes.toString('base64')]);
  expect(bodies[0]).not.toHaveProperty('model');
  await f.run('group:1', (c) =>
    f.bridge.generate(c, {
      prompt: 'same character',
      references: [{ assetId: persona.id }],
      usePersonaImage: true,
      imageIndex: 0,
    }),
  );
  expect(bodies[1].references).toEqual([persona.bytes.toString('base64')]);
  const overflow = await f.run('group:1', (c) =>
    f.bridge.generate(c, {
      prompt: 'too many references',
      references: Array.from({ length: 16 }, () => ({ assetId: scene.id })),
      usePersonaImage: true,
      imageIndex: 0,
    }),
  );
  expect(overflow.status).toBe('failed');
  expect(overflow.error).toContain('最多支持16张');
  expect(bodies).toHaveLength(2);
});

test('lost acceptance response is reconciled by request ID without a second task POST', async () => {
  const submit = vi.fn(async () => 'mock-remote');
  const f = await fixture({
    providerFactory: () => ({ submit, query: async () => ({ generateStatus: 6, pointsCost: 0 }) }),
  });
  f.enable();
  const original = f.bridge.connection.request.bind(f.bridge.connection);
  let posts = 0;
  vi.spyOn(f.bridge.connection, 'request').mockImplementation(async (endpoint, body, method) => {
    const value = await original(endpoint, body, method);
    if (endpoint === '/api/generation/tasks') {
      posts++;
      throw Error('response dropped');
    }
    return value;
  });
  const r = await f.run('group:1', async (c) => {
    const a = await f.bridge.generate(c, { prompt: 'cat', imageIndex: 0 });
    expect(a.taskId).toBeTruthy();
    expect(await f.bridge.generate(c, { prompt: 'cat', imageIndex: 0 })).toMatchObject({ taskId: a.taskId });
    return a;
  });
  expect(r.status).toBe('completed');
  expect(posts).toBe(1);
  expect(submit).toHaveBeenCalledTimes(1);
});

test('global disable removes tools even after a scoped status has been cached', async () => {
  const f = await fixture();
  f.enable();
  await f.bridge.refresh('group:1');
  await f.bridge.configure({ enabled: false });
  await f.bridge.refresh();
  expect(
    f.runtime
      .use(toolService)
      .list('group:1')
      .some((t) => t.function.name === 'generate_image'),
  ).toBe(false);
  const result = await f.runtime.points.transform('messages.before', {
    chatKey: 'group:1',
    messages: [{ role: 'system', content: 'persona' }],
  });
  expect(JSON.stringify(result)).not.toContain('【当前会话 AI生图能力】');
});

test('real Console failure polling trips the local threshold and optionally sends a generic operations alert', async () => {
  const f = await fixture({
    providerFactory: () => ({
      submit: async () => randomUUID(),
      query: async () => ({ generateStatus: 6, pointsCost: 0 }),
    }),
  });
  f.enable();
  f.config.patch({ operations: { alerts: { enabled: true, ownerId: '11111' } } });
  await f.bridge.configure({ failureThreshold: 2 });
  await f.run('group:1', (c) =>
    f.bridge.generate(c, { prompt: 'mock failed batch', count: 2, imageIndex: 0 }),
  );
  await vi.waitFor(() => expect(f.config.get().systemPresence?.state).toBe('offline'), { timeout: 10000 });
  await vi.waitFor(() =>
    expect(
      f.runtime
        .use(adapterService)
        .sent?.some((s) => s.chatKey === 'private:11111' && s.text.includes('AI生图连续失败')),
    ).toBe(true),
  );
}, 15000);

test('QQ cannot choose a model: schema and direct calls reject overrides before reserving quota', async () => {
  const f = await fixture();
  f.enable();
  const tool = f.runtime
    .use(toolService)
    .list('group:1')
    .find((t) => t.function.name === 'generate_image')!;
  expect(tool.function.parameters.properties as Record<string, unknown>).not.toHaveProperty('model');
  await f.bridge.connection.request(
    '/api/generation/settings',
    { textModel: 'qwen-image', imageModel: 'libedit-v2' },
    'PATCH',
  );
  await f.bridge.connection.request('/api/settings', { paused: true }, 'PATCH');
  await f.run('group:1', async (c) => {
    const override = { prompt: 'test', model: 'kontext-pro', imageIndex: 0 };
    await expect(f.bridge.generate(c, override)).rejects.toThrow();
    const error = await f.runtime.use(toolService).execute(c, 'generate_image', JSON.stringify(override));
    expect(error).toMatchObject({ isError: true });
    expect((await f.bridge.refresh('group:1')).tasks).toHaveLength(0);
    return f.bridge.generate(c, { prompt: 'use configured model', imageIndex: 0 });
  });
  const status = await f.bridge.refresh('group:1');
  expect(status.tasks).toHaveLength(1);
  expect(status.tasks[0]?.model).toBe('qwen-image');
  const remote = await f.bridge.connection.request('/api/tasks/' + status.tasks[0]!.id);
  expect(remote.input.body.model).toBeUndefined();
});

test('owned Console starts hidden and exits gracefully; reused external instance survives bridge unload', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-console-bridge-'));
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const controller = new AbortController();
  const ctx = {
    signal: controller.signal,
    assertActive() {
      if (controller.signal.aborted) throw Error('stopped');
    },
  } as unknown as PluginContext;
  const settings = () => ({ directory: '', dataDirectory: dataDir, port, autoStart: true });
  const owner = new ConsoleConnection(ctx, dataDir, settings, {}),
    reuse = new ConsoleConnection(ctx, dataDir, settings, {});
  cleanup.push(async () => {
    await reuse.close();
    await owner.close();
    controller.abort();
    const target = fs.realpathSync(dataDir);
    if (
      path.dirname(target) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(target).startsWith('qq-console-bridge-')
    )
      throw Error('临时目录越界');
    fs.rmSync(target, { recursive: true, force: true });
  });
  await owner.start();
  await reuse.start();
  expect(owner.status().owned).toBe(true);
  expect(reuse.status().owned).toBe(false);
  await reuse.close();
  expect((await owner.request('/api/health')).ok).toBe(true);
  await owner.close();
  await expect(fetch(owner.baseUrl + '/api/health')).rejects.toThrow();
});
const q = { windowMinutes: 60, maxImages: 3 };
async function fixture(options: Record<string, unknown> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-console-bridge-'));
  const app = await createApplication({
    dataDir,
    v2Managers: false,
    extensionHotReload: false,
    imageGeneration: { managerOptions: options },
    initialConfig: { acceptAllSessions: true, send: { minIntervalMs: 0, dedupeMs: 0 } },
  });
  cleanup.push(async () => {
    await app.stop();
    const target = fs.realpathSync(dataDir);
    if (
      path.dirname(target) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(target).startsWith('qq-console-bridge-')
    )
      throw Error('临时目录越界');
    fs.rmSync(target, { recursive: true, force: true });
  });
  const config = app.runtime.use(configService),
    bridge = app.runtime.use(imageGenerationService) as ImageGenerationBridge;
  await bridge.initialize();
  await bridge.connection.request(
    '/api/settings',
    { accessKey: 'fixture-ak', secretKey: 'fixture-sk' },
    'PATCH',
  );
  await bridge.configure({ enabled: true, quota: q, chatQuota: q });
  const enable = (chat = 'group:1') => config.saveProfile(chat, { imageGeneration: { enabled: true } });
  let serial = 0;
  const run = async (chat: string, fn: (c: ToolContext) => Promise<unknown>) => {
    const id = 'bridge-fixture-' + serial++;
    app.runtime.install({
      id,
      setup(ctx) {
        ctx.mode({
          id,
          input: z.object({}),
          execute: async (run) =>
            fn({ run, chatKey: chat, settings: config.effective(chat), sent: 0, trace() {} }),
        });
      },
    });
    await app.runtime.start();
    const record = app.runtime.submit({ mode: id, partitionKey: chat, input: {}, timeoutMs: 10000 });
    return app.runtime.wait(record.id);
  };
  return { ...app, config, bridge, enable, run };
}
test('并发提交同一运行的同一生图请求只创建一个绑定并预占一次额度', async () => {
  const f = await fixture();
  f.enable();
  await f.bridge.connection.request('/api/settings', { paused: true }, 'PATCH');
  const requests = vi.spyOn(f.bridge.connection, 'request');
  const run = await f.run('group:1', (c) =>
    Promise.all(Array.from({ length: 6 }, () => f.bridge.generate(c, { prompt: 'fixture', imageIndex: 0 }))),
  );
  expect(run.status).toBe('completed');
  const results = run.result as { taskId: string }[];
  expect(results[0]?.taskId).toBeTruthy();
  expect(new Set(results.map((r) => r.taskId)).size).toBe(1);
  expect(requests.mock.calls.filter(([path]) => path === '/api/generation/tasks')).toHaveLength(1);
  const saved = f.runtime.use(storageService).state('image-generation', 'bridge') as { bindings: unknown[] };
  expect(saved.bindings).toHaveLength(1);
  const status = await f.bridge.refresh('group:1');
  expect(status.chat?.used).toBe(1);
  expect(status.queue.chatQueued).toBe(1);
  expect(f.bridge.status('group:2').queue.chatQueued).toBeUndefined();
});

test('跨会话状态逆序返回时保留新全局额度，任务、队列和会话额度分别隔离', async () => {
  const f = await fixture();
  f.enable('group:1');
  f.enable('group:2');
  let start!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.bridge.connection.request.bind(f.bridge.connection);
  vi.spyOn(f.bridge.connection, 'request').mockImplementation(async (endpoint, body, method) => {
    if (endpoint !== '/api/generation/status') return original(endpoint, body, method);
    const { scope, limits } = body as { scope?: string; limits: { key: string }[] };
    const old = scope === 'group:1';
    if (old) {
      start();
      await blocked;
    }
    const count = old ? 1 : 2;
    return {
      backend: 'mock',
      available: true,
      reason: '',
      queue: { concurrency: 3, active: count, queued: 0, scopeActive: count, scopeQueued: 0 },
      tasks: scope ? [{ id: scope, state: 'pending' }] : [],
      limits: limits.map((limit) => ({ ...limit, used: count, remaining: 3 - count, configured: true })),
    };
  });
  const pending = f.bridge.refresh('group:1');
  await started;
  try {
    const other = await f.bridge.refresh('group:2');
    expect(other.chat?.used).toBe(2);
  } finally {
    release();
  }
  const first = await pending;
  expect(first.tasks.map((t) => t.id)).toEqual(['group:1']);
  expect(first.queue).toMatchObject({ active: 2, chatActive: 1 });
  expect(first.global.used).toBe(2);
  expect(first.chat?.used).toBe(1);
  expect(f.bridge.status('group:2').tasks.map((t) => t.id)).toEqual(['group:2']);
  expect(f.bridge.status('group:3').tasks).toEqual([]);
  expect(f.bridge.status().queue.chatActive).toBeUndefined();
});

test('bridge starts isolated real Console with injected mock transport; default sessions have no tools or prompt', async () => {
  const f = await fixture();
  expect(f.bridge.connection.status()).toMatchObject({ ready: true, owned: true });
  expect(
    f.runtime
      .use(toolService)
      .list('group:1')
      .some((t) => t.function.name === 'generate_image'),
  ).toBe(false);
  const result = await f.runtime.points.transform('messages.before', {
    chatKey: 'group:1',
    messages: [{ role: 'system', content: 'persona' }],
  });
  expect(JSON.stringify(result)).not.toContain('【当前会话 AI生图能力】');
  expect((await f.run('group:1', (c) => f.bridge.generate(c, { prompt: 'cat', imageIndex: 0 }))).status).toBe(
    'failed',
  );
});
test('async submit, same-run dedupe and independent outbound callback use one Console task', async () => {
  const submit = vi.fn(async () => 'mock-remote');
  const f = await fixture({
    providerFactory: () => ({
      submit,
      query: async () => ({
        generateStatus: 5,
        pointsCost: 1,
        images: [{ imageUrl: 'https://fixture.invalid/image.png', auditStatus: 3 }],
      }),
    }),
  });
  f.enable();
  const record = await f.run('group:1', async (c) => {
    const a = await f.bridge.generate(c, { prompt: 'cat', imageIndex: 0 });
    expect(await f.bridge.generate(c, { prompt: 'cat', imageIndex: 0 })).toMatchObject({ taskId: a.taskId });
    return a;
  });
  expect(record.status).toBe('completed');
  expect(record.result).toMatchObject({ autoSend: true, sent: false });
  await vi.waitFor(() => expect(f.runtime.use(adapterService).sent).toHaveLength(1), { timeout: 7000 });
  expect(submit).toHaveBeenCalledTimes(1);
  const state = await f.bridge.refresh('group:1');
  expect(state.tasks[0]).toMatchObject({ delivery: 'sent', archived: true });
  expect(state.tasks[0]!.deliveryRunId).not.toBe(record.id);
  expect(
    f.runtime.listRuns().some((r) => r.mode === 'image-generation.deliver' && r.partitionKey === 'group:1'),
  ).toBe(true);
});
test('Console-owned custom prompt updates next round; tool revocation removes only its scope', async () => {
  const f = await fixture();
  f.enable();
  await f.bridge.configure({
    agentPrompts: { generate: 'editable generate_image capability', query: 'editable query capability' },
  });
  const base = [{ role: 'system' as const, content: 'persona' }];
  const before = async (chatKey: string, messages = base) =>
    (await f.runtime.points.transform('messages.before', { chatKey, messages })).messages;
  const first = await before('group:1');
  expect(JSON.stringify(first)).toContain('editable generate_image capability');
  expect(
    JSON.stringify(await before('group:1', first)).split('editable generate_image capability'),
  ).toHaveLength(2);
  expect(JSON.stringify(await before('group:2', first))).not.toContain('editable');
  f.config.saveProfile('group:1', { tools: { overrides: { generate_image: false } } });
  const query = JSON.stringify(await before('group:1', first));
  expect(query).not.toContain('generate_image capability');
  expect(query).toContain('editable query');
  await f.bridge.configure({ agentPrompts: { generate: '', query: '' } });
  expect(JSON.stringify(await before('group:1', first))).not.toContain('【当前会话 AI生图能力】');
});
test('cross-chat task reads and source images are rejected before supplier calls', async () => {
  const f = await fixture();
  f.enable();
  f.enable('group:2');
  const r = await f.run('group:1', (c) => f.bridge.generate(c, { prompt: 'cat', imageIndex: 0 }));
  const taskId = (r.result as { taskId: string }).taskId;
  expect((await f.run('group:2', (c) => f.bridge.result(c, taskId, false))).status).toBe('failed');
  expect(
    (
      await f.run('group:1', (c) =>
        f.bridge.generate(c, { prompt: 'edit', messageId: 'other-chat-image', imageIndex: 0 }),
      )
    ).error,
  ).toContain('当前会话');
});
test('signed webhook deduplicates and ignores untrusted chat fields; unsigned callback is rejected', async () => {
  const f = await fixture();
  f.enable();
  const r = await f.run('group:1', (c) => f.bridge.generate(c, { prompt: 'cat', imageIndex: 0 }));
  const payload = JSON.stringify({
    event: 'task.completed',
    deliveryId: randomUUID(),
    taskId: (r.result as { taskId: string }).taskId,
    chatKey: 'group:999',
  });
  expect((await f.app.request('/hooks/image-generation', { method: 'POST', body: payload })).status).toBe(
    401,
  );
  const signature =
    'sha256=' + createHmac('sha256', f.bridge.connection.secret()).update(payload).digest('hex');
  const request = () =>
    f.app.request('/hooks/image-generation', {
      method: 'POST',
      headers: { 'X-Liblib-Signature': signature },
      body: payload,
    });
  const responses = await Promise.all([request(), request(), request()]);
  expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
  const results = await Promise.all(responses.map((r) => r.json()));
  expect(results.filter((r) => r.accepted)).toHaveLength(1);
  expect(results.filter((r) => r.duplicate)).toHaveLength(2);
  expect(await (await request()).json()).toMatchObject({ duplicate: true });
  expect(f.runtime.listRuns().some((r) => r.partitionKey === 'group:999')).toBe(false);
});
test('per-session disable revokes auto-send and cancels a queued Console task', async () => {
  const f = await fixture();
  f.enable();
  await f.bridge.connection.request('/api/settings', { paused: true }, 'PATCH');
  await f.run('group:1', (c) => f.bridge.generate(c, { prompt: 'cat', imageIndex: 0 }));
  f.bridge.connection.ready = false;
  f.config.saveProfile('group:1', { imageGeneration: { enabled: false } });
  expect(
    (f.runtime.use(storageService).state('image-generation', 'bridge') as any).bindings[0].autoSend,
  ).toBe(false);
  await vi.waitFor(async () => expect((await f.bridge.refresh('group:1')).tasks[0]?.state).toBe('cancelled'));
  expect(f.runtime.use(adapterService).sent).toHaveLength(0);
  expect(f.runtime.use(storageService).state('image-generation', 'ledger')).toBeNull();
  expect(
    (f.runtime.use(storageService).state('image-generation', 'bridge') as any).bindings[0].autoSend,
  ).toBe(false);
});

test('temporary Console unavailability defers both deliveries and recovers without losing auto-send', async () => {
  const submit = vi.fn(async () => 'mock-remote-' + randomUUID());
  const f = await fixture({
    providerFactory: () => ({
      submit,
      query: async () => ({
        generateStatus: 5,
        pointsCost: 1,
        images: [{ imageUrl: 'https://fixture.invalid/image.png', auditStatus: 3 }],
      }),
    }),
  });
  f.enable();
  f.enable('group:2');
  await f.bridge.connection.request('/api/settings', { paused: true }, 'PATCH');
  await f.run('group:1', (c) => f.bridge.generate(c, { prompt: 'first image', imageIndex: 0 }));
  await f.run('group:2', (c) => f.bridge.generate(c, { prompt: 'second image', imageIndex: 0 }));
  const bindings = () => (f.runtime.use(storageService).state('image-generation', 'bridge') as any).bindings;

  f.bridge.connection.ready = false;
  f.config.saveProfile('group:3', { online: true });
  expect(bindings()).toHaveLength(2);
  expect(bindings().every((b: any) => b.autoSend && b.attempts === 0)).toBe(true);
  expect(f.runtime.use(adapterService).sent).toHaveLength(0);

  const original = f.bridge.connection.request.bind(f.bridge.connection);
  const request = vi
    .spyOn(f.bridge.connection, 'request')
    .mockImplementation(async (endpoint, body, method) => {
      const value = await original(endpoint, body, method);
      return endpoint === '/api/generation/status' ? { ...value, available: false } : value;
    });
  await f.bridge.refresh();
  expect(f.bridge.allowed('group:1')).toBe(false);
  expect(bindings().every((b: any) => b.autoSend)).toBe(true);
  expect((await original('/api/state')).tasks.every((t: any) => t.status === 'queued')).toBe(true);
  request.mockRestore();
  await f.bridge.refresh();
  await f.bridge.connection.request('/api/settings', { paused: false }, 'PATCH');
  await vi.waitFor(() => expect(f.runtime.use(adapterService).sent).toHaveLength(2), { timeout: 7000 });
  await f.bridge.refresh();
  expect(bindings().every((b: any) => b.delivery === 'sent')).toBe(true);
  expect(submit).toHaveBeenCalledTimes(2);
});

test('pending send receipts survive an empty startup snapshot while explicit policy revocation still works', async () => {
  const f = await fixture();
  f.enable();
  await f.bridge.connection.request('/api/settings', { paused: true }, 'PATCH');
  await f.run('group:1', (c) => f.bridge.generate(c, { prompt: 'resume after startup', imageIndex: 0 }));
  let recovered!: ImageGenerationBridge;
  f.runtime.install({
    id: 'bridge-recovery-fixture',
    setup(ctx) {
      recovered = new ImageGenerationBridge(ctx, f.bridge.connection);
    },
  });
  await f.runtime.start();
  recovered.policyChanged();
  const bindings = () => (f.runtime.use(storageService).state('image-generation', 'bridge') as any).bindings;
  expect(recovered.allowed('group:1')).toBe(false);
  expect(bindings()[0]).toMatchObject({ autoSend: true, delivery: 'none' });
  f.config.saveProfile('group:1', { imageGeneration: { enabled: false } });
  recovered.policyChanged();
  expect(bindings()[0]).toMatchObject({ autoSend: false, delivery: 'none' });
});
test('Agent gets configured Console context and submits an asynchronous generation', async () => {
  const f = await fixture();
  f.enable();
  let round = 0;
  await f.bridge.configure({ agentPrompts: { generate: 'service-owned capability', query: '' } });
  vi.spyOn(f.runtime.use(modelService), 'complete').mockImplementation(async (messages, tools) => {
    expect(JSON.stringify(messages.filter((m) => m.role === 'system'))).toContain('service-owned capability');
    expect(tools.some((t) => t.function.name === 'generate_image')).toBe(true);
    return {
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call-' + round,
            type: 'function',
            function:
              round++ === 0
                ? { name: 'generate_image', arguments: JSON.stringify({ prompt: 'cat' }) }
                : { name: 'finish', arguments: JSON.stringify({ mode: 'spoken' }) },
          },
        ],
      },
      usage: { input: 1, output: 1 },
    };
  });
  const id = f.runtime.use(conversationService).force('group:1', '画一只猫');
  expect((await f.runtime.wait(id)).status).toBe('completed');
  await vi.waitFor(() => expect(f.runtime.use(adapterService).sent).toHaveLength(1), { timeout: 7000 });
});

test('generation observation lives only in Console; host persists routing and delivery receipts', async () => {
  const f = await fixture();
  f.enable();
  await f.bridge.connection.request('/api/settings', { paused: true }, 'PATCH');
  const r = await f.run('group:1', (c) => f.bridge.generate(c, { prompt: 'cat', imageIndex: 0 }));
  const taskId = (r.result as { taskId: string }).taskId;
  const remote = await f.bridge.refresh('group:1');
  expect(remote.tasks[0]).toMatchObject({ id: taskId, state: 'queued', tags: ['qqharness', 'group:1'] });
  const saved = f.runtime.use(storageService).state('image-generation', 'bridge') as any;
  expect(saved.bindings[0]).toMatchObject({ taskId, chatKey: 'group:1', delivery: 'none' });
  expect(saved.bindings[0]).not.toHaveProperty('remote');
  expect(JSON.stringify(saved)).not.toMatch(
    /submittedAt|progress|pointsCost|providerStatus|prompt|archiveStatus/,
  );
  await f.bridge.connection.request(
    '/api/generation/tasks/' +
      taskId +
      '/cancel?' +
      new URLSearchParams({ clientId: 'qqharness', instanceId: saved.instanceId, scope: 'group:1' }),
    {},
    'POST',
  );
  expect((await f.bridge.refresh('group:1')).tasks[0]?.state).toBe('cancelled');
  expect(f.runtime.use(storageService).state('image-generation', 'ledger')).toBeNull();
});

test('chat quota and capability prompts are local, independent, editable and preserve rolling history', async () => {
  const f = await fixture();
  const custom = { windowMinutes: 7, maxImages: 2 };
  for (const enabled of [true, false, true]) {
    const response = await f.app.request('/api/image-generation/chat/group:1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        enabled,
        quota: custom,
        agentPrompts: { generate: 'local-chat-capability', query: '' },
      }),
    });
    expect(response.status).toBe(200);
    expect(f.config.effective('group:1').imageGeneration.quota).toEqual(custom);
  }
  expect(await f.bridge.context(true, true, 'group:1')).toBe('local-chat-capability');
  expect(await f.bridge.context(true, true, 'group:2')).not.toContain('local-chat-capability');
  expect(await f.bridge.connection.request('/api/generation/settings')).not.toHaveProperty('agentPrompts');
  await f.bridge.connection.close();
  const response = await f.app.request('/api/image-generation/chat/group:1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false, quota: custom }),
  });
  expect(response.status).toBe(200);
  expect(f.config.effective('group:1').imageGeneration.quota).toEqual(custom);
});

test('QQ launch settings are saved locally without Console host registration or reverse config callbacks', async () => {
  const f = await fixture(),
    config = { ...f.config.get().imageGeneration.console, port: 3339 };
  const result = await f.app.request('/api/image-generation/service', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(config),
  });
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ restartRequired: true });
  expect(f.config.get().imageGeneration.console.port).toBe(3339);
  expect(f.bridge.connection.ready).toBe(true);
  expect((await fetch(f.bridge.connection.baseUrl + '/api/qqharness/host')).status).toBe(404);
});

test('partial QQ settings updates preserve other quotas and prompts', async () => {
  const f = await fixture(),
    quota = { windowMinutes: 11, maxImages: 4 },
    prompts = { generate: 'only this chat', query: '' };
  f.config.saveProfile('group:1', { imageGeneration: { enabled: true, quota, agentPrompts: prompts } });
  const patch = (path: string, body: unknown) =>
    f.app.request(path, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  expect((await patch('/api/image-generation/chat/group:1', { enabled: false })).status).toBe(200);
  expect(f.config.effective('group:1').imageGeneration).toMatchObject({
    enabled: false,
    quota,
    agentPrompts: prompts,
  });
  const previous = f.config.get().imageGeneration;
  expect((await patch('/api/image-generation/settings', { enabled: false })).status).toBe(200);
  expect(f.config.get().imageGeneration).toMatchObject({
    quota: previous.quota,
    chatQuota: previous.chatQuota,
    agentPrompts: previous.agentPrompts,
  });
});

test('slow Console startup does not hold plugin setup or remove the recovery routes', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = ConsoleConnection.prototype.start;
  vi.spyOn(ConsoleConnection.prototype, 'start').mockImplementation(async function (this: ConsoleConnection) {
    await gate;
    return original.call(this);
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-console-bridge-'));
  const app = await createApplication({ dataDir, v2Managers: false, extensionHotReload: false });
  try {
    expect(app.runtime.listPlugins().find((p) => p.id === 'image-generation')?.status).toBe('active');
    expect((await app.app.request('/api/image-generation/settings')).status).toBe(200);
    release();
    const service = app.runtime.use(imageGenerationService) as ImageGenerationBridge;
    await service.initialize();
    expect(service.connection.ready).toBe(true);
  } finally {
    release();
    await app.stop();
    const target = fs.realpathSync(dataDir);
    if (
      path.dirname(target) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(target).startsWith('qq-console-bridge-')
    )
      throw Error('临时路径越界');
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('supplier failure sends one scoped notice without another generation or leaking supplier text', async () => {
  const submit = vi.fn(async () => 'known-failed-task');
  const f = await fixture({
    providerFactory: () => ({
      submit,
      query: async () => ({
        generateStatus: 6,
        generateMsg: 'unsafe https://example.invalid/?signature=fixture-secret prompt content',
        pointsCost: null,
      }),
    }),
  });
  f.enable();
  const source = await f.run('group:1', (c) => f.bridge.generate(c, { prompt: 'fixture', imageIndex: 0 }));
  const taskId = (source.result as { taskId: string }).taskId;
  await vi.waitFor(() => expect(f.runtime.use(adapterService).sent).toHaveLength(1), { timeout: 7000 });
  const sent = f.runtime.use(adapterService).sent![0]!;
  expect(sent.chatKey).toBe('group:1');
  expect(JSON.parse(sent.text)).toEqual({
    segments: [{ type: 'text', data: { text: '生图失败了 QAQ（供应商生成失败）' } }],
  });
  expect(JSON.stringify(sent)).not.toContain(taskId);
  expect(JSON.stringify(sent)).not.toContain('尚未确认');
  expect(JSON.stringify(sent)).not.toMatch(/fixture-secret|example.invalid|prompt content/);
  expect(submit).toHaveBeenCalledTimes(1);
  const first = await f.bridge.refresh('group:1');
  expect(first.tasks?.[0]).toMatchObject({ state: 'failed', delivery: 'sent' });
  const result = await f.run('group:1', (c) => f.bridge.result(c, taskId, true));
  expect(result.result).toMatchObject({ isError: true, sent: false, notificationSent: true });
  await f.bridge.refresh();
  f.bridge.dispatch();
  expect(f.runtime.use(adapterService).sent).toHaveLength(1);
  expect(submit).toHaveBeenCalledTimes(1);
});

test('failure after session disable stays silent, and an explicit later query sends only the saved result', async () => {
  let status = 2;
  const submit = vi.fn(async () => 'accepted-before-disable');
  const f = await fixture({
    providerFactory: () => ({
      submit,
      query: async () => ({ generateStatus: status, pointsCost: 0 }),
    }),
  });
  f.enable();
  const source = await f.run('group:1', (c) => f.bridge.generate(c, { prompt: 'fixture', imageIndex: 0 }));
  const taskId = (source.result as { taskId: string }).taskId;
  await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  f.config.saveProfile('group:1', { imageGeneration: { enabled: false } });
  await f.bridge.policyChanged();
  status = 6;
  await vi.waitFor(async () => expect((await f.bridge.refresh('group:1')).tasks?.[0]?.state).toBe('failed'), {
    timeout: 7000,
  });
  f.enable();
  await f.bridge.refresh('group:1');
  f.bridge.dispatch();
  expect(f.runtime.use(adapterService).sent).toHaveLength(0);
  const result = await f.run('group:1', (c) => f.bridge.result(c, taskId, true));
  expect(result.result).toMatchObject({ state: 'failed', sent: false, notificationSent: true });
  expect(f.runtime.use(adapterService).sent).toHaveLength(1);
  expect(JSON.parse(f.runtime.use(adapterService).sent![0]!.text)).toEqual({
    segments: [{ type: 'text', data: { text: '生图失败了 QAQ（供应商生成失败）' } }],
  });
  expect((await f.bridge.refresh('group:1')).tasks[0]?.pointsCost).toBe(0);
  expect(submit).toHaveBeenCalledTimes(1);
});

test.each([
  ['TASK_TIMEOUT', undefined, '等待超时'],
  ['TASK_TIMEOUT', 'connection_error', '网络错误'],
  ['NSFW_DETECTED', undefined, 'NSFW 内容限制'],
])('supplier %s/%s becomes a brief scoped notification and tool result', async (code, reason, label) => {
  const submit = vi.fn(async () => {
    throw Object.assign(new Error('secret provider prompt https://signed.invalid/'), {
      code,
      definite: true,
    });
  });
  const f = await fixture({
    providerFactory: (_task: unknown, options: any) => ({
      submit: async () => {
        if (reason) options.trace({ diagnostics: { reason } });
        return submit();
      },
    }),
  });
  f.enable();
  const source = await f.run('group:1', (c) => f.bridge.generate(c, { prompt: 'fixture', imageIndex: 0 }));
  const taskId = (source.result as { taskId: string }).taskId;
  await vi.waitFor(() => expect(f.runtime.use(adapterService).sent).toHaveLength(1), { timeout: 7000 });
  expect(JSON.parse(f.runtime.use(adapterService).sent![0]!.text)).toEqual({
    segments: [{ type: 'text', data: { text: `生图失败了 QAQ（${label}）` } }],
  });
  const result = await f.run('group:1', (c) => f.bridge.result(c, taskId, true));
  expect(result.result).toMatchObject({ isError: true, error: label });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(f.runtime.use(adapterService).sent).toHaveLength(1);
});

test('OpenAI-only credentials enable the host and both generation modes deliver archived mock output', async () => {
  const f = await fixture();
  await f.bridge.connection.request(
    '/api/settings',
    { clearCredentials: true, openaiApiKey: 'sk-fixture-openai-only-key' },
    'PATCH',
  );
  const response = await f.app.request('/api/image-generation/settings', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  expect(response.status).toBe(200);
  f.enable();
  await f.bridge.connection.request(
    '/api/generation/settings',
    { textModel: 'gpt-image-2.5-flare', imageModel: 'gpt-image-1.5' },
    'PATCH',
  );
  const text = await f.run('group:1', (c) =>
    f.bridge.generate(c, {
      prompt: 'mock GPT Image text request',
      quality: 'high',
      imageIndex: 0,
    }),
  );
  expect(text.status).toBe('completed');
  await vi.waitFor(() => expect(f.runtime.use(adapterService).sent).toHaveLength(1), { timeout: 7000 });
  const bytes = await sharp({ create: { width: 16, height: 8, channels: 3, background: 'green' } })
    .png()
    .toBuffer();
  const message = f.runtime.use(storageService).append({
    id: 'gpt-image-reference',
    chatKey: 'group:1',
    senderId: '11',
    senderName: '',
    text: '[图片]',
    atMe: false,
    timestamp: Date.now(),
    metadata: { segments: [{ type: 'image', data: { file: 'base64://' + bytes.toString('base64') } }] },
  });
  vi.spyOn(f.runtime.use(mediaService), 'image').mockResolvedValue({ bytes, mime: 'image/png' });
  const image = await f.run('group:1', (c) =>
    f.bridge.generate(c, {
      prompt: 'mock GPT Image edit request',
      quality: 'medium',
      messageId: message.id,
      imageIndex: 0,
    }),
  );
  expect(image.status).toBe('completed');
  await vi.waitFor(() => expect(f.runtime.use(adapterService).sent).toHaveLength(2), { timeout: 7000 });
  const state = await f.bridge.refresh('group:1');
  expect(state.tasks).toHaveLength(2);
  expect(state.tasks.map((t) => t.model).sort()).toEqual(['gpt-image-1.5', 'gpt-image-2.5-flare']);
  expect(
    state.tasks?.every(
      (t) =>
        t.provider === 'openai' &&
        t.state === 'succeeded' &&
        t.archived &&
        t.delivery === 'sent' &&
        t.costUSD! > 0 &&
        t.pointsCost == null,
    ),
  ).toBe(true);
  const taskId = (image.result as { taskId: string }).taskId;
  expect((await f.run('group:1', (c) => f.bridge.result(c, taskId, true))).result).toMatchObject({
    sent: true,
  });
  expect(f.runtime.use(adapterService).sent).toHaveLength(2);
  const settings = await f.bridge.connection.request('/api/settings');
  expect(settings).toMatchObject({ hasOpenaiApiKey: true, hasAccessKey: false });
  expect(JSON.stringify(settings)).not.toContain('sk-fixture-openai-only-key');
});

test('2.6 GIF generation uses Console defaults, forwards animation controls and sends the archived animation unchanged', async () => {
  const f = await fixture();
  f.enable();
  await f.bridge.connection.request('/api/settings', { openaiApiKey: 'sk-gif-mock-only-key' }, 'PATCH');
  await f.bridge.connection.request(
    '/api/generation/settings',
    { textModel: 'gpt-image-2.6-flare', imageModel: 'gpt-image-2.6-flare' },
    'PATCH',
  );
  const run = await f.run('group:1', (c) =>
    f.bridge.generate(c, {
      prompt: 'A bouncing ball loop',
      outputFormat: 'gif',
      frameCount: 3,
      frameDurationMs: 140,
      complexity: 'low',
      imageIndex: 0,
    }),
  );
  expect(run.status).toBe('completed');
  const taskId = (run.result as { taskId: string }).taskId;
  await vi.waitFor(() => expect(f.runtime.use(adapterService).sent).toHaveLength(1), { timeout: 7000 });
  const task = await f.bridge.connection.request('/api/tasks/' + taskId);
  expect(task.integration.model).toBe('gpt-image-2.6-flare');
  expect(task.input.body).toMatchObject({
    output_format: 'gif',
    frame_count: 3,
    frame_duration_ms: 140,
    complexity: 'low',
  });
  expect(task.files[0]).toMatchObject({ contentType: 'image/gif', frames: 3, durationMs: 420 });
  const payload = JSON.parse(f.runtime.use(adapterService).sent![0]!.text);
  const bytes = Buffer.from(payload.segments[0].data.file.replace('base64://', ''), 'base64');
  expect((await sharp(bytes, { animated: true }).metadata()).pages).toBe(3);
  expect(bytes.equals(fs.readFileSync(task.files[0].path))).toBe(true);
  expect((await f.bridge.refresh('group:1')).chat?.used).toBe(1);
  await f.run('group:1', (c) => f.bridge.result(c, taskId, true));
  expect(f.runtime.use(adapterService).sent).toHaveLength(1);
});

test('batch requests reserve one quota per image, retain accepted receipts and deduplicate a partial batch', async () => {
  const f = await fixture();
  f.enable();
  await f.bridge.configure({
    quota: { windowMinutes: 1, maxImages: 2 },
    chatQuota: { windowMinutes: 1, maxImages: 2 },
  });
  await f.bridge.connection.request('/api/settings', { paused: true }, 'PATCH');
  const result = await f.run('group:1', async (c) => {
    const input = { prompt: 'mock batch', count: 3, imageIndex: 0 };
    const first = await f.bridge.generate(c, input),
      again = await f.bridge.generate(c, input);
    expect(first).toMatchObject({ accepted: 2, requested: 3, isError: true });
    expect(again.tasks).toEqual(first.tasks);
    return first;
  });
  expect(result.status).toBe('completed');
  const status = await f.bridge.refresh('group:1');
  expect(status.tasks).toHaveLength(2);
  expect(status.chat?.used).toBe(2);
  expect(f.runtime.use(adapterService).sent).toHaveLength(0);
});
