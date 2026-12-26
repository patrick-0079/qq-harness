import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
// Pass the image-console folder of a trusted reference checkout. Both versions
// use separate temporary databases with the same data, clock and mock services.
const current = fileURLToPath(new URL("../", import.meta.url));
if (!process.argv[2]) throw new Error("请指定可信基准版本的 image-console 源码目录");
const baseline = fs.realpathSync(process.argv[2]);
if (
  baseline === fs.realpathSync(current) ||
  JSON.parse(fs.readFileSync(path.join(baseline, "package.json"), "utf8")).name !== "image-console"
)
  throw new Error("需要另一个版本的 Image Console");
const dirs = [baseline, current];
let now = 1750000000000;
const key = (str) => createHash("sha256").update(str).digest("hex").slice(0, 16);
const clock = () => now;
const specifications = [
  ["g", 2, 5],
  ["s1", 15, 8],
  ["s2", 300, 20],
  ["unknown", 1, 2],
].map(([key, windowMinutes, maxImages]) => ({ key, label: key, windowMinutes, maxImages }));
const statuses = [
  "queued",
  "preparing",
  "submitting",
  "running",
  "attention",
  "unknown",
  "cancelled",
  "failed",
  "succeeded",
];
const settings = { accessKey: "synthetic-a", secretKey: "", openaiApiKey: "synthetic-b" };
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-parity-qa-"));
const instances = [];
let checks = 0;
async function verify(f) {
  const results = await Promise.all(instances.map(f));
  assert.deepEqual(results[1], results[0]);
  checks++;
}
const seed = 1750000000000;
function task(i) {
  const id = "synth-" + i,
    createdAt = seed - Math.floor(i / 8) * 30000;
  const scope = "s" + (i % 4);
  const status = statuses[(i * 7 + Math.floor(i / 33)) % statuses.length];
  const provider = i % 4 === 1 ? "openai" : "liblib";
  const submittedAt = [null, 0, createdAt, seed - 120000, seed - 119999, seed - 120001, undefined][
    i % 7
  ];
  const integration = {
    model: "star3",
    charged: i % 6 !== 0,
    limits: specifications.filter((q) => q.key === "g" || q.key === scope),
    submittedAt,
  };
  return {
    id,
    createdAt,
    updatedAt: createdAt,
    status,
    archived: i % 8 === 0,
    title: "冬日Étoile-" + i,
    tags: ["FROST", scope, scope],
    remoteId: i % 5 ? "ref-" + i : undefined,
    legacySimulation: i % 13 === 0,
    input: {
      provider,
      body: { prompt: "模拟用例 " + (i % 5), model: "star3", body: "文".repeat(128) },
    },
    output: {
      pointsCost: i % 5 === 0 ? null : i % 4 === 1 ? undefined : (i % 15) - 1,
      costUSD: i % 8 === 1 ? i * 0.0021 : undefined,
    },
    archiveStatus: ["partial", "failed", "complete", "working"][i % 4],
    lastError: i % 5 === 0 ? "提交需要恢复测试" : undefined,
    origin:
      i % 17
        ? {
            clientId: i % 3 ? "test" : "other",
            instanceId: i % 11 ? "A" : "B",
            scope,
            requestId: "req-" + i,
          }
        : undefined,
    startedAt: i % 6 === 0 ? null : createdAt + 800,
    finishedAt: i % 9 ? createdAt + 3333 : undefined,
    credentialFingerprint: key(
      i % 9 === 0 ? "wrong" : provider === "openai" ? "synthetic-b" : "synthetic-a",
    ),
    integration,
  };
}
async function round() {
  for (const scope of [undefined, "s0", "s1", "s2", "s3", "none"]) {
    for (const limits of [[], specifications])
      await verify((x) =>
        x.generation.status({ clientId: "test", instanceId: "A", scope, limits }),
      );
  }
  for (const clientId of ["test", "other", "missing"])
    for (const instanceId of ["B", "C"])
      await verify((x) => x.generation.status({ clientId, instanceId, limits: specifications }));
  for (const status of ["", "active", ...statuses, "bad"])
    for (const p of [
      {},
      { limit: 53, offset: 7 },
      { limit: 100, offset: 351 },
      { q: "ÉTOILE-2" },
      { q: "模拟用例 2", limit: 6, offset: 2 },
      { q: "ref-5", tag: "s1" },
      { tag: "s2" },
      { tag: "frost" },
      { q: "FROST" },
      { q: "SYNTH-80" },
    ])
      await verify((x) => x.manager.snapshot({ status, ...p }));
  await verify((x) => x.balance.read(settings));
  await verify((x) => x.store.unfinishedCounts());
  await verify((x) => x.store.nextQueued());
  for (const q of specifications) await verify((x) => x.generation.budget(q));
}
try {
  for (const [i, dir] of dirs.entries()) {
    const load = (name) => import(pathToFileURL(path.resolve(dir, "src", name + ".js")).href);
    const [{ Store }, { defaults }, { TaskManager }, { GenerationService }, { BalanceService }] =
      await Promise.all(["store", "config", "manager", "generation", "balance"].map(load));
    const store = new Store(path.join(temp, String(i)), { ...defaults, paused: true });
    const instance = { store };
    instances.push(instance);
    instance.manager = new TaskManager(store, {
      env: {},
      clock,
      providerFactory() {
        throw Error("network disabled");
      },
    });
    instance.generation = new GenerationService(instance.manager, { backend: "mock" });
    instance.balance = new BalanceService(instance.manager, {
      clock,
      fetchImpl() {
        throw Error("network disabled");
      },
    });
  }

  await round();
  for (const x of instances)
    x.store.transaction(() => {
      for (let i = 0; i < 720; i++) x.store.saveTask(task(i));
    });
  await round();
  for (const x of instances) {
    assert.throws(
      () =>
        x.store.transaction(() => {
          x.store.saveTask(task(720));
          x.manager.snapshot();
          throw Error("rollback sentinel");
        }),
      /rollback sentinel/,
    );
    x.store.transaction(() => {
      for (let i = 0; i < 240; i += 3)
        x.store.saveTask({ ...task(i), status: "succeeded", archived: i % 5 === 0 });
    });
    x.generation.updateConstraints("test", "A", "s1", specifications.slice(0, 2));
  }
  await round();
  for (const delta of [1, 60000, 120000, 15 * 60000, 24 * 3600000]) {
    now = seed + delta;
    await round();
  }
  console.log("Field-level comparison successful", checks, "pairwise checks, 720 synthetic tasks.");
} finally {
  for (const x of instances) {
    await x.balance?.close();
    await x.manager?.stop();
    x.store.close();
  }
  const actual = fs.realpathSync(temp);
  if (
    path.dirname(actual) === fs.realpathSync(os.tmpdir()) &&
    path.basename(actual).startsWith("harness-parity-qa-")
  )
    fs.rmSync(actual, { recursive: true, force: true });
}
