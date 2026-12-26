import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { Store } from '../../image-console/src/store.js';
import { defaults } from '../../image-console/src/config.js';
import { renameImageConsole } from '../image-console-rename.mjs';
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-console-rename-'));
  const sourceRoot = path.join(dir, 'liblib-console'),
    targetRoot = path.join(dir, 'image-console'),
    harnessRoot = path.join(dir, 'qq-harness'),
    harnessDataDir = path.join(harnessRoot, 'var', 'data'),
    backupDirectory = path.join(harnessRoot, 'var', 'backups', 'old-console');
  fs.mkdirSync(path.join(targetRoot, 'src'), { recursive: true });
  fs.writeFileSync(path.join(targetRoot, 'src', 'server.js'), '// fixture');
  fs.mkdirSync(harnessDataDir, { recursive: true });
  const config = {
    imageGeneration: {
      enabled: true,
      quota: { windowMinutes: 1440, maxImages: 100 },
      console: { directory: '../liblib-console', dataDirectory: '', port: 3328, autoStart: true },
    },
    profiles: { 'opaque-scope': { imageGeneration: { enabled: true, quota: null } } },
  };
  fs.writeFileSync(path.join(harnessDataDir, 'config.json'), JSON.stringify(config));
  const data = path.join(sourceRoot, 'data');
  const store = new Store(data, defaults);
  fs.writeFileSync(
    path.join(data, 'config.json'),
    JSON.stringify({
      accessKey: 'fixture-access',
      secretKey: 'fixture-secret',
      callbackSecret: 'fixture-callback',
    }),
  );
  const id = randomUUID(),
    relativePath = `picture/${id}-1.png`,
    bytes = Buffer.from('fixture-output');
  fs.mkdirSync(path.join(data, 'picture'));
  fs.writeFileSync(path.join(data, relativePath), bytes);
  const task = {
    id,
    title: 'fixture',
    status: 'succeeded',
    createdAt: 100,
    updatedAt: 200,
    remoteId: 'original-provider-id',
    input: { body: { prompt: path.join(data, 'keep-original-user-text') } },
    integration: {
      charged: true,
      submittedAt: 101,
      prompt: 'fixture',
      limits: [{ key: 'opaque', windowMinutes: 1, maxImages: 2 }],
    },
    output: { pointsCost: 13 },
    files: [
      {
        path: path.join(data, relativePath),
        relativePath,
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    ],
    images: [{ localPath: path.join(data, relativePath) }],
  };
  store.saveTask(task);
  store.close();
  fs.mkdirSync(path.join(data, 'tasks', id), { recursive: true });
  fs.writeFileSync(path.join(data, 'tasks', id, 'result.json'), JSON.stringify(task));
  t.after(() => {
    const real = fs.realpathSync(dir);
    if (
      path.dirname(real) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(real).startsWith('image-console-rename-')
    )
      throw Error('temporary directory escape');
    fs.rmSync(real, { recursive: true, force: true });
  });
  return { sourceRoot, targetRoot, harnessRoot, harnessDataDir, backupDirectory, config, task, bytes };
}
test('offline project rename preserves task identity, charging, user input, credentials and archive bytes', (t) => {
  const f = fixture(t);
  assert.equal(renameImageConsole(f).applied, false);
  assert.equal(fs.existsSync(f.sourceRoot), true);
  const result = renameImageConsole({ ...f, apply: true });
  assert.equal(result.applied, true);
  assert.equal(result.tasks, 1);
  assert.equal(fs.existsSync(f.sourceRoot), false);
  assert.equal(fs.existsSync(f.backupDirectory), true);
  const data = path.join(f.targetRoot, 'data'),
    store = new Store(data, defaults);
  try {
    const task = store.getTask(f.task.id);
    const expected = structuredClone(f.task);
    expected.files[0].path = path.join(data, expected.files[0].relativePath);
    expected.images[0].localPath = expected.files[0].path;
    assert.deepEqual(task, expected);
    assert.deepEqual(fs.readFileSync(task.files[0].path), f.bytes);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).secretKey,
      'fixture-secret',
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(data, 'tasks', task.id, 'result.json'), 'utf8')).files[0].path,
      task.files[0].path,
    );
    const cfg = JSON.parse(fs.readFileSync(path.join(f.harnessDataDir, 'config.json'), 'utf8'));
    f.config.imageGeneration.console.directory = path.relative(f.harnessRoot, f.targetRoot);
    assert.deepEqual(cfg, f.config);
    assert.equal(renameImageConsole({ ...f, apply: true }).alreadyRenamed, true);
  } finally {
    store.close();
  }
});
test('active queue and unexpected target data prevent a destructive rename', (t) => {
  const f = fixture(t),
    store = new Store(path.join(f.sourceRoot, 'data'), defaults);
  store.saveTask({ ...f.task, status: 'running' });
  store.close();
  assert.throws(() => renameImageConsole({ ...f, apply: true }), /队列/);
  assert.equal(fs.existsSync(f.sourceRoot), true);
  assert.equal(fs.existsSync(f.backupDirectory), false);
  fs.mkdirSync(path.join(f.targetRoot, 'data'), { recursive: true });
  fs.writeFileSync(path.join(f.targetRoot, 'data', 'config.json'), '{}');
  assert.throws(() => renameImageConsole({ ...f, apply: true }), /非空/);
  assert.equal(fs.existsSync(f.sourceRoot), true);
});
