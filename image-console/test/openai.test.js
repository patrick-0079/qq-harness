import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import sharp from "sharp";
import { defaults, publicSettings, redact } from "../src/config.js";
import { Store, activeStatuses } from "../src/store.js";
import { TaskManager } from "../src/manager.js";
import { GenerationService } from "../src/generation.js";
import { AssetStorage } from "../src/assets.js";
import { openaiProvider, openaiRateLimits } from "../src/openai-provider.js";
import { openaiModels, validateOpenAIRequest } from "../src/openai-models.js";
import { modelRequest } from "../src/image-models.js";

const usage = {
  input_tokens: 30,
  input_tokens_details: { text_tokens: 10, image_tokens: 20 },
  output_tokens: 100,
  total_tokens: 130,
};
const png = await sharp({
  create: { width: 16, height: 8, channels: 3, background: "green" },
})
  .png()
  .toBuffer();
const response = () =>
  new Response(
    JSON.stringify({ data: [{ b64_json: png.toString("base64") }], usage }),
    {
      headers: {
        "content-type": "application/json",
        "x-request-id": "req-fixture",
      },
    },
  );
const gifBytes = async (frames = 3, duration = 140) => {
  const pixels = Buffer.alloc(4 * 4 * frames * 3);
  for (let i = 0; i < frames; i++) pixels.fill(i % 2 ? 40 : 225, i * 48, (i + 1) * 48);
  return sharp(pixels, { raw: { width: 4, height: 4 * frames, channels: 3, pageHeight: 4 } }).gif({ loop: 0, delay: Array(frames).fill(duration) }).toBuffer();
};
const until = async (predicate) => {
  for (let n = 0; n < 400; n++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw Error("mock task timed out");
};
function fixture(t, fetchImpl, overrides = {}) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "image-console-openai-"),
  );
  let clock = 100000;
  let store = new Store(directory, {
    ...defaults,
    openaiApiKey: "sk-fixture-not-a-real-key",
    maxConcurrency: 2,
    submitIntervalMs: 1000,
    pollIntervalMs: 1000,
    ...overrides,
  });
  let manager;
  const options = {
    env: {},
    clock: () => clock,
    providerFactory: (task, options) =>
      openaiProvider({
        ...options,
        directory,
        assets: manager.assets,
        fetchImpl,
      }),
  };
  manager = new TaskManager(store, options);
  let service = new GenerationService(manager);
  const input = (id, extra = {}) => ({
    clientId: "independent-client",
    instanceId: "fixture",
    scope: "opaque-scope",
    requestId: id,
    prompt: "a green cat",
    model: "gpt-image-2.5-flare",
    limits: [{ key: "all", label: "all", windowMinutes: 1, maxImages: 30 }],
    ...extra,
  });
  t.after(async () => {
    await manager.stop();
    store.close();
    const real = fs.realpathSync(directory);
    if (
      path.dirname(real) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(real).startsWith("image-console-openai-")
    )
      throw Error("temporary directory escape");
    fs.rmSync(real, { recursive: true, force: true });
  });
  return {
    directory,
    get store() {
      return store;
    },
    get manager() {
      return manager;
    },
    get service() {
      return service;
    },
    input,
    advance() {
      clock += 1000;
    },
    async restart() {
      await manager.stop();
      store.close();
      store = new Store(directory, defaults);
      manager = new TaskManager(store, options);
      service = new GenerationService(manager);
    },
  };
}

test("all documented GPT Image aliases and snapshots use JSON image generation and byte references without OSS", async (t) => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "image-console-openai-protocol-"),
  );
  t.after(() => {
    const real = fs.realpathSync(directory);
    if (
      path.dirname(real) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(real).startsWith("image-console-openai-")
    )
      throw Error("temporary directory escape");
    fs.rmSync(real, { recursive: true, force: true });
  });
  const traces = [];
  let calls = 0;
  const assets = new AssetStorage(directory);
  assert.equal(openaiModels.length, 11);
  for (const model of openaiModels)
    for (const editing of [false, true]) {
      const request = modelRequest({
        model: model.id,
        prompt: "a cat",
        aspect: "portrait",
        ...(editing ? { sourceImage: "reference" } : {}),
      });
      const task = {
        id: randomUUID(),
        input: {
          provider: "openai",
          submitPath: request.path,
          body: request.body,
        },
        origin: { clientId: "fixture", instanceId: "test", scope: "opaque" },
      };
      const provider = openaiProvider({
        directory,
        assets,
        settings: () => ({
          ...defaults,
          openaiApiKey: "sk-fixture-not-a-real-key",
        }),
        trace: (e) => traces.push(e),
        fetchImpl: async (url, options) => {
          calls++;
          assert.equal(
            url,
            "https://api.openai.com/v1/images/" +
              (editing ? "edits" : "generations"),
          );
          assert.equal(options.redirect, "error");
          assert.equal(
            options.headers.Authorization,
            "Bearer sk-fixture-not-a-real-key",
          );
          const body = JSON.parse(options.body);
          assert.equal(body.model, model.id);
          assert.equal(body.size, "1024x1536");
          assert.equal(body.quality, "auto");
          assert.equal(Number(body.n), 1);
          assert.equal(body.moderation, "auto");
          assert.match(body.safety_identifier, /^[a-f0-9]{64}$/);
          assert.equal(Object.hasOwn(body, "response_format"), false);
          assert.equal(Object.hasOwn(body, "input_fidelity"), false);
          if (editing)
            assert.deepEqual(
              Buffer.from(body.images[0].image_url.split(",")[1], "base64"),
              png,
            );
          return response();
        },
      });
      if (editing) await provider.upload(png, new AbortController().signal);
      const result = await provider.submit(task, new AbortController().signal);
      assert.equal(result.files.length, 1);
      assert.equal(
        result.files[0].sha256,
        createHash("sha256").update(png).digest("hex"),
      );
      assert.ok(
        fs.existsSync(
          path.join(directory, "tasks", task.id, "openai-result.json"),
        ),
      );
      // Recovering an already saved result never calls the paid endpoint again.
      assert.equal(
        (await provider.submit(task, new AbortController().signal)).remoteId,
        result.remoteId,
      );
    }
  assert.equal(calls, 22);
  const logs = JSON.stringify(traces);
  assert.ok(!logs.includes("sk-fixture-not-a-real-key"));
  assert.ok(!logs.includes(png.toString("base64")));
  assert.ok(!logs.includes("Authorization"));
});

test("GPT Image local admission validates model, quality and dimensions before submission", () => {
  const body = { model: "gpt-image-2.5-sunburst", prompt: "cat" };
  for (const quality of ["low", "medium", "high", "xhigh", "max", "auto"])
    assert.equal(validateOpenAIRequest({ ...body, quality }).quality, quality);
  assert.throws(
    () => validateOpenAIRequest({ ...body, model: "gpt-image-1" }),
    /下线/,
  );
  assert.throws(
    () =>
      validateOpenAIRequest({
        ...body,
        model: "gpt-image-1-mini",
        quality: "max",
      }),
    /质量/,
  );
  assert.throws(
    () => validateOpenAIRequest({ ...body, size: "1233x987" }),
    /尺寸/,
  );
  assert.throws(
    () => validateOpenAIRequest({ ...body, size: "3840x3840" }),
    /尺寸/,
  );
  assert.equal(
    validateOpenAIRequest({ ...body, moderation: "low" }).moderation,
    "low",
  );
  assert.throws(
    () => validateOpenAIRequest({ ...body, response_format: "url" }),
    /参数/,
  );
  assert.equal(
    validateOpenAIRequest({ ...body, size: "3840x2160" }).size,
    "3840x2160",
  );
});

test('2.6 text and reference GIF requests preserve all animation bytes, timing and durable receipts', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'image-console-gif-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const gif = await gifBytes();
  const assets = new AssetStorage(directory);
  for (const model of ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare']) for (const editing of [false, true]) {
    let calls = 0;
    const request = modelRequest({ model, prompt: 'a blinking cat', aspect: 'square', outputFormat: 'gif', frameCount: 3, frameDurationMs: 140, complexity: 'low', ...(editing ? { sourceImage: 'reference' } : {}) });
    const task = { id: randomUUID(), input: { provider: 'openai', submitPath: request.path, body: request.body } };
    const provider = openaiProvider({ directory, assets, settings: () => ({ ...defaults, openaiApiKey: 'sk-fixture-only' }), trace() {}, fetchImpl: async (url, options) => {
      calls++; const body = JSON.parse(options.body);
      assert.equal(url.endsWith(editing ? '/edits' : '/generations'), true);
      assert.equal(body.output_format, 'gif'); assert.equal(body.frame_count, 3); assert.equal(body.frame_duration_ms, 140); assert.equal(body.complexity, 'low'); assert.equal(body.n, 1);
      if (editing) assert.equal(body.images.length, 1);
      return new Response(JSON.stringify({ data: [{ b64_json: gif.toString('base64') }], usage }), { headers: { 'content-type': 'application/json' } });
    } });
    if (editing) await provider.upload(png, new AbortController().signal);
    const result = await provider.submit(task, new AbortController().signal);
    const file = result.files[0]; assert.equal(file.contentType, 'image/gif'); assert.match(file.filename, /\.gif$/); assert.equal(file.frames, 3); assert.equal(file.durationMs, 420); assert.equal(file.loop, 0);
    assert.deepEqual(fs.readFileSync(file.path), gif);
    assert.equal((await sharp(fs.readFileSync(file.path), { animated: true }).metadata()).pages, 3);
    assert.equal((await provider.submit(task, new AbortController().signal)).files[0].sha256, file.sha256); assert.equal(calls, 1);
  }
  await assert.rejects(assets.saveBytes(randomUUID(), await gifBytes(17), new AbortController().signal), /2–16/);
});

test('GIF admission rejects incompatible formats and parameters before reserving or sending requests', async t => {
  const base = { model: 'gpt-image-2.6-flare', prompt: 'cat', output_format: 'gif' };
  assert.equal(validateOpenAIRequest({ ...base, frame_count: 16, frame_duration_ms: 2000, size: '256x256', quality: 'max' }).output_format, 'gif');
  for (const bad of [{ frame_count: 1 }, { frame_count: 17 }, { frame_count: 2.5 }, { frame_duration_ms: 19 }, { frame_duration_ms: 2001 }, { stream: true }, { partial_images: 1 }, { output_compression: 80 }, { background: 'transparent' }, { size: '257x256' }, { model: 'gpt-image-2.5-flare' }])
    assert.throws(() => validateOpenAIRequest({ ...base, ...bad }));
  assert.throws(() => validateOpenAIRequest({ model: base.model, prompt: 'cat', frame_count: 3 }));
  assert.throws(() => validateOpenAIRequest({ model: 'gpt-image-2.5-flare', prompt: 'cat', complexity: 'low' }));
  const f = fixture(t, async () => { throw Error('paid request must not run'); });
  await assert.rejects(f.service.create(f.input('bad-gif-mask', { model: base.model, outputFormat: 'gif', reference: png.toString('base64'), mask: png.toString('base64') })), /GIF/);
  assert.equal(f.store.tasks().length, 0);
});

test('generic API archives GIF options, consumes one task slot and respects the configured image model', async t => {
  const gif = await gifBytes(); let calls = 0;
  const f = fixture(t, async (_url, options) => { calls++; const body = JSON.parse(options.body); assert.equal(body.model, 'gpt-image-2.6-flare'); assert.equal(body.size, 'auto'); return new Response(JSON.stringify({ data: [{ b64_json: gif.toString('base64') }], usage })); });
  f.service.configure({ textModel: 'gpt-image-2.6-flare', imageModel: 'gpt-image-2.6-flare' });
  const input = f.input('gif-queued', { model: undefined, outputFormat: 'gif', frameCount: 3, frameDurationMs: 140, complexity: 'medium', size: 'auto' });
  const task = await f.service.create(input);
  await until(() => f.store.getTask(task.id).status === 'succeeded');
  const saved = f.store.getTask(task.id);
  assert.equal(saved.input.body.size, 'auto'); assert.equal(saved.integration.model, 'gpt-image-2.6-flare'); assert.equal(saved.integration.charged, true);
  assert.deepEqual(saved.integration.options, { outputFormat: 'gif', frameCount: 3, frameDurationMs: 140, complexity: 'medium' });
  assert.equal((await f.service.create(input)).id, task.id);
  f.advance();
  const edit = await f.service.create({ ...input, requestId: 'gif-auto-edit', reference: png.toString('base64') });
  await until(() => f.store.getTask(edit.id).status === 'succeeded');
  assert.equal(calls, 2);
});

test("synchronous image requests honor concurrency and FIFO without serializing full generation time", async (t) => {
  const gates = [];
  const starts = [];
  const f = fixture(
    t,
    async (url, options) =>
      new Promise((resolve, reject) => {
        starts.push(f.manager.clock());
        gates.push(() => resolve(response()));
        options.signal.addEventListener(
          "abort",
          () => reject(Error("stopped")),
          { once: true },
        );
      }),
  );
  const tasks = await Promise.all(
    ["one", "two", "three"].map((id) => f.service.create(f.input(id))),
  );
  await until(() => gates.length === 1);
  f.advance();
  f.manager.tick();
  await until(() => gates.length === 2);
  assert.equal(f.store.tasks(activeStatuses).length, 2);
  assert.equal(f.store.tasks(["queued"]).length, 1);
  assert.equal(starts[1] - starts[0], 1000);
  gates[0]();
  await until(() => f.store.getTask(tasks[0].id).status === "succeeded");
  f.advance();
  f.manager.tick();
  await until(() => gates.length === 3);
  gates[1]();
  gates[2]();
  await f.manager.idle();
  assert.equal(f.store.tasks(["succeeded"]).length, 3);
  const task = f.store.getTask(tasks[0].id),
    dto = f.service.dto(task);
  assert.equal(task.integration.charged, true);
  assert.equal(dto.archived, true);
  assert.equal(dto.costUSD, 0.00321);
  assert.equal(dto.pointsCost, undefined);
  assert.deepEqual(dto.usage, usage);
  assert.ok(
    fs.existsSync(path.join(f.directory, "tasks", task.id, "request.json")),
  );
  const snapshot = f.manager.snapshot();
  assert.equal(snapshot.tasks[0].provider, "openai");
  assert.equal(snapshot.tasks[0].costUSD, 0.00321);
  f.store.saveTask({
    ...task,
    status: "submitting",
    finishedAt: null,
    files: [],
    output: null,
    remoteId: null,
  });
  await f.restart();
  assert.equal(f.store.getTask(task.id).status, "succeeded");
  assert.equal(gates.length, 3);
});

test("unconfirmed OpenAI submission retains quota and concurrency across restart without another POST", async (t) => {
  let calls = 0;
  const f = fixture(
    t,
    async () => {
      calls++;
      throw Error("network loss");
    },
    { maxConcurrency: 1 },
  );
  const task = await f.service.create(f.input("unknown"));
  await f.manager.idle();
  assert.equal(f.store.getTask(task.id).status, "unknown");
  assert.equal(f.store.getTask(task.id).integration.charged, true);
  await f.service.create(f.input("queued"));
  await f.restart();
  f.advance();
  f.manager.tick();
  await f.manager.idle();
  assert.equal(calls, 1);
  assert.equal(f.store.tasks(["queued"]).length, 1);
});

test("hard timeout releases OpenAI concurrency without refunding unknown billing or retrying the original request", async t => {
  let calls = 0;
  const f = fixture(t, async () => {
    calls++;
    throw new TypeError('lost response', { cause: Object.assign(new Error('socket'), { code: 'ECONNRESET' }) });
  }, { maxConcurrency: 1, generationTimeoutMs: 10000 });
  const first = await f.service.create(f.input('timeout-first'));
  await f.manager.idle();
  const unknown = f.manager.detail(first.id);
  assert.equal(unknown.status, 'unknown');
  assert.match(unknown.failureReason, /ECONNRESET.*是否接单及费用待确认/);
  assert.equal(f.manager.snapshot({ status: 'unknown' }).tasks[0].failureReason, unknown.failureReason);
  assert.equal(f.service.dto(unknown).failure.message, unknown.failureReason);
  await f.service.create(f.input('timeout-next'));
  for (let i = 0; i < 10; i++) f.advance();
  f.manager.tick(); await f.manager.idle();
  assert.equal(f.store.getTask(first.id).status, 'failed');
  assert.equal(f.store.getTask(first.id).errorCode, 'TASK_TIMEOUT');
  assert.equal(f.store.getTask(first.id).integration.charged, true);
  assert.match(f.manager.detail(first.id).failureReason, /ECONNRESET.*任务执行超过10秒.*费用尚未确认/);
  assert.equal(calls, 2);
  await f.restart(); f.manager.tick(); await f.manager.idle();
  assert.match(f.manager.detail(first.id).failureReason, /ECONNRESET/);
  assert.equal(calls, 2);
});

test("timeout before generation submission refunds reserved quota and never posts a generation", async t => {
  let uploading = false, posts = 0;
  const f = fixture(t, async () => { posts++; return response(); }, { generationTimeoutMs: 10000 });
  f.manager.providerFactory = () => ({
    upload: async (_bytes, signal) => { uploading = true; return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })); },
    submit: async () => { posts++; return 'unexpected'; },
  });
  const task = await f.service.create(f.input('upload-timeout', { reference: png.toString('base64') }));
  await until(() => uploading);
  for (let i = 0; i < 10; i++) f.advance();
  f.manager.tick(); await f.manager.idle();
  assert.equal(f.store.getTask(task.id).errorCode, 'TASK_TIMEOUT');
  assert.equal(f.store.getTask(task.id).integration.charged, false);
  assert.equal(posts, 0);
});

test("OpenAI rate headers are recorded when present and never inferred or allowed to expose arbitrary strings", async t => {
  const f = fixture(t, async () => { const r = response(); r.headers.set('x-ratelimit-limit-requests', '20'); r.headers.set('x-ratelimit-reset-requests', '3.5s'); return r; });
  const task = await f.service.create(f.input('observed-limits')); await f.manager.idle();
  assert.equal(f.store.getTask(task.id).output.rateLimits['x-ratelimit-limit-requests'], '20');
  assert.equal(f.store.getTask(task.id).output.rateLimits['x-ratelimit-reset-requests'], '3.5s');
  assert.deepEqual(openaiRateLimits(new Headers()), {});
  assert.deepEqual(openaiRateLimits(new Headers({ 'x-ratelimit-limit-tokens': 'sk-private-value', authorization: 'secret' })), {});
});

test("explicit OpenAI rejection releases reservation and never leaks credentials or provider text", async (t) => {
  const f = fixture(
    t,
    async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "invalid_api_key",
            message: "sk-fixture-not-a-real-key unsafe https://fixture.invalid",
          },
        }),
        { status: 401 },
      ),
  );
  const task = await f.service.create(f.input("rejected"));
  await f.manager.idle();
  const saved = f.store.getTask(task.id);
  assert.equal(saved.status, "failed");
  assert.equal(saved.integration.charged, false);
  const visible = JSON.stringify(f.manager.detail(task.id));
  assert.ok(!visible.includes("sk-fixture-not-a-real-key"));
  assert.ok(!visible.includes("fixture.invalid"));
  assert.equal(
    publicSettings(
      { ...defaults, openaiApiKey: "sk-fixture-not-a-real-key" },
      {},
    ).hasOpenaiApiKey,
    true,
  );
  assert.ok(
    !JSON.stringify(
      publicSettings(
        { ...defaults, openaiApiKey: "sk-fixture-not-a-real-key" },
        {},
      ),
    ).includes("sk-fixture-not-a-real-key"),
  );
  assert.equal(
    redact({
      openaiApiKey: "hidden",
      Authorization: "Bearer sk-fixture-not-a-real-key",
    }).openaiApiKey,
    "[REDACTED]",
  );
});

test('OpenAI rejection captures sanitized metadata and points GIF parameter failures to recovery options', async (t) => {
  let calls = 0;
  const secret = 'sk-fixture-not-a-real-key';
  const f = fixture(t, async () => {
    calls++;
    const error = calls === 1
      ? { code: 'invalid_value', param: 'frame_count' }
      : { code: secret, param: `images[0].${secret}` };
    return Response.json({ error: { ...error, message: 'private prompt https://fixture.invalid' } }, {
      status: 400,
      headers: { 'x-request-id': calls === 1 ? 'req_gif_fixture' : secret },
    });
  });
  const gif = await f.service.create(f.input('gif-oversized', {
    model: 'gpt-image-2.6-flare', outputFormat: 'gif', size: '1024x1024', frameCount: 10,
  }));
  await f.manager.idle();
  const detail = f.manager.detail(gif.id);
  assert.equal(detail.status, 'failed');
  assert.deepEqual(detail.providerError, {
    httpStatus: 400, code: 'invalid_value', param: 'frame_count', requestId: 'req_gif_fixture',
  });
  assert.match(detail.failureReason, /frame_count.*像素预算.*自动/);
  assert.equal(f.service.dto(detail).failure.category, 'invalid_request');
  assert.deepEqual(f.service.dto(detail).failure.providerError, detail.providerError);
  assert.deepEqual(detail.events.find((event) => event.kind === 'request').providerError, detail.providerError);
  f.advance();
  const malformed = await f.service.create(f.input('provider-metadata-redacted'));
  await f.manager.idle();
  const sanitized = f.manager.detail(malformed.id);
  assert.deepEqual(sanitized.providerError, { httpStatus: 400, code: 'HTTP_400' });
  assert.doesNotMatch(JSON.stringify([detail, sanitized]), /sk-fixture|private prompt|fixture\.invalid/);
  assert.equal(calls, 2);
});

test("advanced edits carry ordered references, transparent mask, fidelity and output parameters; stream previews are not final files", async (t) => {
  const mask = await sharp({
    create: {
      width: 16,
      height: 8,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .png()
    .toBuffer();
  const requests = [];
  const f = fixture(t, async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const data = [
      {
        type: "image_edit.partial_image",
        partial_image_index: 0,
        b64_json: png.toString("base64"),
      },
      { type: "image_edit.completed", b64_json: png.toString("base64"), usage },
    ]
      .map((event) => "data: " + JSON.stringify(event) + "\r\n\r\n")
      .join("");
    return new Response(data, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const task = await f.service.create(
    f.input("advanced", {
      model: "gpt-image-1.5",
      references: [png.toString("base64"), png.toString("base64")],
      mask: mask.toString("base64"),
      inputFidelity: "high",
      size: "1536x1024",
      background: "transparent",
      outputFormat: "png",
      moderation: "low",
      stream: true,
      partialImages: 1,
    }),
  );
  await f.manager.idle();
  const saved = f.store.getTask(task.id);
  assert.equal(saved.status, "succeeded");
  assert.equal(saved.files.length, 1);
  assert.equal(saved.partialImages, 1);
  assert.match(saved.previewUrl, /-1001\.png$/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].images.length, 2);
  assert.equal(requests[0].input_fidelity, "high");
  assert.equal(requests[0].size, "1536x1024");
  assert.equal(requests[0].background, "transparent");
  assert.equal(requests[0].moderation, "low");
  assert.deepEqual(
    Buffer.from(requests[0].mask.image_url.split(",")[1], "base64"),
    mask,
  );
  assert.equal(Object.hasOwn(saved.input.body, "images"), false);
  assert.equal(JSON.stringify(saved).includes(mask.toString("base64")), false);
  assert.equal(saved.integration.charged, true);
  await assert.rejects(
    f.service.create(
      f.input("invalid-mask", {
        references: [png.toString("base64")],
        mask: png.toString("base64"),
      }),
    ),
    /透明/,
  );
  await assert.rejects(
    f.service.create(
      f.input("invalid-fidelity", {
        model: "gpt-image-2",
        reference: png.toString("base64"),
        inputFidelity: "high",
      }),
    ),
    /保真度/,
  );
  await assert.rejects(
    f.service.create(
      f.input("invalid-markup", {
        model: "gpt-image-1.5",
        reference: png.toString("base64"),
        markup: mask.toString("base64"),
      }),
    ),
    /2.5/,
  );
  assert.equal(requests.length, 1);
});

test('service shutdown is retained as the request failure cause without leaking native exception text', async t => {
  let started = false;
  const f = fixture(t, async (_url, options) => {
    started = true;
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('sk-secret signed-url')), { once: true }));
  });
  const task = await f.service.create(f.input('shutdown-diagnostics'));
  await until(() => started);
  await f.manager.stop();
  const saved = f.store.getTask(task.id);
  assert.equal(saved.status, 'unknown');
  assert.equal(saved.requestFailure.reason, 'service_stopped');
  assert.equal(saved.requestFailure.phase, 'connect');
  const rows = f.store.db.prepare("SELECT data FROM events WHERE task_id=? AND kind='request'").all(task.id);
  assert(!JSON.stringify(rows).includes('sk-secret'));
});
