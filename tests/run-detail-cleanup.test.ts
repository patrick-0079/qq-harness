import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, test, vi } from 'vitest';
import { createRunDetailCleanup } from '../plugins/run-inspector/src/index.js';

const roots: string[] = [];
const cleaners: ReturnType<typeof createRunDetailCleanup>[] = [];
afterEach(async () => {
  for (const cleaner of cleaners.splice(0)) await cleaner.stop();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-run-cleanup-'));
  roots.push(root);
  const active = new Set<string>();
  const errors = vi.fn();
  const cleaner = createRunDetailCleanup(root, (id) => active.has(id), errors);
  cleaners.push(cleaner);
  return { root, active, errors, cleaner };
}

function archive(id: string, status = 'completed', expiresAt = Date.now() + 60_000) {
  return { version: 1, id, chatKey: 'group:1', startedAt: Date.now() - 1000, status, expiresAt, events: [] };
}

function write(root: string, record: ReturnType<typeof archive> & Record<string, unknown>) {
  const target = path.join(root, record.id + '.json.gz');
  const temporary = target + '.fixture.tmp';
  fs.writeFileSync(temporary, gzipSync(JSON.stringify(record)));
  fs.renameSync(temporary, target);
  return target;
}

function read(root: string, id: string) {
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

test('清理保留完成和活动归档，删除过期项，恢复旧运行并隔离损坏文件', async () => {
  const { root, active, errors, cleaner } = setup();
  const now = Date.now();
  write(root, archive('completed'));
  write(root, archive('expired', 'completed', now - 1));
  write(root, archive('expired-running', 'running', now - 1));
  write(root, archive('orphan', 'running'));
  write(root, archive('active', 'running', now - 1));
  active.add('active');
  fs.writeFileSync(path.join(root, 'broken.json.gz'), 'invalid gzip');
  fs.writeFileSync(path.join(root, 'ignored.tmp'), 'not an archive');

  await cleaner.run();

  expect(read(root, 'completed').status).toBe('completed');
  expect(fs.existsSync(path.join(root, 'expired.json.gz'))).toBe(false);
  expect(fs.existsSync(path.join(root, 'expired-running.json.gz'))).toBe(false);
  expect(read(root, 'orphan')).toMatchObject({ status: 'interrupted', endedAt: expect.any(Number) });
  expect(read(root, 'orphan').endedAt).toBeGreaterThanOrEqual(now);
  expect(read(root, 'active').status).toBe('running');
  expect(errors.mock.calls).toEqual([['broken']]);
  expect(fs.existsSync(path.join(root, 'broken.json.gz'))).toBe(true);
  expect(fs.readFileSync(path.join(root, 'ignored.tmp'), 'utf8')).toBe('not an archive');
  expect(fs.readdirSync(root).filter((name) => name.includes('.cleanup-'))).toEqual([]);
});

test('未变化归档只检查一次，变更或失效重新检查，到期直接删除', async () => {
  const { root, cleaner } = setup();
  const messages = vi.spyOn(Worker.prototype, 'postMessage');
  const expiresAt = Date.now() + 60_000;
  write(root, archive('cached', 'completed', expiresAt));
  await cleaner.run();
  expect(messages).toHaveBeenCalledTimes(1);
  await cleaner.run();
  expect(messages).toHaveBeenCalledTimes(1);

  write(root, { ...archive('cached', 'failed', expiresAt), reason: 'fixture changed' });
  await cleaner.run();
  expect(messages).toHaveBeenCalledTimes(2);
  cleaner.invalidate('cached');
  await cleaner.run();
  expect(messages).toHaveBeenCalledTimes(3);

  vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
  await cleaner.run();
  expect(messages).toHaveBeenCalledTimes(3);
  expect(fs.existsSync(path.join(root, 'cached.json.gz'))).toBe(false);
});

test('损坏归档不重复解压，修复后可以重新检查', async () => {
  const { root, cleaner, errors } = setup();
  const messages = vi.spyOn(Worker.prototype, 'postMessage');
  fs.writeFileSync(path.join(root, 'repair.json.gz'), 'invalid gzip');
  await cleaner.run();
  await cleaner.run();
  expect(messages).toHaveBeenCalledTimes(1);
  expect(errors).toHaveBeenCalledTimes(1);
  write(root, archive('repair', 'running'));
  await cleaner.run();
  expect(messages).toHaveBeenCalledTimes(2);
  expect(read(root, 'repair').status).toBe('interrupted');
});

test.each(['running', 'expired'])('扫描中的同 ID 保存不会被旧 %s 结果覆盖或删除', async (kind) => {
  const { root, cleaner } = setup();
  write(
    root,
    archive(
      'race',
      kind === 'running' ? 'running' : 'completed',
      Date.now() + (kind === 'expired' ? -1 : 60_000),
    ),
  );
  const held = holdNextResult();
  const scan = cleaner.run();
  const release = await held;
  const newer = { ...archive('race', 'completed'), marker: 'newer saved snapshot' };
  cleaner.invalidate('race');
  write(root, newer);
  release();
  await scan;
  expect(read(root, 'race')).toEqual(newer);
  expect(fs.readdirSync(root).filter((name) => name.includes('.cleanup-'))).toEqual([]);
});

test('结果提交前重新检查活动状态和文件指纹', async () => {
  const { root, active, cleaner } = setup();
  write(root, archive('active-race', 'running'));
  let held = holdNextResult();
  let scan = cleaner.run();
  let release = await held;
  active.add('active-race');
  release();
  await scan;
  expect(read(root, 'active-race').status).toBe('running');

  vi.restoreAllMocks();
  active.delete('active-race');
  held = holdNextResult();
  scan = cleaner.run();
  release = await held;
  const newer = { ...archive('active-race', 'completed'), marker: 'external atomic replacement' };
  write(root, newer);
  release();
  await scan;
  expect(read(root, 'active-race')).toEqual(newer);
});

test('清理防重入且卸载结束等待中的 worker 请求，后续不再清理', async () => {
  const { root, cleaner, errors } = setup();
  write(root, archive('stopped', 'running'));
  const held = holdNextResult();
  const scan = cleaner.run();
  expect(cleaner.run()).toBe(scan);
  await held;
  await cleaner.stop();
  await scan;
  expect(errors).not.toHaveBeenCalled();
  expect(read(root, 'stopped').status).toBe('running');
  await cleaner.run();
  expect(read(root, 'stopped').status).toBe('running');
  expect(fs.readdirSync(root).filter((name) => name.includes('.cleanup-'))).toEqual([]);
});

test('大归档检查期间主线程定时器仍可运行', async () => {
  const { root, cleaner } = setup();
  const record = { ...archive('large'), fixture: 'mock archive data '.repeat(2_000_000) };
  write(root, record);
  let ticks = 0;
  const timer = setInterval(() => {
    ticks++;
  }, 1);
  try {
    await cleaner.run();
    expect(ticks).toBeGreaterThan(2);
  } finally {
    clearInterval(timer);
  }
});
