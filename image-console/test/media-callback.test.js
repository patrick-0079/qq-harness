import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaults } from '../src/config.js';
import { Store } from '../src/store.js';
import { TaskManager } from '../src/manager.js';
import { AssetStorage, outputAssets } from '../src/assets.js';
import { isPublicAddress } from '../src/network.js';
import { createApplication } from '../src/server.js';
import { liveProvider } from '../src/provider.js';

const taskInput = { title: 'API output', preset: 'star3', body: { templateUuid: 'test-template', generateParams: { prompt: 'test' } } };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQ0AAAAASUVORK5CYII=', 'base64');
const video = Buffer.from('00000000ftypisom-video-test-bytes');
const output = { generateStatus: 5, images: [{ imageUrl: 'https://cdn.example.com/image.png', auditStatus: 3 }],
  videos: [{ videoUrl: 'https://cdn.example.com/video.mp4', auditStatus: 3 }] };
function assetStorage(directory, fails = () => false) {
  return new AssetStorage(directory, { fetchImpl: async url => {
    if (fails(url)) throw Error('download failed');
    return new Response(url.endsWith('.png') ? png : video, { headers: { 'Content-Type': url.endsWith('.png') ? 'image/png' : 'video/mp4' } });
  } });
}
function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'liblib-media-test-'));
  let now = 100000;
  let store = new Store(directory, { ...defaults, accessKey: 'fixture-ak', secretKey: 'fixture-sk', callbackSecret: 'callback-signature-key', paused: true });
  const managerOptions = { env: {}, clock: () => now, assetStorage: assetStorage(directory), ...options };
  let manager = new TaskManager(store, managerOptions);
  t.after(async () => { await manager.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { directory, get manager() { return manager; }, get store() { return store; },
    advance(ms = 1000) { now += ms; },
    async tick() { manager.tick(); await manager.idle(); },
    async restart() { await manager.stop(); store.close(); store = new Store(directory, defaults); manager = new TaskManager(store, managerOptions); },
    finish(input = taskInput) {
      const [task] = manager.create([input]);
      return manager.update(task, { status: 'succeeded', output, archiveStatus: 'pending', startedAt: now, finishedAt: now }, 'succeeded');
    },
  };
}

test('keys migrate to config.json and settings updates never write credentials back to SQLite', t => {
  const f = fixture(t);
  const config = JSON.parse(readFileSync(join(f.directory, 'config.json'), 'utf8'));
  assert.equal(config.accessKey, 'fixture-ak'); assert.equal(config.secretKey, 'fixture-sk');
  assert.equal(f.store.getMeta('settings').accessKey, ''); assert.equal(f.store.getMeta('settings').secretKey, '');
  f.manager.configure({ accessKey: 'updated-ak', secretKey: 'updated-sk', callbackSecret: 'updated-callback-key' });
  assert.equal(JSON.parse(readFileSync(join(f.directory, 'config.json'), 'utf8')).secretKey, 'updated-sk');
  assert.equal(f.store.getMeta('settings').secretKey, '');
  const publicValue = JSON.stringify(f.manager.publicSettings());
  assert.ok(!publicValue.includes('updated-')); assert.equal(f.manager.publicSettings().hasCallbackSecret, true);
  f.manager.configure({ clearCredentials: true }); assert.equal(f.manager.settings().accessKey, '');
});

test('images and videos are atomically saved in picture and vide with byte hashes', async t => {
  const f = fixture(t); const task = f.finish(); await f.tick();
  const detail = f.manager.detail(task.id);
  assert.equal(detail.archiveStatus, 'complete'); assert.equal(detail.files.length, 2);
  assert.deepEqual(readFileSync(detail.files[0].path), png); assert.deepEqual(readFileSync(detail.files[1].path), video);
  assert.ok(detail.files[0].relativePath.startsWith('picture/')); assert.ok(detail.files[1].relativePath.startsWith('vide/'));
  assert.match(detail.files[0].sha256, /^[a-f0-9]{64}$/);
  assert.ok(detail.images[0].imageUrl.startsWith('/files/picture/')); assert.ok(detail.videos[0].videoUrl.startsWith('/files/vide/'));
  assert.equal(detail.output.images[0].imageUrl, output.images[0].imageUrl);
});

test('partial archival retries only missing files without recreating generation tasks', async t => {
  const f = fixture(t); let videoFailure = true; let imageDownloads = 0;
  f.manager.assets = new AssetStorage(f.directory, { fetchImpl: async url => {
    if (url.endsWith('.mp4') && videoFailure) throw Error('unavailable');
    if (url.endsWith('.png')) imageDownloads++;
    return new Response(url.endsWith('.png') ? png : video, { headers: { 'Content-Type': url.endsWith('.png') ? 'image/png' : 'video/mp4' } });
  } });
  const task = f.finish(); await f.tick(); assert.equal(f.manager.detail(task.id).archiveStatus, 'partial');
  videoFailure = false; f.manager.retryArchive(task.id); await f.manager.idle();
  assert.equal(f.manager.detail(task.id).archiveStatus, 'complete'); assert.equal(imageDownloads, 1); assert.equal(f.store.tasks().length, 1);
});

test('completion callback waits for local files, signs exact JSON, retries with a stable delivery ID', async t => {
  const sent = []; let shouldFail = true;
  const f = fixture(t, { callbackFetch: async (_url, request) => {
    sent.push(request);
    if (shouldFail) return new Response('retry', { status: 503 });
    return new Response(null, { status: 204 });
  } });
  const task = f.finish({ ...taskInput, callbackUrl: 'http://127.0.0.1:9000/completed' });
  await f.tick(); assert.equal(sent.length, 0);
  await f.tick(); assert.equal(sent.length, 1); assert.equal(f.manager.detail(task.id).callback.status, 'retrying');
  const payload = JSON.parse(sent[0].body);
  assert.equal(payload.event, 'task.completed'); assert.equal(payload.files.length, 2); assert.equal(payload.archiveStatus, 'complete');
  assert.ok(payload.files.every(file => existsSync(file.path)));
  assert.equal(sent[0].headers['X-Liblib-Signature'], `sha256=${createHmac('sha256', 'callback-signature-key').update(sent[0].body).digest('hex')}`);
  shouldFail = false; f.advance(); await f.tick();
  assert.equal(f.manager.detail(task.id).callback.status, 'delivered'); assert.equal(sent[1].body, sent[0].body);
  await f.tick(); assert.equal(sent.length, 2);
});

test('cancelled tasks notify completion and exhausted callbacks can be retried separately', async t => {
  let calls = 0;
  const f = fixture(t, { callbackFetch: async () => { calls++; return new Response('', { status: 500 }); } });
  const [task] = f.manager.create([{ ...taskInput, callbackUrl: 'http://localhost:9000/callback' }]);
  f.manager.cancel(task.id);
  for (let i = 0; i < 5; i++) { f.advance(60000); await f.tick(); }
  assert.equal(calls, 5); assert.equal(f.manager.detail(task.id).callback.status, 'failed');
  assert.equal(f.manager.detail(task.id).callback.payload.status, 'cancelled');
  f.manager.callbackFetch = async () => new Response(null, { status: 200 });
  f.manager.retryCallback(task.id); await f.manager.idle();
  assert.equal(f.manager.detail(task.id).callback.status, 'delivered'); assert.equal(f.store.tasks().length, 1);
});

test('restart recovers interrupted local saving and callback delivery without submitting generation', async t => {
  const f = fixture(t, { callbackFetch: async () => new Response(null, { status: 204 }) });
  const task = f.finish({ ...taskInput, callbackUrl: 'http://localhost:9000/callback' });
  f.manager.update(task, { archiveStatus: 'saving' }, 'archive-started');
  await f.restart(); await f.tick(); await f.tick();
  assert.equal(f.manager.detail(task.id).archiveStatus, 'complete'); assert.equal(f.manager.detail(task.id).callback.status, 'delivered');
  const detail = f.manager.detail(task.id);
  f.manager.update(detail, { callback: { ...detail.callback, status: 'sending' } }, 'callback-sending');
  await f.restart(); await f.tick(); assert.equal(f.manager.detail(task.id).callback.status, 'delivered');
});

test('rejects unsafe media addresses, unsupported formats and oversized responses', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'liblib-download-test-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fc00::1']) assert.equal(isPublicAddress(ip), false);
  assert.equal(isPublicAddress('8.8.8.8'), true); assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
  const storage = new AssetStorage(directory, { fetchImpl: async () => new Response('html', { headers: { 'Content-Type': 'text/html' } }) });
  const id = '12345678-1234-1234-1234-123456789abc'; const signal = new AbortController().signal;
  await assert.rejects(storage.save(id, { kind: 'image', index: 0, sourceUrl: 'http://localhost/a.png' }, signal));
  await assert.rejects(storage.save(id, { kind: 'image', index: 0, sourceUrl: 'https://cdn.example.com/a.png' }, signal), /类型/);
  const large = new AssetStorage(directory, { fetchImpl: async () => new Response(png, { headers: { 'Content-Type': 'image/png', 'Content-Length': String(60 * 1024 * 1024) } }) });
  await assert.rejects(large.save(id, { kind: 'image', index: 0, sourceUrl: 'https://cdn.example.com/a.png' }, signal), /大小/);
  assert.deepEqual(outputAssets({ images: [{ imageUrl: 'https://cdn.example.com/a.png', auditStatus: 4 }] }), []);
});

test('HTTP API submits via signed Liblib adapter, saves output, serves ranges and posts actual localhost callback', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'liblib-integrated-test-')); const notifications = [];
  const receiver = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    notifications.push({ payload: JSON.parse(Buffer.concat(chunks)), signature: req.headers['x-liblib-signature'] });
    res.writeHead(204); res.end();
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const requests = [];
  const app = createApplication({ directory, initialSettings: { ...defaults, accessKey: 'test-ak', secretKey: 'test-sk', callbackSecret: 'test-callback-key' },
    managerOptions: { env: {}, assetStorage: assetStorage(directory), providerFactory: (_task, options) => liveProvider({ ...options, fetchImpl: async (url, request) => {
      requests.push({ url, request }); assert.ok(url.searchParams.get('Signature'));
      return Response.json({ code: 0, data: url.pathname.endsWith('/status') ? { ...output, generateUuid: 'cloud-uuid' } : { generateUuid: 'cloud-uuid' } });
    } }) } });
  const url = await app.listen(0);
  t.after(async () => { await app.close(); await new Promise(resolve => receiver.close(resolve)); rmSync(directory, { recursive: true, force: true }); });
  const res = await fetch(url + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...taskInput,
    callbackUrl: `http://127.0.0.1:${receiver.address().port}/callback` }) });
  assert.equal(res.status, 201); const id = (await res.json()).tasks[0].id;
  for (let i = 0; i < 4; i++) { await app.manager.idle(); app.manager.tick(); } await app.manager.idle();
  const detail = await (await fetch(`${url}/api/tasks/${id}`)).json();
  assert.equal(detail.status, 'succeeded'); assert.equal(detail.archiveStatus, 'complete'); assert.equal(detail.callback.status, 'delivered');
  assert.equal(notifications.length, 1); assert.equal(notifications[0].payload.files.length, 2); assert.match(notifications[0].signature, /^sha256=/);
  assert.equal(requests[0].url.origin, 'https://openapi.liblibai.cloud');
  assert.deepEqual(JSON.parse(requests[1].request.body), { generateUuid: 'cloud-uuid' });
  const imageResponse = await fetch(url + detail.images[0].imageUrl); assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), png);
  const videoResponse = await fetch(url + detail.videos[0].videoUrl, { headers: { Range: 'bytes=4-9' } });
  assert.equal(videoResponse.status, 206); assert.deepEqual(Buffer.from(await videoResponse.arrayBuffer()), video.subarray(4, 10));
  assert.match(videoResponse.headers.get('content-range'), /^bytes 4-9\//);
  assert.equal((await fetch(url + '/files/../config.json')).status, 404);
  assert.ok(!JSON.stringify(detail).includes('test-sk')); assert.ok(!JSON.stringify(detail).includes('test-callback-key'));
  assert.equal(readdirSync(join(directory, 'picture')).some(name => name.endsWith('.part')), false);
});
