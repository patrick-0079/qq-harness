import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createApplication } from "../src/server.js";
import { defaults } from "../src/config.js";
import { activeStatuses, terminalStatuses } from "../src/task-state.js";
import { taskTiming } from "../src/manager.js";

const initial = 1750000000000;
const owner = { clientId: "fixture", instanceId: "local", scope: "sample-a" };
const quota = { key: "global", label: "全局", windowMinutes: 1, maxImages: 3 };
function task(i, patch = {}) {
  return {
    id: "item-" + i,
    title: "冬日 ÉTOILE " + i,
    tags: ["冬", "tag-" + (i % 2)],
    origin: { ...owner, requestId: "req-" + i },
    integration: { model: "star3", submittedAt: initial - i, charged: true, limits: [quota] },
    createdAt: initial - Math.floor(i / 5),
    updatedAt: initial,
    startedAt: initial,
    finishedAt: initial + i,
    input: { body: { prompt: "图像 " + (i % 7) } },
    output: { pointsCost: i % 3 },
    status: "succeeded",
    archiveStatus: "complete",
    ...patch,
  };
}
function fixture(t, legacy = []) {
  const directory = mkdtempSync(join(tmpdir(), "task-queries-"));
  if (legacy.length) {
    const db = new DatabaseSync(join(directory, "liblib.sqlite"));
    db.exec(
      "CREATE TABLE tasks(id TEXT PRIMARY KEY,status TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,data TEXT NOT NULL)",
    );
    const insert = db.prepare("INSERT INTO tasks VALUES(?,?,?,?,?)");
    for (const item of legacy)
      insert.run(item.id, item.status, item.createdAt, item.updatedAt, JSON.stringify(item));
    db.close();
  }
  let now = initial;
  const app = createApplication({
    directory,
    port: 0,
    backend: "mock",
    initialSettings: { ...defaults, paused: true },
    managerOptions: {
      env: {},
      clock: () => now,
      providerFactory() {
        throw Error("unexpected generation");
      },
    },
    balanceOptions: {
      clock: () => now,
      fetchImpl() {
        throw Error("unexpected provider query");
      },
    },
  });
  t.after(async () => {
    await app.close();
    const dir = realpathSync(directory);
    assert.equal(dirname(dir), realpathSync(tmpdir()));
    assert.ok(basename(dir).startsWith("task-queries-"));
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    ...app,
    advance(ms) {
      now += ms;
    },
  };
}

test("old tables are indexed in place, queued positions span clients and the scoped page stops at 50", (t) => {
  const f = fixture(t, [task(0), task(1), task(2, { archived: true })]);
  const { store, integration } = f;
  const before = integration.status(owner);
  assert.deepEqual(
    before.tasks.map((r) => r.id),
    ["item-1", "item-0"],
  );
  store.transaction(() => {
    for (let i = 3; i < 89; i++)
      store.saveTask(
        task(i, {
          createdAt: initial,
          status: "queued",
          archived: i === 5,
          origin: { ...owner, requestId: "req-" + i, scope: i === 3 ? "other" : owner.scope },
        }),
      );
    store.saveTask(task(89, { status: "attention", origin: undefined }));
    store.saveTask(task(90, { status: "running" }));
  });
  const reads = t.mock.method(store, "tasks");
  const status = integration.status(owner);
  assert.equal(status.queue.active, 2);
  assert.equal(status.queue.scopeActive, 1);
  assert.equal(status.queue.queued, 85);
  assert.equal(status.queue.scopeQueued, 84);
  assert.equal(status.tasks.length, 50);
  assert.equal(status.tasks[0].id, "item-88");
  assert.equal(status.tasks[0].queuePosition, 85);
  assert.equal(integration.dto(store.getTask("item-4")).queuePosition, 2);
  assert.equal(integration.dto(store.getTask("item-5")).queuePosition, 0);
  assert.equal(integration.status({ ...owner, instanceId: "absent" }).tasks.length, 0);
  assert.equal(reads.mock.callCount(), 0);
});

test("charged windows are strict at expiry, preserve reservations and follow save/rollback", (t) => {
  const { store, integration, advance } = fixture(t);
  const save = (i, status, submittedAt, patch = {}) =>
    store.saveTask(
      task(i, {
        createdAt: initial - 120000,
        status,
        integration: { charged: true, limits: [quota], submittedAt },
        ...patch,
      }),
    );
  save(1, "succeeded", initial - 60000);
  save(2, "succeeded", initial - 59999, { archived: true });
  save(3, "queued", initial - 61000);
  save(4, "running", null);
  save(5, "succeeded", initial - 30000);
  save(6, "failed", 0);
  const reads = t.mock.method(store, "tasks");
  const first = integration.budget(quota);
  assert.deepEqual(first, {
    ...quota,
    configured: true,
    used: 4,
    pending: 2,
    remaining: 0,
    retryAt: initial + 30000,
  });
  assert.throws(
    () =>
      store.transaction(() => {
        save(4, "failed", initial - 90000);
        assert.equal(integration.budget(quota).used, 3);
        throw Error("rollback");
      }),
    /rollback/,
  );
  assert.deepEqual(integration.budget(quota), first);
  advance(1);
  assert.equal(integration.budget(quota).used, 3);
  advance(29999);
  assert.deepEqual(integration.budget(quota), { ...first, used: 2, remaining: 1, retryAt: null });
  save(7, "preparing", null);
  assert.deepEqual(integration.budget(quota), { ...first, used: 3, pending: 3, retryAt: null });
  assert.equal(reads.mock.callCount(), 0);
});

test("filtered pages, statistics and Unicode search match the full-history reference", (t) => {
  const { store, manager } = fixture(t);
  const statuses = ["queued", ...activeStatuses, ...terminalStatuses];
  store.transaction(() => {
    for (let i = 0; i < 180; i++)
      store.saveTask(
        task(i, {
          status: statuses[i % statuses.length],
          archived: i % 11 === 0,
          lastError: i % 4 ? "" : "提交需要恢复：凭据",
          remoteId: "REF-" + i,
          archiveStatus: ["complete", "partial", "failed"][i % 3],
          finishedAt: i % 6 ? initial + i : null,
          startedAt: i % 7 ? initial - 4 : null,
        }),
      );
  });
  const all = store.tasks(),
    succeeded = all.filter((t) => t.status === "succeeded");
  const queued = all.filter((t) => t.status === "queued").reverse();
  const reads = t.mock.method(store, "tasks");
  const stats = manager.snapshot().stats;
  assert.equal(stats.total, all.length);
  assert.equal(
    stats.averageRunMs,
    Math.round(succeeded.reduce((n, t) => n + taskTiming(t, initial).runMs, 0) / succeeded.length),
  );
  assert.equal(stats.blockedQueued, queued.filter((t) => t.lastError).length);
  assert.equal(
    stats.pointsCost,
    all.reduce((n, t) => n + t.output.pointsCost, 0),
  );
  assert.equal(stats.archiveFailures, all.filter((t) => t.archiveStatus !== "complete").length);
  for (const status of ["", "active", "queued", "succeeded", "invalid", "constructor"]) {
    for (const [q, tag] of [
      ["", ""],
      ["", "tag-1"],
      ["étoile", "冬"],
      ["图像 5", ""],
      ["ref-1", ""],
      ["TAG-0", ""],
    ]) {
      const matches = all.filter(
        (t) =>
          (!status ||
            (status === "active" ? activeStatuses.includes(t.status) : t.status === status)) &&
          (!tag || t.tags.includes(tag)) &&
          (!q ||
            [t.title, t.id, t.remoteId, ...t.tags, JSON.stringify(t.input.body)].some((v) =>
              v.toLowerCase().includes(q.toLowerCase()),
            )),
      );
      const page = manager.snapshot({ status, q, tag, offset: 3, limit: 8 });
      assert.equal(page.total, matches.length);
      assert.deepEqual(
        page.tasks.map((t) => t.id),
        matches.slice(3, 11).map((t) => t.id),
      );
      for (const row of page.tasks.filter((t) => t.status === "queued"))
        assert.equal(row.queuePosition, queued.findIndex((t) => t.id === row.id) + 1);
    }
  }
  assert.equal(reads.mock.callCount(), 0);
});

test("request lookup includes archived receipts and still checks the requested scope", async (t) => {
  const { store, listen } = fixture(t);
  store.saveTask(task(1, { archived: true }));
  const base = await listen();
  const reads = t.mock.method(store, "tasks");
  const lookup = (patch) =>
    fetch(
      base +
        "/api/generation/request?" +
        new URLSearchParams({
          ...owner,
          requestId: "req-1",
          ...patch,
        }),
    );
  assert.equal((await (await lookup({})).json()).id, "item-1");
  for (const field of ["clientId", "instanceId", "scope", "requestId"]) {
    assert.equal((await lookup({ [field]: "other" })).status, 404);
  }
  // The independent scheduler may check active statuses during a slow HTTP run.
  assert.equal(reads.mock.calls.filter((call) => !call.arguments[0]).length, 0);
});

test("billing counts archived numeric costs, preserves zero and excludes other accounts and mock records", async (t) => {
  const { store, balances } = fixture(t);
  const fingerprint = (key) => createHash("sha256").update(key).digest("hex").slice(0, 16);
  const account = fingerprint("mock-liblib");
  const gpt = fingerprint("mock-gpt");
  const save = (i, credentialFingerprint, output, extra = {}) =>
    store.saveTask(
      task(i, {
        input: { provider: credentialFingerprint === gpt ? "openai" : "liblib" },
        output,
        credentialFingerprint,
        ...extra,
      }),
    );
  save(1, account, { pointsCost: 7, accountBalance: 42 }, { archived: true });
  save(2, account, { pointsCost: 0, accountBalance: 0 });
  save(3, account, { pointsCost: true, accountBalance: false });
  save(4, account, { pointsCost: 123 }, { legacySimulation: true });
  save(5, fingerprint("other"), { pointsCost: 100, accountBalance: 300 });
  save(6, gpt, { costUSD: 0.0015 }, { archived: true });
  save(7, gpt, { costUSD: "3.99" });
  save(8, gpt, { costUSD: -1 }, { startedAt: null });
  const reads = t.mock.method(store, "tasks");
  const {
    providers: [liblib, openai],
  } = await balances.read({
    accessKey: "mock-liblib",
    secretKey: "mock-secret",
    openaiApiKey: "mock-gpt",
  });
  assert.equal(liblib.balance, 0);
  assert.equal(liblib.status, "stale");
  assert.deepEqual([liblib.spent, liblib.spentTaskCount, liblib.unsettledTaskCount], [7, 2, 1]);
  assert.deepEqual(
    [openai.spent, openai.spentTaskCount, openai.unsettledTaskCount],
    [0.0015, 1, 1],
  );
  assert.equal(reads.mock.callCount(), 0);
});
