import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { createApplication } from '../apps/server/src/app.js';
import { configSchema } from '@qq-harness/contracts';
import { accessService, configService, storageService, systemControlService } from '@qq-harness/domain';
import type { PluginContext } from '@qq-harness/plugin-sdk';
import { ImageGenerationBridge, type ImageBinding } from '../plugins/image-generation/src/bridge.js';
import type { ConsoleConnection } from '../plugins/image-generation/src/console.js';

test('config sections stay detached and reflect profile/default changes without retaining a stale permission view', async () => {
  const app = await createApplication({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'config-section-')),
    v2Managers: false,
    extensionHotReload: false,
  });
  try {
    const config = app.runtime.use(configService);
    const value = config.section!('imageGeneration');
    value.enabled = !value.enabled;
    expect(config.section!('imageGeneration').enabled).not.toBe(value.enabled);
    config.patch({ imageGeneration: { enabled: true } });
    expect(config.section!('imageGeneration').enabled).toBe(true);
    const profiles = config.section!('profiles');
    config.saveProfile('group:1', { imageGeneration: { enabled: true } });
    expect(profiles['group:1']).toBeUndefined();
    expect(config.section!('profiles')['group:1']?.imageGeneration.enabled).toBe(true);
    app.runtime
      .use(systemControlService)
      .change({ state: 'offline', requestId: 'section-offline' }, 'test', 'fixture');
    expect(app.runtime.use(systemControlService).get().state).toBe('offline');
  } finally {
    await app.stop();
  }
});

test('background image policy checks scale with chats, avoid full config copies and revoke changed permissions while Console is offline', () => {
  const config = configSchema.parse({
    acceptAllSessions: true,
    imageGeneration: {
      enabled: true,
      quota: { windowMinutes: 60, maxImages: 3 },
      chatQuota: { windowMinutes: 60, maxImages: 3 },
    },
  });
  config.defaults.imageGeneration.enabled = true;
  const disabled = new Set<string>();
  const snapshots = new Map<string, unknown>([
    [
      'image-generation/bridge',
      {
        instanceId: 'fixture-instance',
        callbacks: [],
        bindings: Array.from({ length: 200 }, (_, i): ImageBinding => ({
          requestId: String(i),
          taskId: String(i),
          chatKey: i % 2 ? 'group:1' : 'group:2',
          runId: 'fixture-run',
          autoSend: true,
          delivery: 'none',
          attempts: 0,
        })),
      },
    ],
  ]);
  const get = vi.fn(() => {
    throw Error('full configuration read in background policy');
  });
  const effective = vi.fn((chatKey: string) => ({
    ...config.defaults,
    imageGeneration: { ...config.defaults.imageGeneration, enabled: !disabled.has(chatKey) },
  }));
  const services = new Map<string, unknown>([
    [
      configService.id,
      { get, section: (key: keyof typeof config) => structuredClone(config[key]), effective },
    ],
    [
      storageService.id,
      {
        state: (namespace: string, key: string) => structuredClone(snapshots.get(namespace + '/' + key)),
        setState: (namespace: string, key: string, value: unknown) =>
          snapshots.set(namespace + '/' + key, structuredClone(value)),
      },
    ],
    [accessService.id, { allowed: () => true }],
    [systemControlService.id, { get: () => ({ state: 'online', revision: 1 }) }],
  ]);
  const ctx = {
    id: 'image-generation',
    signal: new AbortController().signal,
    assertActive() {},
    use: (token: { id: string }) => services.get(token.id),
    host: { publish() {} },
  } as unknown as PluginContext;
  const bridge = new ImageGenerationBridge(ctx, { ready: false } as ConsoleConnection);
  bridge.policyChanged();
  expect(effective).toHaveBeenCalledTimes(2);
  expect(get).not.toHaveBeenCalled();
  disabled.add('group:1');
  bridge.policyChanged();
  const bindings = (snapshots.get('image-generation/bridge') as { bindings: ImageBinding[] }).bindings;
  expect(bindings.filter((b) => b.chatKey === 'group:1').every((b) => !b.autoSend)).toBe(true);
  expect(bindings.filter((b) => b.chatKey === 'group:2').every((b) => b.autoSend)).toBe(true);
});
