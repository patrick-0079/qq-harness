import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { afterEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { createApplication } from '../apps/server/src/app.js';
import {
  configService,
  mediaService,
  storageService,
  toolService,
  imageGenerationService,
  type ToolContext,
} from '@qq-harness/domain';
import type { ImageGenerationBridge } from '../plugins/image-generation/src/bridge.js';
import { generateImageInputSchema } from '@qq-harness/contracts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop();
  vi.restoreAllMocks();
});
async function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-assets-'));
  const bytes = await sharp(randomBytes(160 * 80 * 3), { raw: { width: 160, height: 80, channels: 3 } })
    .png()
    .toBuffer();
  let app: Awaited<ReturnType<typeof createApplication>>;
  const upload = vi.fn(async () => 'https://fixture.invalid/uploaded.png');
  const submit = vi.fn(async (_task: unknown) => 'mock-image-resource');
  const boot = async () => {
    app = await createApplication({
      dataDir: directory,
      v2Managers: false,
      extensionHotReload: false,
      media: { fetch: async () => new Response(bytes, { headers: { 'content-type': 'image/png' } }) },
      imageGeneration: {
        managerOptions: {
          providerFactory: () => ({
            upload,
            submit,
            query: async () => ({ generateStatus: 6, pointsCost: 0 }),
          }),
        },
      },
      initialConfig: { acceptAllSessions: true, send: { minIntervalMs: 0, dedupeMs: 0 } },
    });
    return app;
  };
  await boot();
  cleanups.push(async () => {
    await app.stop();
    const resolved = fs.realpathSync(directory);
    if (
      path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(resolved).startsWith('harness-assets-')
    )
      throw Error('测试目录越界');
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  let serial = 0;
  const run = async (
    key: string,
    fn: (c: ToolContext, call: (name: string, args: unknown) => Promise<any>) => Promise<unknown>,
  ) => {
    const id = 'asset-test-' + serial++;
    app.runtime.install({
      id,
      setup(ctx) {
        ctx.mode({
          id,
          input: z.object({}),
          execute: async (run) => {
            const c: ToolContext = {
              run,
              chatKey: key,
              settings: app.runtime.use(configService).effective(key),
              sent: 0,
              trace() {},
            };
            return fn(c, (name, args) => app.runtime.use(toolService).execute(c, name, JSON.stringify(args)));
          },
        });
      },
    });
    await app.runtime.start();
    const record = app.runtime.submit({ mode: id, partitionKey: key, input: {}, timeoutMs: 10000 });
    const result = await app.runtime.wait(record.id);
    expect(result.status, result.error).toBe('completed');
    return result.result;
  };
  return {
    get app() {
      return app;
    },
    bytes,
    directory,
    run,
    upload,
    submit,
    restart: async () => {
      await app.stop();
      await boot();
    },
  };
}

test('new message originals archive automatically and remain byte-identical across restart and expired URLs', async () => {
  const f = await fixture();
  const storage = f.app.runtime.use(storageService);
  const message = storage.append({
    id: 'message-original',
    chatKey: 'group:1',
    senderId: '2',
    senderName: '',
    text: '[图片]',
    timestamp: Date.now(),
    atMe: false,
    metadata: { segments: [{ type: 'image', data: { url: 'https://fixture.invalid/original.png' } }] },
  });
  await vi.waitFor(() => expect(f.app.runtime.use(mediaService).imageAssets('group:1')).toHaveLength(1));
  const asset = f.app.runtime.use(mediaService).imageAssets('group:1')[0]!;
  expect(asset).toMatchObject({ kind: 'message', width: 160, height: 80, messageId: 'message-original' });
  expect(JSON.stringify(asset)).not.toContain('https://');
  storage.updateMessage!('group:1', message.localId, {
    metadata: { segments: [{ type: 'image', data: { url: 'https://expired.invalid/image.png' } }] },
  });
  await f.restart();
  const media = f.app.runtime.use(mediaService);
  expect(media.imageAssets('group:1')[0]?.id).toBe(asset.id);
  const image = await media.image('group:1', message.localId, 0);
  expect(Buffer.from(image.bytes).equals(f.bytes)).toBe(true);
  expect(image.assetId).toBe(asset.id);
  expect((await f.app.app.request(`/api/image-assets/group%3A1/${asset.id}`)).status).toBe(200);
});

test('uploaded persona images and chat-only configuration persist across restart; invalid and oversized uploads are rejected', async () => {
  const f = await fixture();
  const bytes = await sharp(randomBytes(1000 * 1000 * 3), { raw: { width: 1000, height: 1000, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer();
  expect(bytes.length).toBeGreaterThan(2 * 1024 * 1024);
  const uploaded = await f.app.app.request('/api/image-assets/group%3A1', {
    method: 'POST',
    body: new Uint8Array(bytes),
  });
  expect(uploaded.status).toBe(201);
  const asset = await uploaded.json();
  expect(asset).toMatchObject({ kind: 'upload', width: 1000, height: 1000, bytes: bytes.length });
  const saved = await f.app.app.request('/api/image-generation/chat/group%3A1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaImage: { assetId: asset.id } }),
  });
  expect(saved.status).toBe(200);
  expect((await saved.json()).enabled).toBe(false);
  await f.restart();
  const cfg = f.app.runtime.use(configService).effective('group:1').imageGeneration;
  expect(cfg.personaImage?.assetId).toBe(asset.id);
  expect(cfg.personaImage?.instruction).toContain('usePersonaImage=true');
  expect(f.app.runtime.use(configService).effective('group:2').imageGeneration.personaImage).toBeNull();
  expect(
    Buffer.from((await f.app.runtime.use(mediaService).assetImage('group:1', asset.id)).bytes).equals(bytes),
  ).toBe(true);
  expect((await f.app.app.request('/api/image-assets/group%3A2/' + asset.id)).status).toBeGreaterThanOrEqual(
    400,
  );
  expect(
    (await f.app.app.request('/api/image-assets/group%3A1', { method: 'POST', body: '<svg></svg>' })).status,
  ).toBe(400);
  expect(
    (await f.app.app.request('/api/image-assets/group%3A1', { method: 'POST', body: new Uint8Array(0) }))
      .status,
  ).toBe(400);
  expect(
    (
      await f.app.app.request('/api/image-assets/group%3A1', {
        method: 'POST',
        body: new Uint8Array(10 * 1024 * 1024 + 1),
      })
    ).status,
  ).toBe(413);
  const cleared = await f.app.app.request('/api/image-generation/chat/group%3A1', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaImage: null }),
  });
  expect(cleared.status).toBe(200);
  expect((await cleared.json()).personaImage).toBeNull();
  expect(f.submit).not.toHaveBeenCalled();
});

test('avatar saves the original, works with vision off, and feeds the current-chat generation adapter without a message', async () => {
  const f = await fixture(),
    config = f.app.runtime.use(configService);
  config.saveProfile('private:12345', { legacySession: { api: { vision: false } } });
  const bridge = f.app.runtime.use(imageGenerationService) as ImageGenerationBridge;
  await bridge.initialize();
  await bridge.connection.request('/api/settings', { accessKey: 'mock-ak', secretKey: 'mock-sk' }, 'PATCH');
  await bridge.configure({
    enabled: true,
    quota: { windowMinutes: 1, maxImages: 10 },
    chatQuota: { windowMinutes: 1, maxImages: 10 },
  });
  await f.run('private:12345', async (_c, call) => {
    const avatar = await call('fetch_avatar', { userId: '12345' });
    expect(avatar.assetId).toMatch(/^[a-f0-9-]{36}$/);
    expect(avatar.content).toHaveLength(1);
    const raw = await f.app.runtime.use(mediaService).assetImage('private:12345', avatar.assetId);
    expect(Buffer.from(raw.bytes).equals(f.bytes)).toBe(true);
    expect((await call('generate_image', { prompt: 'edit avatar', assetId: avatar.assetId })).isError).toBe(
      true,
    );
    expect(f.submit).not.toHaveBeenCalled();
    config.saveProfile('private:12345', { imageGeneration: { enabled: true } });
    const created = await call('generate_image', { prompt: 'edit avatar', assetId: avatar.assetId });
    expect(created.taskId).toBeTruthy();
    const list = await call('list_image_assets', { kind: 'avatar' });
    expect(list.assets[0]).toMatchObject({ id: avatar.assetId, userId: '12345', width: 160, height: 80 });
    expect((await call('get_image_asset', { assetId: avatar.assetId })).assetId).toBe(avatar.assetId);
  });
  await vi.waitFor(() => expect(f.upload).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(f.submit).toHaveBeenCalledTimes(1));
  expect(f.submit.mock.calls[0]?.[0]).toMatchObject({
    input: {
      submitPath: '/api/generate/webui/img2img/ultra',
      body: { generateParams: { sourceImage: 'https://fixture.invalid/uploaded.png' } },
    },
  });
});

test('resource deduplication preserves separate chat permissions and denied senders cannot be reused', async () => {
  const f = await fixture(),
    media = f.app.runtime.use(mediaService);
  const one = await media.saveImage(
    'group:1',
    { bytes: f.bytes, mime: 'image/png' },
    { kind: 'avatar', key: '12345', userId: '12345', senderId: '2' },
  );
  expect(
    (
      await media.saveImage(
        'group:1',
        { bytes: f.bytes, mime: 'image/png' },
        { kind: 'avatar', key: '12345', userId: '12345', senderId: '2' },
      )
    ).id,
  ).toBe(one.id);
  await expect(media.assetImage('group:2', one.id)).rejects.toThrow('当前会话没有');
  const two = await media.saveImage(
    'group:2',
    { bytes: f.bytes, mime: 'image/png' },
    { kind: 'avatar', key: '12345', userId: '12345' },
  );
  expect(two.id).not.toBe(one.id);
  expect(fs.readdirSync(path.join(f.directory, 'media-assets/objects'))).toHaveLength(1);
  f.app.runtime.use(configService).patch({ deniedUsers: ['2'] });
  expect(media.imageAssets('group:1')).toHaveLength(0);
  await expect(media.assetImage('group:1', one.id)).rejects.toThrow('未获准入');
  expect((await f.app.app.request(`/api/image-assets/group%3A2/${one.id}`)).status).toBe(400);
});

test('generation selectors reject mixed sources and allow resources for references, masks and markup', () => {
  const assetId = '43f56f04-6ed0-43c0-aa65-551bb892ed4f';
  expect(generateImageInputSchema.parse({ prompt: 'edit', assetId }).assetId).toBe(assetId);
  expect(generateImageInputSchema.safeParse({ prompt: 'edit', assetId, messageId: 'one' }).success).toBe(
    false,
  );
  expect(generateImageInputSchema.safeParse({ prompt: 'edit', model: 'kontext-pro' }).success).toBe(false);
  expect(
    generateImageInputSchema.safeParse({ prompt: 'edit', references: [{ assetId, messageId: 'one' }] })
      .success,
  ).toBe(false);
  expect(
    generateImageInputSchema.parse({
      prompt: 'edit',
      references: [{ assetId }, { messageId: 'one' }],
      mask: { assetId },
    }).references,
  ).toHaveLength(2);
});
