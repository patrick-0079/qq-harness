import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { Store } from "../src/store.js";
import { TaskManager } from "../src/manager.js";
import { GenerationService } from "../src/generation.js";
import { defaults } from "../src/config.js";
import { BalanceService } from "../src/balance.js";

// Isolate read costs from network latency, generation and filesystem writes.
const stamp = 1750000000000,
  clock = () => stamp;
const sampleCount = 21,
  scope = "demo-1";
const limits = [
  { key: "global", label: "All", windowMinutes: 60, maxImages: 50 },
  { key: scope, label: "Demo", windowMinutes: 60, maxImages: 20 },
];
const identity = { clientId: "sample", instanceId: "unit", scope, limits };
const fingerprint = createHash("sha256").update("fake-local-key").digest("hex").slice(0, 16);

const directory = mkdtempSync(join(tmpdir(), "image-read-qa-"));
let store, manager, balance;
function unexpectedCall() {
  throw new Error("基准测试不允许访问外部服务");
}
try {
  store = new Store(directory, { ...defaults, paused: true });
  manager = new TaskManager(store, { clock, env: {}, providerFactory: unexpectedCall });
  const generation = new GenerationService(manager, { backend: "mock" });
  balance = new BalanceService(manager, { clock, fetchImpl: unexpectedCall });
  const start = performance.now();
  store.transaction(() => {
    for (let i = 0; i < 5000; i++) {
      const id = "item-" + i,
        createdAt = stamp - i * 60000,
        scope = "demo-" + (i % 8);
      store.saveTask({
        id,
        createdAt,
        updatedAt: createdAt,
        startedAt: createdAt,
        finishedAt: createdAt + 100,
        status: "succeeded",
        archiveStatus: "complete",
        title: "demo-" + i,
        credentialFingerprint: fingerprint,
        input: { provider: "liblib", body: { prompt: "x".repeat(2048) } },
        output: { pointsCost: 1 },
        origin: { ...identity, scope, requestId: "req-" + i, limits: undefined },
        integration: {
          model: "star3",
          charged: true,
          submittedAt: createdAt,
          limits: [limits[0], { ...limits[1], key: scope }],
        },
      });
    }
  });
  const actions = {
    status: () => generation.status(identity),
    firstPage: () => manager.snapshot(),
    filterPage: () => manager.snapshot({ status: "succeeded", offset: 4000 }),
    budget: () => generation.budget(limits[0]),
    balance: () => balance.read({ accessKey: "fake-local-key", secretKey: "", openaiApiKey: "" }),
  };

  console.log(JSON.stringify({ rows: 5000, insertMs: Math.round(performance.now() - start) }));
  assert.deepEqual(
    actions.status().limits.map((q) => q.used),
    [60, 8],
  );
  assert.equal(actions.firstPage().tasks.length, 30);
  assert.equal(actions.filterPage().tasks[0].id, "item-4000");
  for (const [op, read] of Object.entries(actions)) {
    const samples = [];
    for (let i = 0; i < sampleCount + 3; i++) {
      const t = performance.now();
      await read();
      if (i >= 3) samples.push(performance.now() - t);
    }
    samples.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        op,
        samples: samples.length,
        p50Ms: +samples[10].toFixed(3),
        p95Ms: +samples[19].toFixed(3),
      }),
    );
  }
} finally {
  await balance?.close();
  await manager?.stop();
  store?.close();
  const actual = realpathSync(directory);
  assert.equal(dirname(actual), realpathSync(tmpdir()));
  assert.ok(basename(actual).startsWith("image-read-qa-"));
  rmSync(actual, { recursive: true, force: true });
}
