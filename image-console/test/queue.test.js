import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaults } from '../src/config.js';
import { Store, activeStatuses } from '../src/store.js';
import { TaskManager } from '../src/manager.js';
import { ProviderError } from '../src/provider.js';

const input = title => ({ title, preset: 'star3', body: { templateUuid: 'test-template', generateParams: { prompt: 'test landscape' } } });

function fixture(t, settings = {}, factory) {
  const dir = mkdtempSync(join(tmpdir(), 'liblib-queue-test-'));
  let now = 100000; const submitted = []; const queried = []; const done = new Set();
  let store = new Store(dir, { ...defaults, accessKey: 'fixture-access', secretKey: 'fixture-secret', maxConcurrency: 2, submitIntervalMs: 1000, pollIntervalMs: 1000, ...settings });
  const providerFactory = factory || (() => ({
    async submit(task) { submitted.push(task.id); return `remote-${task.id}`; },
    async query(task) { queried.push(task.remoteId); return { generateStatus: done.has(task.id) ? 5 : 2, percentCompleted: 0.4, images: [], pointsCost: 2 }; },
  }));
  const options = { clock: () => now, env: {}, providerFactory };
  let manager = new TaskManager(store, options);
  t.after(async () => { await manager.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get manager() { return manager; }, get store() { return store; }, submitted, queried, done,
    advance(ms = 1000) { now += ms; },
    async tick() { manager.tick(); await manager.idle(); },
    async restart() { await manager.stop(); store.close(); store = new Store(dir, defaults); manager = new TaskManager(store, options); },
  };
}

test('scheduler selects due background work only, including retries after restart', async t => {
  const f = fixture(t, { paused: true });
  const save = (id, patch) => f.store.saveTask({ id, createdAt: 1, updatedAt: 1, status: 'succeeded', ...patch });
  save('done', { archiveStatus: 'complete', callback: { status: 'delivered' } });
  save('archive', { archiveStatus: 'pending' });
  save('hidden', { archived: true, archiveStatus: 'pending' });
  save('later', { status: 'failed', callback: { status: 'retrying', nextAttemptAt: 100100 } });
  save('ready', { status: 'cancelled', callback: { status: 'waiting' } });
  save('failed', { status: 'failed', callback: { status: 'failed' } });
  assert.deepEqual(f.store.backgroundTasks(100000).map(t => t.id), ['archive', 'ready']);
  await f.restart();
  assert.deepEqual(f.store.backgroundTasks(100100).map(t => t.id), ['archive', 'later', 'ready']);
  f.store.saveTask({ ...f.store.getTask('archive'), archiveStatus: 'complete' });
  assert.deepEqual(f.store.backgroundTasks(100100).map(t => t.id), ['later', 'ready']);
});

test('opening an existing queue indexes only eligible archive and callback work without changing history', async t => {
  const f = fixture(t, { paused: true });
  // Recreate the previous schema in this disposable fixture, before seeding rows.
  f.store.db.exec('DROP INDEX tasks_background_v1');
  const expected = [];
  let id = 0;
  f.store.transaction(() => {
    for (const status of ['succeeded', 'failed', 'cancelled']) {
      for (const archiveStatus of [undefined, 'pending', 'saving', 'failed', 'partial', 'complete']) {
        for (const state of [null, 'waiting', 'retrying', 'sending', 'failed', 'delivered']) {
          for (const archived of [true, false]) {
            const callback = state && { status: state, nextAttemptAt: state === 'retrying' ? 100001 : 0 };
            const task = { id: String(++id), createdAt: 1, updatedAt: 1, status, archived, archiveStatus, callback };
            f.store.saveTask(task);
            const archive = status === 'succeeded' && archiveStatus === 'pending';
            const notify = state === 'waiting' && !['pending', 'saving'].includes(archiveStatus);
            if (!archived && (archive || notify)) expected.push(task.id);
          }
        }
      }
    }
  });
  const before = f.store.tasks(undefined, { includeArchived: true });
  // Open just the store. Starting a manager would intentionally recover "sending" records.
  const reopened = new Store(f.store.directory, defaults);
  try {
    assert.deepEqual(reopened.backgroundTasks(100000).map(task => task.id), expected);
    assert.deepEqual(reopened.tasks(undefined, { includeArchived: true }), before);
    assert.equal(reopened.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    reopened.close();
  }
});

test('FIFO queue obeys both concurrency and submission spacing', async t => {
  const f = fixture(t); const tasks = f.manager.create(['one', 'two', 'three', 'four'].map(input)); await f.manager.idle();
  assert.deepEqual(f.submitted, [tasks[0].id]);
  f.advance(999); await f.tick(); assert.equal(f.submitted.length, 1);
  f.advance(1); await f.tick(); assert.deepEqual(f.submitted, tasks.slice(0, 2).map(t => t.id));
  f.advance(3000); await f.tick(); assert.equal(f.submitted.length, 2);
  assert.equal(f.store.tasks(activeStatuses).length, 2);
  f.done.add(tasks[0].id); f.advance(); await f.tick(); await f.tick();
  assert.deepEqual(f.submitted, tasks.slice(0, 3).map(t => t.id));
  assert.equal(f.store.tasks(['queued'])[0].id, tasks[3].id);
});

test('lowered concurrency waits for all excess remote jobs to finish', async t => {
  const f = fixture(t); const tasks = f.manager.create(['one', 'two', 'three'].map(input)); await f.manager.idle();
  f.advance(); await f.tick(); f.manager.configure({ maxConcurrency: 1 }); await f.manager.idle();
  f.done.add(tasks[0].id); f.advance(); await f.tick(); await f.tick(); assert.equal(f.submitted.length, 2);
  f.done.add(tasks[1].id); f.advance(); await f.tick(); await f.tick(); assert.equal(f.submitted.length, 3);
});

test('burst overflow stays in the persistent FIFO queue and drains exactly once after restart', async t => {
  const f = fixture(t, { maxConcurrency: 2, paused: true });
  const tasks = Array.from({ length: 3 }, (_, batch) =>
    f.manager.create(Array.from({ length: 10 }, (_, n) => input(`burst-${batch}-${n}`)))
  ).flat();
  const ids = tasks.map(task => task.id);
  assert.equal(f.store.tasks(['queued']).length, 30);
  assert.equal(f.submitted.length, 0);
  await f.restart();
  assert.deepEqual(f.store.tasks(['queued']).map(task => task.id), ids);
  f.manager.configure({ paused: false }); await f.manager.idle();
  f.advance(); await f.tick();
  assert.equal(f.submitted.length, 2);
  assert.equal(f.store.tasks(['queued']).length, 28);
  for (let turn = 0; turn < 40 && f.store.tasks(['queued', ...activeStatuses]).length; turn++) {
    for (const task of f.store.tasks(activeStatuses)) f.done.add(task.id);
    f.advance(); await f.tick(); await f.tick();
    assert.ok(f.store.tasks(activeStatuses).length <= 2);
    assert.equal(f.store.tasks().length, 30);
  }
  assert.deepEqual(f.submitted, ids);
  assert.equal(new Set(f.submitted).size, 30);
  assert.equal(f.store.tasks(['succeeded']).length, 30);
  assert.equal(f.store.tasks(['queued', ...activeStatuses]).length, 0);
});

test('paused dispatch keeps monitoring running tasks, cancellation only applies to queue', async t => {
  const f = fixture(t); const [first, second, third] = f.manager.create(['one', 'two', 'three'].map(input)); await f.manager.idle();
  f.manager.configure({ paused: true }); await f.manager.idle();
  assert.throws(() => f.manager.cancel(first.id), /仅可取消/);
  f.manager.cancel(second.id); f.done.add(first.id); f.advance(); await f.tick();
  assert.equal(f.store.getTask(first.id).status, 'succeeded'); assert.equal(f.submitted.length, 1);
  assert.equal(f.store.getTask(second.id).status, 'cancelled');
  f.manager.configure({ paused: false }); await f.manager.idle(); assert.equal(f.submitted.at(-1), third.id);
});

test('unconfirmed submissions occupy a slot across restart and are never automatically retried', async t => {
  let calls = 0;
  const f = fixture(t, { maxConcurrency: 1 }, () => ({ async submit() { calls++; throw new ProviderError('network uncertainty'); }, async query() { return { generateStatus: 5 }; } }));
  const [first, second] = f.manager.create(['one', 'two'].map(input)); await f.manager.idle();
  assert.equal(f.store.getTask(first.id).status, 'unknown');
  f.advance(10000); await f.tick(); assert.equal(calls, 1);
  await f.restart(); await f.tick(); assert.equal(calls, 1);
  assert.equal(f.manager.snapshot().stats.active, 1); assert.equal(f.store.getTask(second.id).status, 'queued');
  assert.throws(() => f.manager.retry(first.id), /仍未结束/);
  f.manager.reconcile(first.id, { remoteId: 'known-cloud-uuid' }); await f.tick();
  assert.equal(f.store.getTask(first.id).status, 'succeeded');
  await f.tick(); assert.equal(calls, 2);
});

test('restart converts an interrupted submission into unknown and resumes saved remote UUIDs', async t => {
  const f = fixture(t, { paused: true }); const [a, b] = f.manager.create(['interrupted', 'accepted'].map(input));
  f.store.saveTask({ ...a, status: 'submitting', startedAt: 100000 });
  f.store.saveTask({ ...b, status: 'running', startedAt: 100000, remoteId: 'accepted-before-crash' });
  await f.restart(); await f.tick();
  assert.equal(f.store.getTask(a.id).status, 'unknown');
  assert.ok(f.queried.includes('accepted-before-crash')); assert.equal(f.submitted.length, 0);
});

test('definite business rejection releases its slot and retry preserves old records', async t => {
  const f = fixture(t, { maxConcurrency: 1 }, () => ({ async submit() { throw new ProviderError('bad parameter', { definite: true, code: '100000' }); } }));
  const [task] = f.manager.create([input('bad')]); await f.manager.idle();
  assert.equal(f.store.getTask(task.id).status, 'failed'); assert.equal(f.manager.snapshot().stats.active, 0);
  const copy = f.manager.retry(task.id); assert.notEqual(copy.id, task.id);
  assert.equal(f.store.getTask(task.id).status, 'failed'); assert.equal(f.manager.detail(copy.id).events.at(-1).sourceTaskId, task.id);
});

test('query errors back off without releasing slots or resubmitting', async t => {
  let submits = 0; let queries = 0;
  const f = fixture(t, { maxConcurrency: 1 }, () => ({ async submit() { submits++; return 'cloud-uuid'; }, async query() { queries++; throw new ProviderError('temporary unavailable'); } }));
  const [task] = f.manager.create([input('one'), input('two')]); await f.manager.idle(); await f.tick();
  assert.equal(f.store.getTask(task.id).status, 'attention');
  f.advance(); await f.tick(); assert.equal(queries, 2);
  f.advance(); await f.tick(); assert.equal(queries, 2);
  assert.equal(submits, 1); assert.equal(f.manager.snapshot().stats.active, 1);
});

test('local monitoring threshold retains occupancy, cloud status 3 and 4 are not terminal', async t => {
  let status = 3;
  const f = fixture(t, { taskTimeoutMs: 10000, maxConcurrency: 1 }, () => ({ async submit() { return 'uuid'; }, async query() { return { generateStatus: status, images: [] }; } }));
  const [task] = f.manager.create([input('one'), input('two')]); await f.manager.idle();
  f.advance(11000); await f.tick(); assert.equal(f.store.getTask(task.id).status, 'attention');
  status = 4; f.advance(); await f.tick(); assert.equal(f.manager.snapshot().stats.active, 1);
  status = 6; f.advance(); await f.tick(); assert.equal(f.store.getTask(task.id).status, 'failed');
  assert.ok(f.manager.detail(task.id).timing.runMs >= 13000);
});

test('hard timeout expires unknown requests, releases occupied slots and keeps queued work FIFO', async t => {
  let calls = 0;
  const f = fixture(t, { generationTimeoutMs: 10000, maxConcurrency: 1 }, () => ({ async submit() { calls++; throw new ProviderError('network uncertainty'); } }));
  const [first, second] = f.manager.create(['unknown', 'queued'].map(input)); await f.manager.idle();
  assert.equal(f.store.getTask(first.id).status, 'unknown');
  f.advance(9999); await f.tick(); assert.equal(calls, 1);
  f.advance(1); await f.tick();
  assert.equal(f.store.getTask(first.id).status, 'failed');
  assert.equal(f.store.getTask(first.id).errorCode, 'TASK_TIMEOUT');
  assert.equal(calls, 2);
  assert.equal(f.store.getTask(second.id).startedAt, 110000);
  assert.equal(f.store.getTask(second.id).deadlineAt, 120000);
  await f.restart(); await f.tick(); assert.equal(calls, 2);
});

test('deadline between dispatch and execution prevents a late provider submission', async t => {
  const f = fixture(t, { generationTimeoutMs: 10000 });
  const [task] = f.manager.create([input('late')]);
  f.advance(10000);
  await f.manager.idle();
  assert.deepEqual(f.submitted, []);
  assert.equal(f.store.getTask(task.id).errorCode, 'TASK_TIMEOUT');
  assert.equal(f.store.getMeta('lastSubmitAt'), null);
});

test('a job that expires while waiting for the submission gate is not posted', async t => {
  const f = fixture(t, { generationTimeoutMs: 10000 });
  let release;
  f.manager.submitTail = new Promise(resolve => { release = resolve; });
  const [task] = f.manager.create([input('waiting for submission')]);
  await new Promise(resolve => setImmediate(resolve));
  f.advance(10000);
  release();
  await f.manager.idle();
  assert.deepEqual(f.submitted, []);
  assert.equal(f.store.getTask(task.id).errorCode, 'TASK_TIMEOUT');
  assert.equal(f.store.getMeta('lastSubmitAt'), null);
});

test('hard timeout aborts an in-flight submit and cannot be replaced by a late remote success', async t => {
  let finish, aborted = false;
  const f = fixture(t, { generationTimeoutMs: 10000, maxConcurrency: 1 }, () => ({ submit: async (_task, signal) => {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return new Promise(resolve => { finish = resolve; });
  } }));
  const [task] = f.manager.create([input('slow')]);
  await new Promise(resolve => setImmediate(resolve));
  f.advance(10000); f.manager.tick();
  assert.equal(f.store.getTask(task.id).status, 'failed'); assert.equal(aborted, true);
  finish('late-remote-id'); await f.manager.idle();
  assert.equal(f.store.getTask(task.id).errorCode, 'TASK_TIMEOUT');
  assert.equal(f.store.getTask(task.id).remoteId, null);
});

test('remote polling stops at the hard deadline and does not resurrect failed tasks', async t => {
  let finish, queries = 0;
  const f = fixture(t, { generationTimeoutMs: 10000, maxConcurrency: 1 }, () => ({ submit: async () => 'remote', query: async () => {
    queries++; return new Promise(resolve => { finish = resolve; });
  } }));
  const [task] = f.manager.create([input('cloud')]); await f.manager.idle();
  f.manager.tick(); await new Promise(resolve => setImmediate(resolve));
  f.advance(10000); f.manager.tick();
  finish({ generateStatus: 5, images: [] }); await f.manager.idle();
  assert.equal(f.store.getTask(task.id).status, 'failed');
  assert.equal(f.store.getTask(task.id).errorCode, 'TASK_TIMEOUT');
  f.advance(); await f.tick(); assert.equal(queries, 1);
});

test('deadline survives restart and waiting time is not counted as generation time', async t => {
  const f = fixture(t, { paused: true, generationTimeoutMs: 10000, maxConcurrency: 1 });
  const [task] = f.manager.create([input('waiting')]);
  f.advance(600000); await f.tick(); assert.equal(f.store.getTask(task.id).status, 'queued');
  f.manager.configure({ paused: false }); await f.manager.idle();
  assert.equal(f.store.getTask(task.id).deadlineAt, 710000);
  f.manager.configure({ generationTimeoutMs: 600000 });
  await f.restart(); f.advance(10000); await f.tick();
  assert.equal(f.store.getTask(task.id).errorCode, 'TASK_TIMEOUT');
});

test('batch validation is atomic and settings never reveal secrets', t => {
  const f = fixture(t, { paused: true, accessKey: 'example-access-key', secretKey: 'example-secret-key' });
  assert.throws(() => f.manager.create([input('valid'), { ...input('bad'), body: {} }]), /templateUuid/);
  assert.equal(f.store.tasks().length, 0);
  const settings = JSON.stringify(f.manager.publicSettings());
  assert.ok(!settings.includes('example-access-key')); assert.ok(!settings.includes('example-secret-key'));
  assert.throws(() => f.manager.configure({ maxConcurrency: 0 }), /maxConcurrency/);
  assert.throws(() => f.manager.configure({ submitIntervalMs: 50 }), /submitIntervalMs/);
});

test('queued and running live jobs wait for their original account credentials', async t => {
  const f = fixture(t, { maxConcurrency: 1, accessKey: 'original-access', secretKey: 'original-secret' });
  const [first, second] = f.manager.create(['one', 'two'].map(input)); await f.manager.idle();
  f.manager.configure({ accessKey: 'other-account' }); f.advance(); await f.tick();
  assert.equal(f.store.getTask(first.id).status, 'attention'); assert.equal(f.submitted.length, 1);
  f.manager.configure({ accessKey: 'original-access' }); f.done.add(first.id); f.advance(); await f.tick(); await f.tick();
  assert.equal(f.store.getTask(second.id).status, 'running');
});

test('changing credentials immediately after enqueue cannot redirect an in-flight submission to another account', async t => {
  const usedKeys = [];
  const f = fixture(t, { accessKey: 'original-ak', secretKey: 'original-sk' }, (_task, options) => ({
    async submit() { usedKeys.push(options.settings().accessKey); return 'remote-uuid'; },
    async query() { return { generateStatus: 2 }; },
  }));
  f.manager.create([input('account-bound')]);
  f.manager.configure({ accessKey: 'new-account-ak', secretKey: 'new-account-sk' });
  await f.manager.idle();
  assert.deepEqual(usedKeys, ['original-ak']);
});

test('no API task can be created without complete credentials', t => {
  const f = fixture(t, { accessKey: '', secretKey: '' });
  assert.throws(() => f.manager.create([input('blocked')]), /请先配置/);
  assert.equal(f.store.tasks().length, 0);
  f.manager.configure({ accessKey: 'only-access' });
  assert.throws(() => f.manager.create([input('blocked')]), /请先配置/);
});

test('upgrade archives legacy simulated jobs without dispatching or discarding API history', async t => {
  const f = fixture(t, { paused: true });
  const [simulated, real] = f.manager.create(['old-simulation', 'old-api'].map(input));
  f.store.saveTask({ ...simulated, mode: 'mock' });
  f.store.saveTask({ ...real, mode: 'live' });
  f.store.setMeta('settings', { ...f.store.getMeta('settings'), mode: 'mock' });
  await f.restart();
  assert.equal(f.store.getTask(simulated.id).archived, true);
  assert.equal(f.store.getTask(simulated.id).status, 'cancelled');
  assert.equal(f.store.getTask(simulated.id).mode, undefined);
  assert.equal(f.manager.snapshot().total, 1);
  assert.equal(f.store.getMeta('settings').mode, undefined);
  assert.throws(() => f.manager.retry(simulated.id), /已归档/);
  f.manager.configure({ paused: false }); await f.manager.idle();
  assert.deepEqual(f.submitted, [real.id]);
});
