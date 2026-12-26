import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, test, vi } from 'vitest';
import { createRunDetailWriter } from '../plugins/run-inspector/src/index.js';
import { createApplication } from '../apps/server/src/app.js';
import { configService, traceService } from '@qq-harness/domain';
import type { RunDetail } from '@qq-harness/contracts';

const roots: string[] = [];
const writers: ReturnType<typeof createRunDetailWriter>[] = [];
const apps: Awaited<ReturnType<typeof createApplication>>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const writer of writers.splice(0)) await writer.stop();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-run-writer-'));
  roots.push(root);
  const saved = vi.fn(),
    errors = vi.fn();
  const writer = createRunDetailWriter(root, saved, errors);
  writers.push(writer);
  return { root, saved, errors, writer };
}
function record(id = 'fixture'): RunDetail {
  return {
    version: 1,
    id,
    chatKey: 'group:1',
    startedAt: Date.now(),
    status: 'running',
    expiresAt: Date.now() + 60_000,
    events: [],
  };
}
function read(root: string, id: string): RunDetail {
  return JSON.parse(gunzipSync(fs.readFileSync(path.join(root, id + '.json.gz'))).toString('utf8'));
}
function holdNextResult() {
  const original = Worker.prototype.emit;
  let resolveHeld!: (release: () => void) => void;
  const result = new Promise<() => void>((resolve) => {
    resolveHeld = resolve;
  });
  let intercepted = false;
  vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
    this: Worker,
    event: string | symbol,
    ...args: unknown[]
  ) {
    if (event === 'message' && !intercepted) {
      intercepted = true;
      resolveHeld(() => {
        original.call(this, event, ...args);
      });
      return true;
    }
    return original.call(this, event, ...args);
  });
  return result;
}
test('同一轮快速事件合并为最新快照，完成状态及全部事件持久化', async () => {
  const { root, writer, saved, errors } = setup();
  const sends = vi.spyOn(Worker.prototype, 'postMessage');
  const value = record();
  writer.save(value);
  for (let i = 0; i < 25; i++) {
    value.events.push({
      id: String(i),
      sequence: i + 1,
      kind: 'context',
      title: 'fixture',
      at: Date.now(),
      data: { i },
    });
    writer.save(value);
  }
  value.status = 'completed';
  value.endedAt = Date.now();
  writer.save(value);
  await writer.flush();
  expect(sends).toHaveBeenCalledTimes(1);
  expect(read(root, value.id)).toEqual(value);
  expect(saved).toHaveBeenCalledTimes(1);
  expect(errors).not.toHaveBeenCalled();
  expect(fs.readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
});
test('旧快照未确认时继续追加，终态不会被旧快照覆盖且卸载等待最终落盘', async () => {
  const { root, writer, saved } = setup();
  const sends = vi.spyOn(Worker.prototype, 'postMessage');
  const value = record();
  const held = holdNextResult();
  writer.save(value);
  const flushing = writer.flush();
  const release = await held;
  for (let i = 0; i < 20; i++) {
    value.events.push({ id: String(i), sequence: i + 1, kind: 'finish', title: 'fixture', at: Date.now() });
    writer.save(value);
  }
  value.status = 'completed';
  value.endedAt = Date.now();
  writer.save(value);
  let stopped = false;
  const stopping = writer.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(stopped).toBe(false);
  expect(saved).not.toHaveBeenCalled();
  release();
  await Promise.all([flushing, stopping]);
  expect(sends).toHaveBeenCalledTimes(2);
  expect(read(root, value.id)).toEqual(value);
  expect(saved).toHaveBeenCalledTimes(1);
});
test('持久化错误被报告，卸载不会永久等待或残留临时文件', async () => {
  const { root, writer, saved, errors } = setup();
  // The temporary write succeeds, but replacing a directory must fail.
  fs.mkdirSync(path.join(root, 'fixture.json.gz'));
  writer.save(record());
  await writer.stop();
  expect(errors).toHaveBeenCalledWith('fixture');
  expect(saved).not.toHaveBeenCalled();
  expect(fs.readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
});
test('大快照序列化压缩落盘期间主线程定时器可运行', async () => {
  const { root, writer } = setup();
  const value = record();
  value.events.push({
    id: 'large',
    sequence: 1,
    kind: 'context',
    title: 'fixture',
    at: Date.now(),
    data: 'mock trace '.repeat(3_000_000),
  });
  writer.save(value);
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
  }, 1);
  try {
    await writer.flush();
    expect(ticks).toBeGreaterThan(2);
    expect(fs.existsSync(path.join(root, value.id + '.json.gz'))).toBe(true);
  } finally {
    clearInterval(timer);
  }
});
test('同步trace接口立即可见终态，卸载flush保留完成状态并恢复活动运行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-run-contract-'));
  roots.push(root);
  const app = await createApplication({
    dataDir: root,
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: { paused: true },
  });
  apps.push(app);
  app.runtime.use(configService).patch({ model: { apiKey: 'fixture-secret-value' } });
  const trace = app.runtime.use(traceService);
  trace.start('finished', 'group:1');
  trace.record('finished', 'context', 'fixture', { text: 'fixture-secret-value' });
  trace.end('finished', 'completed');
  expect(trace.get('finished')).toMatchObject({ status: 'completed', events: [{ sequence: 1 }] });
  expect(trace.record('finished', 'context', 'too late', {})).toBe('');
  const response = await app.app.request('http://127.0.0.1/api/run-details/finished');
  expect(response.status).toBe(200);
  expect(await response.text()).not.toContain('fixture-secret-value');
  trace.start('active', 'group:1');
  trace.record('active', 'trigger', 'fixture', {});
  await app.stop();
  expect(read(path.join(root, 'run-details'), 'finished')).toMatchObject({
    status: 'completed',
    events: [{ sequence: 1 }],
  });
  expect(read(path.join(root, 'run-details'), 'active')).toMatchObject({
    status: 'interrupted',
    events: [{ sequence: 1 }],
  });
  expect(JSON.stringify(read(path.join(root, 'run-details'), 'finished'))).not.toContain(
    'fixture-secret-value',
  );
});
