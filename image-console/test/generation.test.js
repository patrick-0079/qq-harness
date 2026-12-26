import sharp from "sharp";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createApplication } from "../src/server.js";
import { defaults } from "../src/config.js";
import { imageModels } from "../src/image-catalog.js";
import { modelRequest } from "../src/image-models.js";

async function fixture(t, generationOptions) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "liblib-generation-test-"),
  );
  const app = createApplication({
    directory,
    port: 0,
    generationOptions,
    initialSettings: {
      ...defaults,
      accessKey: "mock-ak",
      secretKey: "mock-sk",
      paused: true,
    },
    managerOptions: {
      env: {},
      providerFactory: () => ({
        submit: async () => "mock-remote",
        query: async () => ({
          generateStatus: 6,
          generateMsg: "[-1]执行异常",
          pointsCost: null,
        }),
      }),
    },
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const url = await app.listen();
  const q = { windowMinutes: 60, maxImages: 2 };
  const limits = (scope) => [
    { key: "app", label: "全局", ...q },
    ...(scope ? [{ key: scope, label: "范围", ...q, maxImages: 1 }] : []),
  ];
  const input = (requestId, scope = "project:1") => ({
    instanceId: "fixture",
    clientId: "example-client",
    correlationId: "fixture-run",
    requestId,
    scope,
    tags: ["example-client", scope],
    limits: limits(scope),
    prompt: "cat",
  });
  const status = (scope) => {
    const value = app.integration.status({
      clientId: "example-client",
      instanceId: "fixture",
      scope,
      limits: limits(scope),
    });
    return { ...value, global: value.limits[0] };
  };
  return { ...app, url, directory, input, status };
}
test("status avoids full history reads, preserves global FIFO and includes archived charges only in quotas", async (t) => {
  const f = await fixture(t);
  const a = await f.integration.create(f.input("a"));
  const b = await f.integration.create(f.input("b", "project:2"));
  assert.equal(f.status("project:2").tasks[0].queuePosition, 2);
  f.store.saveTask({ ...a, archived: true });
  assert.equal((await f.integration.create(f.input("a"))).id, a.id);
  const reads = t.mock.method(f.store, "tasks");
  const status = f.status("project:2");
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(status.global.used, 2);
  assert.equal(status.queue.queued, 1);
  assert.equal(status.tasks[0].queuePosition, 1);
  assert.equal(f.store.nextQueued().id, b.id);
  assert.deepEqual(f.store.unfinishedCounts(), { queued: 1 });
});
test("Generic task API reserves both budgets atomically, deduplicates and isolates scope", async (t) => {
  const f = await fixture(t),
    a = await f.integration.create(f.input("a"));
  assert.equal((await f.integration.create(f.input("a"))).id, a.id);
  await assert.rejects(
    () => f.integration.create({ ...f.input("a"), prompt: "dog" }),
    /不同内容/,
  );
  await assert.rejects(
    () => f.integration.create(f.input("b")),
    /范围生图额度不足/,
  );
  await f.integration.create(f.input("c", "project:2"));
  await assert.rejects(
    () => f.integration.create(f.input("d", "project:3")),
    /全局生图额度不足/,
  );
  assert.equal(f.status("project:1").tasks.length, 1);
  assert.throws(
    () => f.integration.require(a.id, "example-client", "fixture", "project:2"),
    /当前范围/,
  );
  assert.throws(
    () => f.integration.require(a.id, "example-client", "other", "project:1"),
    /当前范围/,
  );
  const response = await fetch(
    f.url +
      "/api/generation/tasks/" +
      a.id +
      "?clientId=example-client&instanceId=fixture&scope=project:2",
  );
  assert.equal(response.status, 404);
});
test("generation prompt policy is generic, editable and archived; unknown application settings are rejected", async (t) => {
  const f = await fixture(t);
  f.integration.configure({ promptInjection: "safe watercolor" });
  assert.throws(
    () =>
      f.integration.configure({
        agentPrompts: { generate: "application policy" },
      }),
    /未知/,
  );
  const task = await f.integration.create(f.input("a"));
  assert.match(task.integration.prompt, /safe watercolor/);
  assert.equal(
    JSON.parse(
      fs.readFileSync(path.join(f.directory, "tasks", task.id, "request.json")),
    ).request.rawPrompt,
    "cat",
  );
  f.integration.configure({ promptInjection: "" });
  assert.equal(
    (await f.integration.create(f.input("b", "project:2"))).integration.prompt,
    "cat",
  );
});

test("cancel and zero cost refund; unknown billing stays reserved within the rolling window", async (t) => {
  const f = await fixture(t),
    a = await f.integration.create(f.input("a"));
  f.manager.cancel(a.id);
  assert.equal(f.status().global.used, 0);
  const b = await f.integration.create(f.input("b"));
  f.manager.update(b, {
    status: "failed",
    output: { pointsCost: null },
    integration: { ...b.integration, submittedAt: Date.now() },
  });
  assert.equal(f.status().global.used, 1);
  f.manager.update(b, { output: { pointsCost: 0 } });
  assert.equal(f.status().global.used, 0);
  const c = await f.integration.create(f.input("c"));
  const now = Date.now();
  f.manager.update(c, {
    status: "unknown",
    integration: { ...c.integration, submittedAt: now },
  });
  f.manager.clock = () => now + 3600001;
  assert.equal(f.status().global.used, 0);
  assert.equal(f.status().queue.active, 1);
});

test("Normalized image output without approved images is a failure and preserves unknown billing", async (t) => {
  const f = await fixture(t),
    task = await f.integration.create(f.input("audit"));
  const provider = f.manager.providerFactory;
  f.manager.providerFactory = () => ({
    query: async () => ({
      generateStatus: 5,
      pointsCost: null,
      images: [{ imageUrl: "https://fixture.invalid/a.png", auditStatus: 2 }],
    }),
  });
  task.remoteId = "known-remote";
  task.startedAt = Date.now();
  await f.manager.poll(
    task,
    new AbortController().signal,
    f.manager.settings(),
  );
  const current = f.manager.require(task.id);
  assert.equal(current.status, "failed");
  assert.equal(current.integration.charged, true);
  assert.equal(current.errorCode, "AUDIT_NOT_APPROVED");
  f.manager.providerFactory = provider;
});
test("all 12 models retain generation modes, safe dimensions and fixed one-image requests", () => {
  assert.equal(imageModels.filter(m => m.provider !== 'openai').length, 12);
  for (const model of imageModels.filter(m=>m.provider !== 'openai'))
    for (const editing of [false, true]) {
      if (!model[editing ? "image" : "text"]) continue;
      const r = modelRequest({
        model: model.id,
        aspect: "portrait",
        prompt: "cat",
        ...(editing ? { sourceImage: "https://fixture.invalid/a.png" } : {}),
      });
      assert.equal(r.body.generateParams.imgCount, 1);
      assert.ok(r.path.startsWith("/api/generate/"));
    }
});

test("chat tags support exact and fuzzy HTTP queries and isolates arbitrary same-number scopes", async (t) => {
  const f = await fixture(t);
  const group = await f.integration.create(
    f.input("tag-group", "project:123456"),
  );
  const direct = await f.integration.create(
    f.input("tag-private", "user:123456"),
  );

  const query = async (params) =>
    (await fetch(f.url + "/api/state?" + new URLSearchParams(params))).json();
  assert.deepEqual(
    (await query({ tag: "project:123456" })).tasks.map((t) => t.id),
    [group.id],
  );
  assert.deepEqual(
    (await query({ tag: "user:123456" })).tasks.map((t) => t.id),
    [direct.id],
  );
  assert.equal((await query({ q: "2345" })).tasks.length, 2);
  assert.equal((await query({ tag: "project:2345" })).tasks.length, 0);
  const detail = await (await fetch(f.url + "/api/tasks/" + group.id)).json();
  assert.deepEqual(detail.tags, ["example-client", "project:123456"]);
  assert.deepEqual(f.status("project:123456").tasks[0].tags, detail.tags);
});

test("pending task constraints can be lowered without resetting history or the charged ledger", async (t) => {
  const f = await fixture(t),
    task = await f.integration.create(f.input("a"));
  await f.integration.create(f.input("b", "project:2"));
  f.integration.updateConstraints("example-client", "fixture", "project:1", [
    { key: "app", label: "total", windowMinutes: 60, maxImages: 1 },
  ]);
  assert.throws(() => f.integration.assertReservation(task), /额度已调整/);
  assert.equal(f.store.tasks().length, 2);
});

test("settings has its own document and no application-specific pages, APIs or policy metadata", async (t) => {
  const f = await fixture(t);
  const settings = await fetch(f.url + "/settings");
  assert.equal(settings.status, 200);
  const html = await settings.text();
  assert.match(html, /settings-form/);
  assert.match(html, /src="\/settings.js"/);
  assert.doesNotMatch(html, /<dialog|QQ|Agent|chatQuota|hostDirectory/);
  assert.equal(
    (await fetch(f.url + "/api/unknown-client/settings")).status,
    404,
  );
  assert.deepEqual(Object.keys(f.integration.settings()).sort(), [
    "imageModel",
    "openaiQuality",
    "promptInjection",
    "textModel",
  ]);
});

test("task list exposes the recorded model, identifies raw model tiers, and retains zero or unknown costs", async (t) => {
  const f = await fixture(t);
  const recorded = await f.integration.create({
    ...f.input("model"),
    model: "kontext-max",
  });
  f.manager.update(recorded, {
    status: "failed",
    output: { pointsCost: 12.5 },
  });
  const raw = (
    params,
    templateUuid = "86c58ea26e9a45bd9f562c6306c17c0f",
    submitPath = "/api/generate/smart-img1/generate",
  ) =>
    f.manager.create([
      {
        preset: "raw",
        submitPath,
        statusPath: "/api/generate/status",
        body: {
          templateUuid,
          generateParams: { prompt: "fixture", ...params },
        },
      },
    ])[0];
  const zero = raw({ quality: "turbo" });
  f.manager.update(zero, { status: "failed", output: { pointsCost: 0 } });
  const unknown = raw({ quality: "unrecognized-tier" });
  const seedream = raw(
    { model: "doubao-seedream-4-5-251128" },
    "0b6bad2fd350433ebb5abc7eb91f2ec9",
    "/api/generate/seedreamV4",
  );
  const response = await fetch(f.url + "/api/state");
  const tasks = (await response.json()).tasks,
    byId = new Map(tasks.map((task) => [task.id, task]));
  assert.equal(byId.get(recorded.id).modelName, "F.1 Kontext Max");
  assert.equal(byId.get(recorded.id).pointsCost, 12.5);
  assert.equal(byId.get(zero.id).modelName, "IMG1 · turbo");
  assert.equal(byId.get(zero.id).pointsCost, 0);
  assert.equal(byId.get(unknown.id).model, null);
  assert.equal(byId.get(unknown.id).modelName, "未记录 / 无法识别");
  assert.equal(byId.get(unknown.id).pointsCost, undefined);
  assert.equal(byId.get(seedream.id).modelName, "LibDream 4.5 / Seedream 4.5");
});

test("direction priority uses explicit user choice, otherwise the image, otherwise one stable random choice", async (t) => {
  let choices = 0;
  const f = await fixture(t, {
    randomDirection: () => (++choices % 2 ? "landscape" : "portrait"),
  });
  // A legacy default must not influence a new task or reappear in settings.
  f.store.setMeta("generation", {
    ...f.integration.settings(),
    aspect: "square",
  });
  assert.equal(f.integration.settings().aspect, undefined);
  assert.throws(() => f.integration.configure({ aspect: "portrait" }), /未知/);
  const input = (requestId) => ({ ...f.input(requestId), limits: [] });
  const a = await f.integration.create(input("random-a"));
  assert.equal(a.integration.aspect, "landscape");
  assert.equal(a.integration.aspectSource, "random");
  assert.equal((await f.integration.create(input("random-a"))).id, a.id);
  assert.equal(choices, 1);
  const b = await f.integration.create(input("random-b"));
  assert.equal(b.integration.aspect, "portrait");
  assert.equal(choices, 2);
  const explicit = await f.integration.create({
    ...input("explicit"),
    aspect: "square",
  });
  assert.equal(explicit.integration.aspect, "square");
  assert.equal(explicit.integration.aspectSource, "user");
  assert.equal(choices, 2);
  for (const [width, height, aspect] of [
    [669, 912, "portrait"],
    [912, 669, "landscape"],
    [128, 128, "square"],
  ]) {
    const reference = (
      await sharp({
        create: { width, height, channels: 3, background: "#135724" },
      })
        .png()
        .toBuffer()
    ).toString("base64");
    const task = await f.integration.create({
      ...input("image-" + aspect),
      reference,
    });
    assert.equal(task.integration.aspect, aspect);
    assert.equal(task.integration.aspectSource, "reference");
    let uploaded;
    await f.integration.prepare(task, new AbortController().signal, {
      upload: async (bytes) => {
        uploaded = await sharp(bytes).metadata();
        const stats = await sharp(bytes).stats();
        assert.equal(stats.channels[0].max, 19);
        assert.equal(stats.channels[0].min, 19);
        return "https://fixture.invalid/reference.png";
      },
    });
    assert.equal(uploaded.width, width);
    assert.equal(uploaded.height, height);
    assert.equal(choices, 2);
    if (aspect === "portrait") {
      const changed = await f.integration.create({
        ...input("image-explicit"),
        reference,
        aspect: "landscape",
      });
      assert.equal(changed.integration.aspect, "landscape");
      assert.equal(changed.integration.aspectSource, "user");
      await f.integration.prepare(changed, new AbortController().signal, {
        upload: async (bytes) => {
          const info = await sharp(bytes).metadata(),
            stats = await sharp(bytes).stats();
          assert.equal(info.width, 1280);
          assert.equal(info.height, 720);
          assert.equal(stats.channels[0].min, 19);
          assert.equal(stats.channels[0].max, 19);
          return "https://fixture.invalid/reference.png";
        },
      });
    }
  }
});

test("reference orientation accounts for EXIF and concurrent retries reserve only one task", async (t) => {
  const f = await fixture(t, {
    randomDirection: () => {
      throw Error("image task must not randomize");
    },
  });
  const bytes = await sharp({
    create: { width: 96, height: 48, channels: 3, background: "#246813" },
  })
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const input = {
    ...f.input("rotated"),
    limits: [],
    reference: bytes.toString("base64"),
  };
  const [a, b] = await Promise.all([
    f.integration.create(input),
    f.integration.create(input),
  ]);
  assert.equal(a.id, b.id);
  assert.equal(f.store.tasks().length, 1);
  assert.equal(a.integration.aspect, "portrait");
  await f.integration.prepare(a, new AbortController().signal, {
    upload: async (bytes) => {
      const info = await sharp(bytes).metadata();
      assert.equal(info.width, 48);
      assert.equal(info.height, 96);
      return "https://fixture.invalid/reference.png";
    },
  });
  await assert.rejects(
    () =>
      f.integration.create({
        ...input,
        requestId: "invalid",
        reference: Buffer.from("not an image").toString("base64"),
      }),
    /参考图片无法读取/,
  );
  assert.equal(f.store.tasks().length, 1);
});
