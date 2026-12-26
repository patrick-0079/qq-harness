import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaults, parseStartup, projectDir, publicSettings } from '../src/config.js';
import { createApplication } from '../src/server.js';

test('CLI overrides environment values and resolves paths relative to project', () => {
  const config = parseStartup(['-p', '9191', '--host=localhost', '--data-dir', 'other-data', '--max-concurrency', '2', '--no-paused'], {
    PORT: '8181', LIBLIB_HOST: '::1', LIBLIB_DATA_DIR: 'env-data', LIBLIB_MAX_CONCURRENCY: '8',
    LIBLIB_PAUSED: 'true', LIBLIB_POLL_INTERVAL_MS: '5000',
  });
  assert.deepEqual(config.runtime, { port: 9191, host: 'localhost', directory: resolve(projectDir, 'other-data') });
  assert.deepEqual(config.settingsOverrides, { maxConcurrency: 2, pollIntervalMs: 5000, paused: false });
  assert.equal(parseStartup(['--paused'], {}).settingsOverrides.paused, true);
  assert.equal(parseStartup([], {}).runtime.port, 3328);
});

test('invalid flags, addresses and numeric values fail before creating an application', () => {
  for (const argv of [['--port', '-1'], ['--port', '65536'], ['--port', '1.5'], ['--port', ''], ['--host', '0.0.0.0'],
    ['--data-dir', ''], ['--mode', 'mock'], ['--max-concurrency', '0'], ['--submit-interval-ms', '50'], ['--port']]) {
    assert.throws(() => parseStartup(argv, {}));
  }
  assert.throws(() => parseStartup([], { LIBLIB_PAUSED: 'maybe' }));
  assert.equal(parseStartup(['--help'], { PORT: 'invalid' }).help, true);
});

test('startup credentials override environment without leaking into public settings', () => {
  const config = parseStartup(['--access-key', 'cli-ak', '--secret-key', 'cli-sk'], {});
  const settings = publicSettings({ ...defaults, accessKey: 'db-ak', secretKey: 'db-sk' }, { LIBLIB_ACCESS_KEY: 'env-ak' }, config.credentials);
  assert.equal(settings.credentialSource, 'startup');
  assert.ok(settings.hasAccessKey && settings.hasSecretKey);
  assert.ok(!JSON.stringify(settings).includes('cli-'));
});

test('startup settings override persisted values while bound port and data directory remain read-only', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'liblib-startup-test-'));
  let app = createApplication({ directory, initialSettings: { ...defaults, paused: true, maxConcurrency: 8 }, managerOptions: { env: {} } });
  await app.close();
  app = createApplication({ directory, port: 0, startupSettings: { maxConcurrency: 2 },
    credentials: { accessKey: 'cli-ak', secretKey: 'cli-sk' }, managerOptions: { env: { LIBLIB_ACCESS_KEY: 'env-ak' } } });
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const url = await app.listen();
  const settings = await (await fetch(url + '/api/settings')).json();
  assert.equal(settings.maxConcurrency, 2); assert.equal(settings.paused, true);
  assert.equal(settings.runtime.directory, directory); assert.ok(settings.runtime.port > 0);
  assert.equal(settings.credentialSource, 'startup');
  assert.equal(app.manager.settings().accessKey, 'cli-ak');
  app.manager.configure({ maxConcurrency: 4 }); assert.equal(app.manager.settings().maxConcurrency, 4);
  assert.throws(() => app.manager.configure({ port: 9999 }), /未知设置项/);
});

test('CLI help exits without accessing data and invalid options fail without echoing credentials', () => {
  const help = spawnSync(process.execPath, ['src/server.js', '--help'], { cwd: projectDir, encoding: 'utf8', timeout: 5000 });
  assert.equal(help.status, 0); assert.match(help.stdout, /--port/); assert.match(help.stdout, /--data-dir/);
  const invalid = spawnSync(process.execPath, ['src/server.js', '--unsupported', 'sensitive-example-value'], { cwd: projectDir, encoding: 'utf8', timeout: 5000 });
  assert.equal(invalid.status, 1); assert.ok(!invalid.stderr.includes('sensitive-example-value'));
});
