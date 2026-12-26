import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { migrateQqHarness } from "../liblib-legacy-migration.mjs";
import { Store } from "../../image-console/src/store.js";
import { defaults } from "../../image-console/src/config.js";

test("offline import preserves IDs, files, billing and sends; repeat import never recreates or notifies", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "liblib-migration-"));
  let result;
  t.after(() => {
    result?.close();
    const resolved = fs.realpathSync(root);
    if (
      path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(resolved).startsWith("liblib-migration-")
    )
      throw Error("临时目录越界");
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const source = path.join(root, "host"),
    target = path.join(root, "console");
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  const q = { windowMinutes: 60, maxImages: 10 };
  fs.writeFileSync(
    path.join(source, "config.json"),
    JSON.stringify({
      imageGeneration: {
        enabled: true,
        accessKey: "fixture-ak",
        secretKey: "fixture-sk",
        quota: q,
        chatQuota: q,
      },
      defaults: { imageGeneration: { enabled: false, quota: null } },
      profiles: {
        "group:1": {
          imageGeneration: {
            enabled: true,
            quota: { windowMinutes: 5, maxImages: 2 },
          },
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(source, "harness.lock"),
    JSON.stringify({ pid: process.pid }),
  );
  fs.writeFileSync(
    path.join(target, "config.json"),
    JSON.stringify({ accessKey: "fixture-ak", secretKey: "fixture-sk" }),
  );
  const store = new Store(target, { ...defaults, maxConcurrency: 7 });
  const manual = randomUUID();
  store.saveTask({
    id: manual,
    status: "succeeded",
    createdAt: 1,
    updatedAt: 1,
  });
  store.close();
  const id = randomUUID(),
    bytes = Buffer.from("archived-original-image");
  const file = path.join(source, "image-generation/tasks", id, "image.png");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  const task = {
    id,
    runId: randomUUID(),
    chatKey: "group:1",
    model: "star3",
    state: "succeeded",
    charged: true,
    submittedAt: Date.now(),
    pointsCost: 3,
    delivery: "sent",
    messageId: "already-sent",
    artifact: {
      file: "tasks/" + id + "/image.png",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      mime: "image/png",
    },
    request: {
      rawPrompt: "cat",
      prompt: "cat safe",
      promptInjection: "safe",
      aspect: "square",
      createdAt: Date.now(),
    },
  };
  const db = new DatabaseSync(path.join(source, "harness.sqlite"));
  db.exec(
    "CREATE TABLE plugin_state(namespace TEXT,key TEXT,payload TEXT,PRIMARY KEY(namespace,key))",
  );
  db.prepare("INSERT INTO plugin_state VALUES(?,?,?)").run(
    "image-generation",
    "ledger",
    JSON.stringify({ version: 1, tasks: [task] }),
  );
  db.close();
  const options = {
    harnessDataDir: source,
    consoleDataDir: target,
    backupDirectory: path.join(root, "backup"),
    apply: true,
  };
  assert.equal((await migrateQqHarness({ ...options, apply: false })).tasks, 1);
  assert.equal((await migrateQqHarness(options)).imported, 1);
  assert.equal((await migrateQqHarness(options)).imported, 0);
  result = new Store(target, defaults);
  assert.equal(result.tasks().length, 2);
  assert.ok(result.getTask(manual));
  const imported = result.getTask(id);
  assert.equal(imported.integration.charged, true);
  assert.equal(imported.integration.submittedAt, task.submittedAt);
  assert.equal(imported.callback, null);
  assert.deepEqual(fs.readFileSync(imported.files[0].path), bytes);
  assert.equal(result.getMeta("settings").maxConcurrency, 7);
  const config = JSON.parse(fs.readFileSync(path.join(source, "config.json")));
  assert.equal(config.imageGeneration.accessKey, undefined);
  assert.equal(config.profiles["group:1"].imageGeneration.enabled, true);
  const host = new DatabaseSync(path.join(source, "harness.sqlite"), {
    readOnly: true,
  });
  const bridge = JSON.parse(
    host.prepare("SELECT payload FROM plugin_state WHERE key='bridge'").get()
      .payload,
  );
  host.close();
  assert.equal(bridge.bindings[0].taskId, id);
  assert.equal(bridge.bindings[0].delivery, "sent");
  assert.equal(bridge.bindings[0].autoSend, false);
});
