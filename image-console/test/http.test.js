import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createApplication } from '../src/server.js';
import { defaults } from '../src/config.js';

test('HTTP console: persistent settings, task lifecycle, export, validation and local request boundary', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'liblib-http-test-'));
  const app = createApplication({ directory, initialSettings: { ...defaults, paused: true }, managerOptions: { env: {} } });
  const url = await app.listen(0);
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const request = async (path, method = 'GET', body) => fetch(url + path, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const page = await request('/'); assert.equal(page.status, 200); assert.match(await page.text(), /Image Console/);
  for (const path of ['/app.js', '/style.css', '/api/presets', '/api/health']) assert.equal((await request(path)).status, 200);
  assert.equal((await request('/api/tasks', 'POST', { preset: 'star3', body: { templateUuid: 'x', generateParams: { prompt: 'test' } } })).status, 400);
  let res = await request('/api/settings', 'PATCH', { maxConcurrency: 3, accessKey: 'test-private-ak', secretKey: 'test-private-sk' });
  assert.equal(res.status, 200); assert.ok(!(await res.text()).includes('test-private'));
  res = await request('/api/tasks', 'POST', { preset: 'star3', title: '<img onerror=alert(1)>', body: { templateUuid: 'test', generateParams: { prompt: 'landscape' } } });
  assert.equal(res.status, 201); const id = (await res.json()).tasks[0].id;
  const state = await (await request('/api/state')).json(); assert.equal(state.stats.counts.queued, 1); assert.equal(state.settings.maxConcurrency, 3);
  assert.equal(state.settings.mode, undefined);
  assert.deepEqual(await (await request('/api/unfinished')).json(), { counts: { queued: 1 } });
  assert.equal(state.settings.runtime.port, app.server.address().port);
  assert.equal(state.settings.runtime.host, '127.0.0.1');
  for (const patch of [{ mode: 'mock' }, { port: 8080 }, { host: '::1' }, { runtime: {} }, { directory: '/other' }]) {
    assert.equal((await request('/api/settings', 'PATCH', patch)).status, 400);
  }
  assert.equal((await request('/api/tasks', 'POST', { mode: 'mock', preset: 'star3', body: { templateUuid: 'x', generateParams: { prompt: 'test' } } })).status, 400);
  assert.equal((await request('/api/demo-image/12345678-1234-1234-1234-123456789abc.svg')).status, 404);
  res = await request(`/api/tasks/${id}/cancel`, 'POST', {}); assert.equal((await res.json()).status, 'cancelled');
  res = await request(`/api/tasks/${id}/retry`, 'POST', {}); assert.equal(res.status, 201); const copy = await res.json(); assert.notEqual(copy.id, id);
  res = await request(`/api/tasks/${id}/export`); assert.match(res.headers.get('content-disposition'), /attachment/);
  const exported = await res.json(); assert.equal(exported.input.body.generateParams.prompt, 'landscape'); assert.ok(exported.events.length >= 2);
  assert.equal((await request('/api/state?limit=NaN')).status, 400);
  assert.equal((await request('/api/tasks', 'POST', { preset: 'raw', submitPath: 'https://attacker.invalid', statusPath: '/api/generate/status', body: { templateUuid: 'x', generateParams: {} } })).status, 400);
  assert.equal((await request('/api/tasks', 'POST', { preset: 'star3', body: {} })).status, 400);
  assert.equal((await fetch(url + '/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json', Origin: 'https://attacker.invalid' }, body: '{}' })).status, 403);
  assert.equal((await fetch(url + '/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
  const forgedHostStatus = await new Promise((resolve, reject) => {
    http.get(url + '/api/state', { headers: { Host: 'attacker.invalid' } }, response => {
      response.resume(); resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(forgedHostStatus, 403);
  assert.equal((await request('/api/missing')).status, 404);
  const stream = await request('/api/events'); assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  const reader = stream.body.getReader(); assert.match(new TextDecoder().decode((await reader.read()).value), /event: change/); await reader.cancel();
});

test('second process cannot use an already locked data directory', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'liblib-lock-test-'));
  const app = createApplication({ directory });
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.throws(() => createApplication({ directory }), /已有运行实例/);
});
