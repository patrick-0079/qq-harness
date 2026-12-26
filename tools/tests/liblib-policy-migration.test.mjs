import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { migrateConsoleOwnership } from '../liblib-policy-migration.mjs';
import { Store } from '../../image-console/src/store.js';
import { defaults } from '../../image-console/src/config.js';
import { createApplication } from '../../image-console/src/server.js';

test('offline ownership migration moves all QQ policy locally while preserving IDs, quotas, credentials and images', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'console-boundary-')),
    source = path.join(root, 'host'),
    target = path.join(root, 'console');
  fs.mkdirSync(source);
  fs.mkdirSync(target);
  t.after(() => {
    const resolved = fs.realpathSync(root);
    if (
      path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(resolved).startsWith('console-boundary-')
    )
      throw Error('临时路径越界');
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const quota = { windowMinutes: 1440, maxImages: 100 },
    override = { windowMinutes: 60, maxImages: 6 };
  const policy = {
    enabled: false,
    quota,
    chatQuota: quota,
    chatQuotas: { 'group:7': override },
    agentPrompts: { generate: 'custom capability', query: '' },
    textModel: 'star3',
    imageModel: 'libedit-v2',
    aspect: 'portrait',
    promptInjection: 'safe illustration',
  };
  fs.writeFileSync(
    path.join(source, 'config.json'),
    JSON.stringify({
      imageGeneration: { console: { port: 3328 } },
      defaults: { imageGeneration: { enabled: false, quota: null } },
      profiles: { 'group:7': { imageGeneration: { enabled: true, quota: null } } },
    }),
  );
  fs.writeFileSync(path.join(source, 'harness.lock'), JSON.stringify({ pid: process.pid }));
  const keys = JSON.stringify({
    accessKey: 'fake-ak',
    secretKey: 'fake-sk',
    callbackSecret: 'fake-callback',
  });
  fs.writeFileSync(path.join(target, 'config.json'), keys);
  let store = new Store(target, defaults);
  store.setMeta('qqharness', policy);
  store.setMeta('qqharnessHosts', { previous: { config: {} } });
  const id = '11111111-1111-4111-8111-111111111111',
    stamp = Date.now();
  const task = {
    id,
    title: 'legacy',
    status: 'succeeded',
    createdAt: stamp,
    updatedAt: stamp,
    origin: { clientId: 'qqharness', instanceId: 'fixture', chatKey: 'group:7', requestId: 'a', runId: 'r' },
    integration: { model: 'star3', charged: true, submittedAt: stamp, legacyDelivery: 'sent' },
    files: [],
    output: { pointsCost: 1 },
  };
  store.saveTask(task);
  store.close();
  const image = Buffer.from('unchanged image bytes');
  fs.mkdirSync(path.join(target, 'picture'));
  fs.writeFileSync(path.join(target, 'picture', 'legacy.png'), image);
  const options = {
    harnessDataDir: source,
    consoleDataDir: target,
    backupDirectory: path.join(root, 'backup'),
  };
  assert.equal(migrateConsoleOwnership(options).needed, true);
  assert.equal(migrateConsoleOwnership({ ...options, apply: true }).migratedTasks, 1);
  const cfg = JSON.parse(fs.readFileSync(path.join(source, 'config.json')));
  assert.equal(cfg.imageGeneration.enabled, false);
  assert.deepEqual(cfg.imageGeneration.quota, quota);
  assert.deepEqual(cfg.imageGeneration.agentPrompts, policy.agentPrompts);
  assert.deepEqual(cfg.profiles['group:7'].imageGeneration, { enabled: true, quota: override });
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), keys);
  assert.deepEqual(fs.readFileSync(path.join(target, 'picture', 'legacy.png')), image);
  assert.equal(migrateConsoleOwnership({ ...options, apply: true }).needed, false);
  const app = createApplication({ directory: target, port: 0, managerOptions: { env: {} } });
  try {
    const migrated = app.store.getTask(id);
    assert.equal(migrated.integration.submittedAt, stamp);
    assert.equal(migrated.integration.charged, true);
    assert.equal(migrated.origin.scope, 'group:7');
    assert.equal(migrated.origin.chatKey, undefined);
    assert.deepEqual(migrated.tags, ['qqharness', 'group:7']);
    for (const key of ['qqharness', 'qqharnessHosts']) assert.equal(app.store.getMeta(key), null);
    assert.deepEqual(app.integration.settings(), {
      textModel: 'star3',
      imageModel: 'libedit-v2',
      promptInjection: 'safe illustration',
      openaiQuality: 'auto',
    });
    const state = app.integration.status({
      clientId: 'qqharness',
      instanceId: 'fixture',
      scope: 'group:7',
      limits: migrated.integration.limits,
    });
    assert.equal(state.limits[0].used, 1);
    assert.equal(state.limits[1].used, 1);
  } finally {
    await app.close();
  }
});
