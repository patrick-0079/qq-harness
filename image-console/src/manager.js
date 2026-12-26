import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import {
  AppError,
  defaults,
  effectiveSettings,
  publicSettings,
  redact,
  validateSettings,
} from "./config.js";
import { normalizeInput } from "./presets.js";
import { taskTags } from "./task-tags.js";
import { taskModelInfo } from "./image-models.js";
import { liveProvider } from "./provider.js";
import { openaiProvider, readOpenAIResult } from "./openai-provider.js";
import { ProviderTransport } from "./transport.js";
import { taskFailureReason } from "./failure.js";
import { activeStatuses, terminalStatuses } from "./store.js";
import { CredentialStore } from "./credentials.js";
import { AssetStorage, outputAssets } from "./assets.js";
import { deliverCallback } from "./callbacks.js";
import { setTimeout as delay } from "node:timers/promises";

const fingerprint = (key) =>
  createHash("sha256")
    .update(key || "")
    .digest("hex")
    .slice(0, 16);
const credentialKey = (task, settings) =>
  task.input?.provider === "openai"
    ? settings.openaiApiKey
    : settings.accessKey;
const hasCredentials = (task, settings) =>
  task.input?.provider === "openai"
    ? !!settings.openaiApiKey
    : !!(settings.accessKey && settings.secretKey);

export function taskTiming(task, now = Date.now()) {
  return {
    queueMs: Math.max(
      0,
      (task.startedAt ?? task.finishedAt ?? now) - task.createdAt,
    ),
    runMs:
      task.startedAt == null
        ? 0
        : Math.max(0, (task.finishedAt ?? now) - task.startedAt),
    totalMs: Math.max(0, (task.finishedAt ?? now) - task.createdAt),
  };
}

export class TaskManager extends EventEmitter {
  constructor(
    store,
    {
      clock = Date.now,
      env = process.env,
      providerFactory,
      credentials = {},
      startupSettings = {},
      runtime = {},
      assetStorage,
      callbackFetch,
      credentialStore,
    } = {},
  ) {
    super();
    this.store = store;
    this.transport = new ProviderTransport();
    this.clock = clock;
    this.env = env;
    this.providerFactory = providerFactory;
    this.credentials = credentials;
    this.runtime = runtime;
    this.inflight = new Map();
    this.background = new Map();
    this.recoveredResults = [];
    this.controllers = new Map();
    this.stopping = false;
    this.submitTail = Promise.resolve();
    this.credentialStore =
      credentialStore || new CredentialStore(store.directory);
    this.assets = assetStorage || new AssetStorage(store.directory);
    this.callbackFetch = callbackFetch;
    store.migrateLegacyTasks(this.clock());
    const settings = validateSettings({
      ...defaults,
      ...store.getMeta("settings"),
      ...startupSettings,
    });
    const existing = this.credentialStore.get();
    const migrated = {};
    for (const key of [
      "accessKey",
      "secretKey",
      "callbackSecret",
      "openaiApiKey",
    ]) {
      if (settings[key] && !existing[key]) migrated[key] = settings[key];
      settings[key] = "";
    }
    if (Object.keys(migrated).length) this.credentialStore.save(migrated);
    store.setMeta("settings", settings);
    for (const task of store.tasks()) {
      const patch = {};
      if (
        task.status === "succeeded" &&
        task.output &&
        (!task.archiveStatus || task.archiveStatus === "saving")
      )
        patch.archiveStatus = "pending";
      if (task.callback?.status === "sending")
        patch.callback = {
          ...task.callback,
          status: task.callback.attempts >= 5 ? "failed" : "retrying",
          nextAttemptAt: this.clock(),
          lastError:
            task.callback.attempts >= 5
              ? "最后一次回调发送时服务中断，请核对接收方后手动重试"
              : task.callback.lastError,
        };
      if (Object.keys(patch).length)
        this.update(task, patch, "recovery", {
          message: "恢复本地文件保存或完成回调",
        });
    }
    // A crash between sending a POST and saving its UUID is intentionally never resubmitted.
    for (const task of store.tasks(activeStatuses)) {
      if (task.input?.provider === "openai") {
        const completed = readOpenAIResult(store.directory, task);
        if (completed) {
          this.completeOpenAI(task, completed, "recovery");
          continue;
        }
      }
      if (this.expired(task, settings)) continue;
      if (task.status === "preparing") {
        this.update(task, { status: "queued", startedAt: null, deadlineAt: null }, "recovery");
      } else if (task.status === "submitting") {
        this.update(
          task,
          {
            status: "unknown",
            lastError: "服务在提交期间中断，请核对云端任务并补填 UUID。",
          },
          "recovery",
        );
      } else if (task.remoteId) {
        this.update(task, { nextPollAt: this.clock() }, "recovery", {
          message: "恢复已有 UUID 的状态查询",
        });
      }
    }
  }
  settings() {
    return effectiveSettings(
      { ...this.store.getMeta("settings"), ...this.credentialStore.get() },
      this.env,
      this.credentials,
    );
  }
  publicSettings() {
    return {
      ...publicSettings(
        { ...this.store.getMeta("settings"), ...this.credentialStore.get() },
        this.env,
        this.credentials,
      ),
      runtime: { ...this.runtime },
    };
  }
  configure(patch) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch))
      throw new AppError("设置必须为 JSON 对象");
    const before = this.store.getMeta("settings");
    const next = { ...before };
    const secrets = {};
    const allowed = [
      ...Object.keys(defaults),
      "clearCredentials",
      "clearOpenaiCredentials",
    ];
    if (Object.keys(patch).some((k) => !allowed.includes(k)))
      throw new AppError("包含未知设置项");
    for (const [key, value] of Object.entries(patch)) {
      if (key === "clearCredentials" || key === "clearOpenaiCredentials")
        continue;
      if (
        ["accessKey", "secretKey", "callbackSecret", "openaiApiKey"].includes(
          key,
        )
      ) {
        if (typeof value !== "string") throw new AppError("密钥必须为字符串");
        if (value.trim()) secrets[key] = value.trim();
      } else next[key] = value;
    }
    if (patch.clearCredentials === true) {
      secrets.accessKey = "";
      secrets.secretKey = "";
    }
    if (patch.clearOpenaiCredentials === true) secrets.openaiApiKey = "";
    const checked = validateSettings({ ...next, ...secrets });
    next.openaiProxy = checked.openaiProxy;
    next.liblibProxy = checked.liblibProxy;
    if (Object.keys(secrets).length) this.credentialStore.save(secrets);
    this.store.setMeta("settings", next);
    this.emit("change");
    this.tick();
    return this.publicSettings();
  }
  update(task, patch, kind, details = {}) {
    Object.assign(task, this.store.getTask(task.id) || {}, patch, {
      updatedAt: this.clock(),
    });
    this.integration?.settle(task);
    this.store.transaction(() => {
      this.store.saveTask(task);
      if (kind)
        this.store.event(task.id, this.clock(), kind, {
          status: task.status,
          ...redact(details, this.settings()),
        });
    });
    try {
      this.integration?.record(task);
    } catch {
      task.archiveStatus = "failed";
      task.archiveErrors = [{ message: "任务请求或状态归档保存失败" }];
      this.store.saveTask(task);
    }
    this.emit("change");
    return task;
  }
  create(inputs, trusted = {}) {
    if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 50)
      throw new AppError("每批应包含 1–50 个任务");
    const settings = this.settings();
    // Validate the complete batch before writing any task.
    const normalized = inputs.map(normalizeInput);
    for (const input of normalized)
      if (!hasCredentials({ input }, settings))
        throw new AppError(
          input.provider === "openai"
            ? "请先配置 OpenAI API Key"
            : "请先配置 Liblib API 密钥",
        );
    const tasks = normalized.map((input) => ({
      id: randomUUID(),
      title: input.title,
      status: "queued",
      input: redact(input, settings),
      createdAt: this.clock(),
      updatedAt: this.clock(),
      startedAt: null,
      deadlineAt: null,
      finishedAt: null,
      remoteId: null,
      progress: 0,
      output: null,
      images: [],
      videos: [],
      files: [],
      lastError: null,
      pollFailures: 0,
      pollCount: 0,
      callback: input.callbackUrl
        ? {
            url: input.callbackUrl,
            deliveryId: randomUUID(),
            status: "waiting",
            attempts: 0,
          }
        : null,
      credentialFingerprint: fingerprint(credentialKey({ input }, settings)),
      ...(trusted.origin
        ? { origin: trusted.origin, integration: trusted.integration }
        : {}),
      tags: trusted.tags || [],
    }));
    this.store.transaction(() => {
      for (const task of tasks) {
        this.integration?.admit(task);
        this.integration?.record(task);
        this.store.saveTask(task);
        this.store.event(task.id, this.clock(), "queued", {
          message: "任务进入本地 FIFO 队列",
        });
      }
    });
    this.emit("change");
    this.tick();
    return tasks;
  }
  require(id) {
    const task = this.store.getTask(id);
    if (!task) throw new AppError("任务不存在", 404);
    return task;
  }
  cancel(id) {
    const task = this.require(id);
    if (!["queued", "preparing"].includes(task.status))
      throw new AppError(
        "仅可取消尚未提交的排队任务；云端任务没有已确认的取消接口",
        409,
      );
    this.controllers.get(id)?.abort();
    return this.update(
      task,
      { status: "cancelled", finishedAt: this.clock() },
      "cancelled",
    );
  }
  retry(id) {
    const task = this.require(id);
    if (!terminalStatuses.includes(task.status))
      throw new AppError("任务仍未结束，请先核对云端状态", 409);
    if (task.archived)
      throw new AppError(
        "已归档的旧版模拟任务不能重新提交，请新建 API 任务",
        409,
      );
    if (task.integration)
      throw new AppError("受约束任务须由原调用方发起新请求", 409);
    const [copy] = this.create([
      { ...task.input, title: `${task.title} · 重试` },
    ]);
    this.store.event(copy.id, this.clock(), "retry", { sourceTaskId: id });
    return copy;
  }
  reconcile(id, body) {
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new AppError("核对参数必须为 JSON 对象");
    const task = this.require(id);
    if (task.status !== "unknown")
      throw new AppError("仅结果待确认的任务需要人工核对", 409);
    if (body.remoteId) {
      if (task.input?.provider === "openai")
        throw new AppError(
          "OpenAI 同步图片接口不支持通过请求 ID 轮询；请核对账号记录后确认结束",
          409,
        );
      if (
        typeof body.remoteId !== "string" ||
        !/^[\w-]{1,160}$/.test(body.remoteId)
      )
        throw new AppError("UUID 格式不正确");
      if (
        this.store
          .tasks()
          .some((t) => t.id !== id && t.remoteId === body.remoteId)
      )
        throw new AppError("此 UUID 已绑定其他任务", 409);
      return this.update(
        task,
        {
          remoteId: body.remoteId,
          status: "running",
          nextPollAt: this.clock(),
          lastError: null,
        },
        "reconciled",
        { message: "手动绑定云端 UUID，继续查询" },
      );
    }
    if (body.confirmRemoteFinished === true) {
      const result = this.update(
        task,
        {
          status: "failed",
          finishedAt: this.clock(),
          lastError: "人工确认云端已结束或未接单，释放本地占位。",
        },
        "reconciled",
        { message: "用户已确认云端无运行任务" },
      );
      this.tick();
      return result;
    }
    throw new AppError("请填写 remoteId 或明确确认云端任务已结束");
  }
  detail(id, allEvents = false) {
    const task = this.require(id);
    return {
      ...task,
      tags: taskTags(task),
      failureReason: taskFailureReason(task),
      timing: taskTiming(task, this.clock()),
      deadlineAt: this.deadline(task),
      events: this.store.events(id, allEvents ? 0 : 200),
    };
  }
  snapshot({ status = "", q = "", tag = "", offset = 0, limit = 30 } = {}) {
    const settings = this.settings();
    const all = this.store.tasks();
    const counts = Object.fromEntries(
      ["queued", ...activeStatuses, ...terminalStatuses].map((s) => [s, 0]),
    );
    for (const t of all) counts[t.status] = (counts[t.status] || 0) + 1;
    const completed = all.filter((t) => t.status === "succeeded");
    const queued = all.filter((task) => task.status === "queued").reverse();
    const positions = new Map(queued.map((t, i) => [t.id, i + 1]));
    const search = String(q).toLowerCase().slice(0, 200);
    const filtered = all.filter(
      (t) =>
        (!tag || taskTags(t).includes(tag)) &&
        (!status ||
          t.status === status ||
          (status === "active" && activeStatuses.includes(t.status))) &&
        (!search ||
          [
            t.title,
            t.id,
            t.remoteId,
            ...taskTags(t),
            JSON.stringify(t.input?.body ?? {}),
          ].some((v) => v?.toLowerCase().includes(search))),
    );
    return {
      now: this.clock(),
      settings: this.publicSettings(),
      stats: {
        counts,
        total: all.length,
        active: activeStatuses.reduce((n, s) => n + counts[s], 0),
        blockedQueued: queued.filter((t) =>
          t.lastError?.startsWith("提交需要恢复"),
        ).length,
        averageRunMs: completed.length
          ? Math.round(
              completed.reduce(
                (n, t) => n + taskTiming(t, this.clock()).runMs,
                0,
              ) / completed.length,
            )
          : 0,
        pointsCost: all.reduce(
          (n, t) => n + (Number(t.output?.pointsCost) || 0),
          0,
        ),
        archiveFailures: all.filter((t) =>
          ["partial", "failed"].includes(t.archiveStatus),
        ).length,
      },
      total: filtered.length,
      offset,
      limit,
      tasks: filtered.slice(offset, offset + limit).map((t) => ({
        id: t.id,
        title: t.title,
        tags: taskTags(t),
        status: t.status,
        presetName: t.input?.presetName ?? "历史任务",
        ...taskModelInfo(t),
        remoteId: t.remoteId,
        progress: t.progress,
        providerStatus: t.providerStatus,
        createdAt: t.createdAt,
        startedAt: t.startedAt,
        deadlineAt: this.deadline(t, settings),
        finishedAt: t.finishedAt,
        timing: taskTiming(t, this.clock()),
        queuePosition: positions.get(t.id),
        lastError: t.lastError,
        errorCode: t.errorCode,
        failureReason: taskFailureReason(t),
        images: t.images,
        videos: t.videos || [],
        files: t.files || [],
        archiveStatus: t.archiveStatus,
        callbackStatus: t.callback?.status,
        pointsCost: t.output?.pointsCost,
        provider: t.input?.provider ?? "liblib",
        quality:
          t.input?.provider === "openai" ? t.input.body.quality : undefined,
        usage: t.output?.usage,
        costUSD: t.output?.costUSD,
        costEstimated: t.output?.costEstimated,
        partialImages: t.partialImages,
        previewUrl: t.previewUrl,
      })),
    };
  }
  provider(task, requestSettings) {
    const provider = task.input?.provider === "openai" ? "openai" : "liblib";
    const options = {
      settings: () => requestSettings,
      clock: this.clock,
      trace: (data) => {
        this.store.event(task.id, this.clock(), "request", data);
        if (!data.diagnostics && !data.providerError) return;
        const current = this.require(task.id);
        const requestFailure = provider === "openai"
          ? current.requestFailure ?? data.diagnostics
          : data.diagnostics ?? current.requestFailure;
        this.store.saveTask({
          ...current,
          requestFailure,
          providerError: data.providerError ?? current.providerError,
        });
        if (terminalStatuses.includes(current.status)) this.emit("change");
      },
      fetchImpl: (url, options) =>
        this.transport.fetch(provider, url, options, requestSettings),
      onProgress: (patch) => {
        if (!this.stopping && activeStatuses.includes(this.require(task.id).status))
          this.update(task, patch, "preview", {
            partialImages: patch.partialImages,
          });
      },
    };
    return (
      this.providerFactory?.(task, options) ??
      (task.input?.provider === "openai"
        ? openaiProvider({
            ...options,
            directory: this.store.directory,
            assets: this.assets,
          })
        : liveProvider(options))
    );
  }
  launch(task, operation) {
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    // Bind one request to one credential snapshot even if settings change before its microtask runs.
    const requestSettings = this.settings();
    const promise = Promise.resolve()
      .then(() => operation(controller.signal, requestSettings))
      .catch((error) => {
        // Unexpected internal failures also retain a possible cloud task's slot.
        const latest = this.require(task.id);
        if (terminalStatuses.includes(latest.status)) return;
        this.update(
          latest,
          {
            status: latest.remoteId ? "attention" : "unknown",
            lastError: `本地执行异常：${redact(String(error.message), this.settings()).slice(0, 300)}`,
          },
          "internal-error",
        );
      })
      .finally(() => {
        this.inflight.delete(task.id);
        this.controllers.delete(task.id);
      });
    this.inflight.set(task.id, promise);
  }
  deadline(task, settings = this.settings()) {
    if (Number.isFinite(task.deadlineAt)) return task.deadlineAt;
    if (terminalStatuses.includes(task.status)) return null;
    return Number.isFinite(task.startedAt) ? task.startedAt + settings.generationTimeoutMs : null;
  }
  expired(task, settings = this.settings()) {
    const deadline = this.deadline(task, settings);
    return deadline != null && this.clock() >= deadline;
  }
  timeout(task, settings = this.settings()) {
    const current = this.require(task.id);
    if (!activeStatuses.includes(current.status)) return false;
    const deadlineAt = this.deadline(current, settings);
    const submitted = current.providerSubmittedAt != null || current.integration?.submittedAt != null ||
      !!current.remoteId || current.status === "unknown";
    const limit = Math.max(0, deadlineAt - current.startedAt);
    const duration = limit % 60000 === 0 ? `${limit / 60000}分钟` : `${Math.round(limit / 1000)}秒`;
    this.update(current, {
      status: "failed", finishedAt: this.clock(), deadlineAt, errorCode: "TASK_TIMEOUT",
      lastError: `任务执行超过${duration}，已判定超时失败并释放本地并发位；${submitted ? "供应商结果和费用尚未确认，保留额度占用" : "尚未提交生成任务，已释放额度"}。未自动重新生成。`,
      ...(current.integration && !submitted ? { integration: { ...current.integration, charged: false } } : {}),
    }, "task-timeout", { message: "任务执行达到超时上限，停止本地等待并释放并发位", billingUnconfirmed: submitted });
    this.controllers.get(task.id)?.abort(Object.assign(new Error('Task timeout'), { code: 'TASK_TIMEOUT' }));
    return true;
  }
  tick() {
    if (this.stopping) return;
    const settings = this.settings();
    const now = this.clock();
    const active = this.store.tasks(activeStatuses).filter((task) =>
      !this.expired(task, settings) || !this.timeout(task, settings),
    );
    const finished = this.background.size < 4 ? this.store.backgroundTasks(now) : [];
    for (const task of finished) {
      const archiveKey = `archive:${task.id}`;
      const callbackKey = `callback:${task.id}`;
      if (
        task.status === "succeeded" &&
        task.archiveStatus === "pending" &&
        !this.inflight.has(task.id) &&
        !this.background.has(archiveKey) &&
        this.background.size < 4
      ) {
        this.startBackground(task, archiveKey, (signal) =>
          this.archiveTask(task, signal),
        );
      }
      if (
        task.callback &&
        !["delivered", "failed", "sending"].includes(task.callback.status) &&
        !["pending", "saving"].includes(task.archiveStatus) &&
        !this.background.has(callbackKey) &&
        (task.callback.nextAttemptAt || 0) <= now &&
        this.background.size < 4
      ) {
        this.startBackground(task, callbackKey, (signal) =>
          this.notifyCompletion(task, signal),
        );
      }
    }
    // Existing remote jobs continue to be observed when dispatch is paused or concurrency is lowered.
    for (const task of active) {
      if (!task.remoteId || this.inflight.has(task.id) || task.nextPollAt > now)
        continue;
      if (
        !hasCredentials(task, settings) ||
        fingerprint(credentialKey(task, settings)) !==
          task.credentialFingerprint
      ) {
        if (task.lastError !== "查询需要恢复此任务原账号的 API 密钥") {
          this.update(
            task,
            {
              status: "attention",
              lastError: "查询需要恢复此任务原账号的 API 密钥",
            },
            "credentials-required",
          );
        }
        continue;
      }
      this.launch(task, (signal, requestSettings) =>
        this.poll(task, signal, requestSettings),
      );
    }
    if (settings.paused || active.length >= settings.maxConcurrency) return;
    const lastSubmit = this.store.getMeta("lastDispatchAt");
    if (lastSubmit !== null && now - lastSubmit < settings.submitIntervalMs)
      return;
    const task = this.store.nextQueued();
    if (!task) return;
    if (
      !hasCredentials(task, settings) ||
      fingerprint(credentialKey(task, settings)) !== task.credentialFingerprint
    ) {
      if (task.lastError !== "提交需要恢复此任务原账号的 API 密钥") {
        this.update(
          task,
          { lastError: "提交需要恢复此任务原账号的 API 密钥" },
          "credentials-required",
        );
      }
      return;
    }
    this.store.transaction(() => {
      this.store.setMeta("lastDispatchAt", now);
      Object.assign(task, {
        status: task.integration?.reference ? "preparing" : "submitting",
        startedAt: now,
        deadlineAt: now + settings.generationTimeoutMs,
        updatedAt: now,
        lastError: null,
      });
      this.store.saveTask(task);
      this.store.event(task.id, now, "submitting", {
        message: "开始提交生成任务",
      });
    });
    this.emit("change");
    this.launch(task, (signal, requestSettings) =>
      this.submit(task, signal, requestSettings),
    );
  }
  async submit(task, signal, requestSettings) {
    let release,
      posted = false;
    try {
      signal.throwIfAborted();
      if (this.expired(task, requestSettings)) return this.timeout(task, requestSettings);
      const provider = this.provider(task, requestSettings);
      if (task.integration) {
        await this.integration.prepare(task, signal, provider);
        signal.throwIfAborted();
      }
      const previous = this.submitTail;
      this.submitTail = new Promise((resolve) => {
        release = resolve;
      });
      await previous;
      const last = this.store.getMeta("lastSubmitAt");
      if (last !== null)
        await delay(
          Math.max(0, last + requestSettings.submitIntervalMs - this.clock()),
          undefined,
          { signal },
        );
      signal.throwIfAborted();
      if (task.integration) this.integration.assertReservation(task);
      // Preparation and the shared submission interval can outlast the deadline
      // before the scheduler's next tick. Do not start a billable request then.
      if (this.expired(task, requestSettings)) return this.timeout(task, requestSettings);
      this.store.setMeta("lastSubmitAt", this.clock());
      if (task.integration)
        this.update(
          task,
          {
            status: "submitting",
            providerSubmittedAt: this.clock(),
            input: task.input,
            integration: {
              ...this.require(task.id).integration,
              submittedAt: this.clock(),
            },
          },
          "submitting",
        );
      else this.update(task, { providerSubmittedAt: this.clock() }, "submitting");
      posted = true;
      const pending = provider.submit(task, signal);
      // Space request starts, not completions: synchronous image APIs can run
      // for minutes and must still respect the configured parallelism.
      release?.();
      release = undefined;
      const remoteId = await pending;
      signal.throwIfAborted();
      if (terminalStatuses.includes(this.require(task.id).status)) return;
      if (this.expired(task, requestSettings)) { this.timeout(task, requestSettings); return; }
      if (task.input?.provider === "openai" && typeof remoteId === "object") {
        this.completeOpenAI(task, remoteId, "completed");
        return;
      }
      this.update(
        task,
        {
          status: "running",
          remoteId,
          nextPollAt: this.clock(),
          lastError: null,
        },
        "submitted",
        { remoteId },
      );
    } catch (error) {
      if (terminalStatuses.includes(this.require(task.id).status)) return;
      if (this.stopping && !posted) {
        this.update(task, { status: "queued", startedAt: null, deadlineAt: null }, "recovery");
        return;
      }
      const definite = error.definite === true || !posted;
      this.update(
        task,
        {
          status: definite ? "failed" : "unknown",
          ...(task.integration
            ? {
                integration: {
                  ...this.require(task.id).integration,
                  ...(definite ? { charged: false } : {}),
                },
              }
            : {}),
          finishedAt: definite ? this.clock() : null,
          lastError: redact(String(error.message), this.settings()).slice(
            0,
            1000,
          ),
          errorCode: error.code || "SUBMIT_ERROR",
        },
        definite ? "failed" : "unconfirmed",
        { message: definite ? "提交被明确拒绝" : "保留并发占位，禁止自动重试" },
      );
    } finally {
      release?.();
    }
  }
  completeOpenAI(task, result, kind) {
    if (terminalStatuses.includes(this.require(task.id).status)) return;
    if (kind !== "recovery" && this.expired(task)) { this.timeout(task); return; }
    this.update(
      task,
      {
        status: "succeeded",
        remoteId: result.remoteId,
        output: result.output,
        files: result.files,
        images: result.files.map((f) => ({
          imageUrl: f.url,
          localPath: f.path,
        })),
        progress: 1,
        providerStatus: 5,
        finishedAt: this.clock(),
        archiveStatus: "complete",
        archiveErrors: [],
        archivedAt: this.clock(),
        lastError: null,
      },
      kind,
      { provider: "openai", files: result.files.length },
    );
    if (kind === "recovery") this.recoveredResults.push(task);
  }
  async poll(task, signal, settings) {
    try {
      signal.throwIfAborted();
      if (this.expired(task, settings)) return this.timeout(task, settings);
      const output = await this.provider(task, settings).query(task, signal);
      signal.throwIfAborted();
      if (terminalStatuses.includes(this.require(task.id).status)) return;
      if (this.expired(task, settings)) { this.timeout(task, settings); return; }
      const terminal = [5, 6, 7].includes(output.generateStatus);
      const exceeded = this.clock() - task.startedAt > settings.taskTimeoutMs;
      let status = terminal
        ? output.generateStatus === 5
          ? "succeeded"
          : "failed"
        : exceeded
          ? "attention"
          : "running";
      const images = (Array.isArray(output.images) ? output.images : []).filter(
        (image) => {
          if (image.auditStatus !== 3 || typeof image.imageUrl !== "string")
            return false;
          try {
            return new URL(image.imageUrl).protocol === "https:";
          } catch {
            return false;
          }
        },
      );
      const auditRejected =
        !!task.integration && output.generateStatus === 5 && !images.length;
      if (auditRejected) status = "failed";
      this.update(
        task,
        {
          status,
          output,
          images,
          providerStatus: output.generateStatus,
          ...(auditRejected ? { errorCode: "AUDIT_NOT_APPROVED" } : {}),
          ...(status === "succeeded" ? { archiveStatus: "pending" } : {}),
          progress:
            status === "succeeded"
              ? 1
              : Number.isFinite(output.percentCompleted)
                ? Math.max(0, Math.min(1, output.percentCompleted))
                : task.progress,
          pollCount: task.pollCount + 1,
          pollFailures: 0,
          nextPollAt: this.clock() + settings.pollIntervalMs,
          lastError: auditRejected
            ? "供应商未返回审核通过的图片"
            : status === "failed"
              ? String(output.generateMsg || "云端生成失败").slice(0, 1000)
              : exceeded && !terminal
                ? "超过本地监控阈值，仍在查询云端并保留并发占位。"
                : null,
          finishedAt: terminal ? this.clock() : null,
        },
        terminal
          ? status
          : task.providerStatus !== output.generateStatus
            ? "progress"
            : null,
        {
          providerStatus: output.generateStatus,
          progress: output.percentCompleted,
        },
      );
    } catch (error) {
      if (this.stopping) return;
      if (terminalStatuses.includes(this.require(task.id).status)) return;
      const failures = (task.pollFailures || 0) + 1;
      this.update(
        task,
        {
          status: "attention",
          pollFailures: failures,
          pollCount: task.pollCount + 1,
          lastError: redact(String(error.message), settings).slice(0, 1000),
          nextPollAt:
            this.clock() +
            Math.min(
              60000,
              settings.pollIntervalMs * 2 ** Math.min(failures - 1, 5),
            ),
        },
        "poll-error",
        { message: "稍后重试查询，不会重新提交生成任务", failures },
      );
    }
  }
  start() {
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (error) {
        this.emit("scheduler-error", error);
      }
    }, 200);
    this.tick();
  }
  startBackground(task, key, operation) {
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const promise = Promise.resolve()
      .then(() => operation(controller.signal))
      .catch(() => {
        if (this.stopping) return;
        const current = this.require(task.id);
        if (key.startsWith("archive:"))
          this.update(
            current,
            {
              archiveStatus: "failed",
              archiveErrors: [{ message: "本地保存异常，请检查磁盘后重试" }],
            },
            "archive-error",
          );
        else
          this.update(
            current,
            {
              callback: {
                ...current.callback,
                status: "failed",
                lastError: "回调执行异常，请重试",
              },
            },
            "callback-error",
          );
      })
      .finally(() => {
        this.background.delete(key);
        this.controllers.delete(key);
      });
    this.background.set(key, promise);
  }
  async archiveTask(task, signal) {
    const files = [...(task.files || [])];
    const errors = [];
    this.update(
      task,
      { archiveStatus: "saving", archiveStartedAt: this.clock() },
      "archive-started",
    );
    for (const asset of outputAssets(task.output)) {
      const previous = files.find(
        (file) =>
          file.kind === asset.kind &&
          file.index === asset.index &&
          file.sourceUrl === asset.sourceUrl,
      );
      if (previous && (await this.assets.exists(previous))) continue;
      try {
        const file = await this.assets.save(task.id, asset, signal, {
          transport: this.transport,
          proxyUrl:
            this.settings()[
              (task.input?.provider === "openai" ? "openai" : "liblib") +
                "Proxy"
            ],
        });
        const old = files.findIndex(
          (item) => item.kind === file.kind && item.index === file.index,
        );
        if (old >= 0) files.splice(old, 1);
        files.push(file);
        this.update(task, { files: [...files] }, "asset-saved", {
          kind: file.kind,
          relativePath: file.relativePath,
          size: file.size,
        });
      } catch {
        if (this.stopping) {
          this.update(
            task,
            { archiveStatus: "pending" },
            "archive-interrupted",
          );
          return;
        }
        errors.push({
          kind: asset.kind,
          index: asset.index,
          message: "下载或保存失败，请检查网络、文件类型和磁盘空间后重试",
        });
      }
    }
    this.update(
      task,
      {
        files,
        archiveStatus: errors.length
          ? files.length
            ? "partial"
            : "failed"
          : "complete",
        archiveErrors: errors,
        archivedAt: this.clock(),
        images: files
          .filter((file) => file.kind === "image")
          .map((file) => ({ imageUrl: file.url, localPath: file.path })),
        videos: files
          .filter((file) => file.kind === "video")
          .map((file) => ({ videoUrl: file.url, localPath: file.path })),
      },
      errors.length ? "archive-error" : "archive-completed",
      { files: files.length, failures: errors.length },
    );
  }
  retryArchive(id) {
    const task = this.require(id);
    if (task.archived || task.status !== "succeeded")
      throw new AppError("仅可保存已成功的 API 任务输出", 409);
    if (this.background.has(`archive:${id}`) || this.inflight.has(id))
      throw new AppError("文件正在保存，请稍后重试", 409);
    this.update(task, { archiveStatus: "pending" }, "archive-retry");
    this.tick();
    return task;
  }
  async notifyCompletion(task, signal) {
    const delivery = {
      ...task.callback,
      status: "sending",
      attempts: task.callback.attempts + 1,
    };
    const payload = delivery.payload || {
      event: "task.completed",
      deliveryId: delivery.deliveryId,
      taskId: task.id,
      remoteId: task.remoteId,
      status: task.status,
      title: task.title,
      input: task.input.body,
      output: task.output,
      files: task.files || [],
      archiveStatus: task.archiveStatus || "not_required",
      archiveErrors: task.archiveErrors || [],
      error: taskFailureReason(task) ?? task.lastError,
      finishedAt: task.finishedAt,
      timing: taskTiming(task, this.clock()),
    };
    delivery.payload = payload;
    this.update(task, { callback: delivery }, "callback-sending", {
      attempt: delivery.attempts,
      deliveryId: delivery.deliveryId,
    });
    try {
      const httpStatus = await deliverCallback(
        delivery.url,
        payload,
        this.settings().callbackSecret,
        signal,
        this.callbackFetch,
      );
      this.update(
        task,
        {
          callback: {
            ...delivery,
            status: "delivered",
            deliveredAt: this.clock(),
            lastError: null,
            httpStatus,
          },
        },
        "callback-delivered",
        { httpStatus },
      );
    } catch {
      this.update(
        task,
        {
          callback: {
            ...delivery,
            status: delivery.attempts >= 5 ? "failed" : "retrying",
            nextAttemptAt:
              this.clock() +
              Math.min(60000, 1000 * 2 ** Math.min(delivery.attempts - 1, 6)),
            lastError: "回调网络异常、超时或接收方未返回 2xx",
          },
        },
        "callback-error",
        { attempt: delivery.attempts },
      );
    }
  }
  retryCallback(id) {
    const task = this.require(id);
    if (!task.callback || !terminalStatuses.includes(task.status))
      throw new AppError("此任务没有可重试的完成回调", 409);
    if (this.background.has(`callback:${id}`))
      throw new AppError("正在发送回调", 409);
    this.update(
      task,
      {
        callback: {
          ...task.callback,
          status: "retrying",
          attempts: 0,
          nextAttemptAt: this.clock(),
        },
      },
      "callback-retry",
    );
    this.tick();
    return task;
  }
  async idle() {
    await Promise.allSettled([
      ...this.inflight.values(),
      ...this.background.values(),
    ]);
  }
  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    for (const controller of this.controllers.values()) controller.abort(Object.assign(new Error('Service stopping'), { code: 'SERVICE_STOPPING' }));
    await this.idle();
    await this.transport.close();
  }
}
