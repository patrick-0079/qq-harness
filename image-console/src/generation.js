import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID, randomInt } from "node:crypto";
import sharp from "sharp";
import { AppError } from "./config.js";
import { activeStatuses } from "./store.js";
import { imageModels, imageModelInfo } from "./image-catalog.js";
import { modelRequest, modelStatusPath } from "./image-models.js";
import { defaultImagePromptInjection } from "./image-defaults.js";
import { taskTags } from "./task-tags.js";
import { isOpenAI, openaiModels } from "./openai-models.js";
import { taskFailureReason, taskFailureCategory } from "./failure.js";

export const defaultPolicy = {
  textModel: "star3",
  imageModel: "star3",
  promptInjection: defaultImagePromptInjection,
  openaiQuality: "auto",
};
const referenceDirection = ({ width, height }) =>
  width === height ? "square" : width > height ? "landscape" : "portrait";
const hash = (value) => createHash("sha256").update(value).digest("hex");
const waiting = (t) => ["queued", "preparing"].includes(t.status);
const occupied = (t) => activeStatuses.includes(t.status);
const object = (v) => v && typeof v === "object" && !Array.isArray(v);
const text = (v, max, label, empty = false) => {
  if (typeof v !== "string" || v.length > max || (!empty && !v.trim()))
    throw new AppError(label + "格式不正确");
  return v.trim();
};
export function normalizeLimits(value = []) {
  if (!Array.isArray(value) || value.length > 8)
    throw new AppError("额度约束无效");
  const keys = new Set();
  return value.map((v) => {
    if (
      !object(v) ||
      !Number.isInteger(v.windowMinutes) ||
      v.windowMinutes < 1 ||
      v.windowMinutes > 525600 ||
      !Number.isInteger(v.maxImages) ||
      v.maxImages < 1 ||
      v.maxImages > 100000
    )
      throw new AppError("分钟滚动额度无效");
    const key = text(v.key, 300, "额度范围");
    if (keys.has(key)) throw new AppError("额度范围重复");
    keys.add(key);
    return {
      key,
      label: text(v.label ?? "任务", 80, "额度名称"),
      windowMinutes: v.windowMinutes,
      maxImages: v.maxImages,
    };
  });
}
function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), {
      mode: 0o600,
    });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

/** A client-neutral generation API. Limits are task admission constraints, never application settings. */
export class GenerationService {
  constructor(
    manager,
    {
      backend = "liblib",
      randomDirection = () => ["portrait", "landscape"][randomInt(2)],
    } = {},
  ) {
    this.manager = manager;
    this.store = manager.store;
    this.backend = backend;
    this.randomDirection = randomDirection;
    manager.integration = this;
    for (const task of manager.recoveredResults ?? []) this.record(task);
    manager.recoveredResults = [];
    const previous = this.store.getMeta("generation");
    if (previous && Object.hasOwn(previous, "aspect")) {
      const { aspect: _discarded, ...settings } = previous;
      this.store.setMeta("generation", settings);
    }
    if (!this.store.getMeta("generation"))
      this.store.setMeta("generation", structuredClone(defaultPolicy));
    if (!manager.settings().callbackSecret)
      manager.credentialStore.save({
        callbackSecret: randomUUID() + randomUUID(),
      });
  }
  policy() {
    return {
      ...structuredClone(defaultPolicy),
      ...Object.fromEntries(
        Object.entries(this.store.getMeta("generation") || {}).filter(([key]) =>
          Object.hasOwn(defaultPolicy, key),
        ),
      ),
    };
  }
  settings() {
    return this.policy();
  }
  configure(patch) {
    if (!object(patch)) throw new AppError("设置必须为对象");
    const p = this.policy();
    for (const [key, value] of Object.entries(patch)) {
      if (!Object.hasOwn(defaultPolicy, key))
        throw new AppError("未知生图设置项");
      if (key === "textModel" || key === "imageModel") {
        if (!imageModelInfo(value)[key === "textModel" ? "text" : "image"])
          throw new AppError("模型不支持所选方式");
        p[key] = value;
      }
      if (key === "promptInjection")
        p.promptInjection = text(value, 1000, "生成提示词", true);
      if (key === "openaiQuality") {
        if (!["auto", "low", "medium", "high", "xhigh", "max"].includes(value))
          throw new AppError("GPT Image 质量档位无效");
        p.openaiQuality = value;
      }
    }
    for (const id of [p.textModel, p.imageModel])
      if (
        isOpenAI(id) &&
        !openaiModels
          .find((m) => m.id === id)
          .qualities.includes(p.openaiQuality)
      )
        throw new AppError("默认 GPT Image 模型不支持所选质量档位");
    this.store.setMeta("generation", p);
    this.manager.emit("change");
    return this.settings();
  }
  own(task, clientId, instanceId, scope) {
    return (
      task.origin != null && task.origin.clientId === clientId &&
      task.origin.instanceId === instanceId &&
      (scope == null || task.origin.scope === scope)
    );
  }
  require(id, clientId, instanceId, scope) {
    const task = this.manager.require(id);
    if (!this.own(task, clientId, instanceId, scope))
      throw new AppError("当前范围没有该生图任务", 404);
    return task;
  }
  budget(limit, history = this.store.tasks(undefined, { includeArchived: true })) {
    const { key, label, windowMinutes, maxImages } = limit,
      now = this.manager.clock();
    const items = history.filter(
      (t) =>
        t.integration?.charged &&
        t.integration.limits?.some((l) => l.key === key) &&
        (waiting(t) ||
          (occupied(t) && !t.integration.submittedAt) ||
          (t.integration.submittedAt ?? t.createdAt) > now - windowMinutes * 60000),
    );
    const expirations = items
      .filter((t) => !waiting(t) && t.integration.submittedAt)
      .map((t) => t.integration.submittedAt + windowMinutes * 60000)
      .sort((a, b) => a - b);
    return {
      key,
      label,
      configured: true,
      windowMinutes,
      maxImages,
      used: items.length,
      pending: items.filter((t) => waiting(t) || occupied(t)).length,
      remaining: Math.max(0, maxImages - items.length),
      retryAt:
        items.length >= maxImages
          ? (expirations[Math.max(0, items.length - maxImages)] ?? null)
          : null,
    };
  }
  admit(task) {
    const limits = task.integration?.limits;
    if (!limits?.length) return;
    const history = this.store.tasks(undefined, { includeArchived: true });
    for (const q of limits) {
      const b = this.budget(q, history);
      if (!b.remaining)
        throw new AppError(
          q.label +
            "生图额度不足" +
            (b.retryAt
              ? "，恢复时间：" + new Date(b.retryAt).toISOString()
              : "，待现有任务确认"),
          409,
        );
    }
  }
  async create(input) {
    if (!object(input)) throw new AppError("任务无效");
    if (input.references != null) {
      if (
        !Array.isArray(input.references) ||
        input.references.length < 1 ||
        input.references.length > 16 ||
        input.reference
      )
        throw new AppError("参考图应为 1–16 张，不能同时使用两种参考图字段");
      input = { ...input, reference: input.references[0] };
    }
    for (const value of [
      input.reference,
      ...(input.references ?? []),
      input.mask,
      input.markup,
    ].filter((v) => v != null))
      if (
        typeof value !== "string" ||
        value.length > 14 * 1024 * 1024 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
      )
        throw new AppError("参考图、蒙版或标注图无效或超过10MB");
    const policy = this.policy(),
      chosenModel =
        input.model ?? (input.reference ? policy.imageModel : policy.textModel);
    const optionKeys = [
      "background",
      "outputFormat",
      "outputCompression",
      "inputFidelity",
      "moderation",
      "stream",
      "partialImages",
      "frameCount", "frameDurationMs", "complexity",
    ];
    const options = Object.fromEntries(
      optionKeys.filter((k) => input[k] != null).map((k) => [k, input[k]]),
    );
    if (
      !isOpenAI(chosenModel) &&
      (Object.keys(options).length ||
        input.quality != null ||
        input.size != null ||
        input.mask ||
        input.markup ||
        (input.references?.length ?? 0) > 1)
    )
      throw new AppError("所选参数、多图参考、蒙版或标注图仅支持 GPT Image");
    if ((input.mask || input.markup) && !input.reference)
      throw new AppError("蒙版和标注图必须配合参考图");
    if (input.mask && input.markup)
      throw new AppError("蒙版和标注图不能同时使用");
    if (input.markup && !/^gpt-image-2\.[56]-/.test(chosenModel))
      throw new AppError("标注图仅支持 GPT Image 2.5 / 2.6");
    if (input.outputFormat === "gif" && (input.mask || input.markup)) throw new AppError("GIF动图不支持蒙版或标注图；可使用普通参考图");
    const clientId = text(input.clientId ?? "console", 100, "客户端"),
      instanceId = text(input.instanceId ?? "default", 100, "实例"),
      requestId = text(input.requestId ?? randomUUID(), 100, "幂等标识"),
      scope = text(input.scope ?? "", 160, "范围", true);
    const rawPrompt = text(
      input.prompt,
      isOpenAI(chosenModel) ? 32000 : 2000,
      "提示词",
    );
    const fingerprint = hash(
      JSON.stringify([
        rawPrompt,
        input.aspect ?? "",
        input.model ?? "",
        input.reference ? hash(input.reference) : "",
        ...(input.quality == null && input.size == null
          ? []
          : [input.quality ?? "", input.size ?? ""]),
        ...(Object.keys(options).length ||
        input.references ||
        input.mask ||
        input.markup
          ? [
              JSON.stringify(options),
              input.references ? hash(JSON.stringify(input.references)) : null,
              input.mask ? hash(input.mask) : null,
              input.markup ? hash(input.markup) : null,
            ]
          : []),
      ]),
    );
    const prior = this.store.findRequest(clientId, instanceId, requestId);
    if (prior) {
      if (
        prior.integration.fingerprint !== fingerprint ||
        prior.origin.scope !== scope
      )
        throw new AppError("相同请求标识不能用于不同内容", 409);
      return prior;
    }
    const p = policy,
      model = chosenModel;
    if (
      input.aspect != null &&
      !["square", "portrait", "landscape"].includes(input.aspect)
    )
      throw new AppError("画幅无效");
    if (!imageModelInfo(model)[input.reference ? "image" : "text"])
      throw new AppError("该模型不支持本次生成方式");
    const prompt = p.promptInjection
      ? rawPrompt + "\n\n[Mandatory image instructions]\n" + p.promptInjection
      : rawPrompt;
    if (prompt.length > (isOpenAI(model) ? 32000 : 2000))
      throw new AppError(
        `提示词与强制注入内容合计超过 ${isOpenAI(model) ? 32000 : 2000} 字符`,
      );
    const limits = normalizeLimits(input.limits);
    if (!Array.isArray(input.tags ?? []) || (input.tags ?? []).length > 32)
      throw new AppError("标签无效");
    const tags = [
      ...new Set((input.tags ?? []).map((t) => text(t, 160, "标签"))),
    ];
    if (
      input.reference &&
      (typeof input.reference !== "string" ||
        input.reference.length > 14 * 1024 * 1024 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(input.reference))
    )
      throw new AppError("参考图片无效或超过10MB");
    this.admit({ integration: { limits } });
    let reference = null,
      referenceSize = null,
      bytes;
    if (input.reference) {
      bytes = Buffer.from(input.reference, "base64");
      if (bytes.length > 10 * 1024 * 1024)
        throw new AppError("参考图片超过10MB");
      try {
        const meta = await sharp(bytes, {
          limitInputPixels: 40000000,
        }).metadata();
        referenceSize = meta.autoOrient ?? {
          width: meta.width,
          height: meta.height,
        };
        if (
          !referenceSize.width ||
          !referenceSize.height ||
          referenceSize.width * referenceSize.height > 40000000
        )
          throw Error();
      } catch {
        throw new AppError("参考图片无法读取或像素数超过限制");
      }
    }
    const attachments = [];
    const extras = [
      ...(input.references ?? [])
        .slice(1)
        .map((value) => ({ role: "reference", value })),
      ...(input.mask ? [{ role: "mask", value: input.mask }] : []),
      ...(input.markup ? [{ role: "markup", value: input.markup }] : []),
    ];
    let total = bytes?.length ?? 0;
    for (const extra of extras) {
      if (
        typeof extra.value !== "string" ||
        extra.value.length > 14 * 1024 * 1024 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(extra.value)
      )
        throw new AppError("参考图、蒙版或标注图无效");
      const data = Buffer.from(extra.value, "base64");
      total += data.length;
      if (data.length > 10 * 1024 * 1024 || total > 40 * 1024 * 1024)
        throw new AppError("每张图片最多 10MB，全部输入图片合计最多 40MB");
      const image = sharp(data, { limitInputPixels: 40000000 }),
        meta = await image.metadata(),
        size = meta.autoOrient ?? meta;
      if (extra.role !== "reference") {
        if (
          meta.format !== "png" ||
          !meta.hasAlpha ||
          size.width !== referenceSize?.width ||
          size.height !== referenceSize?.height ||
          (await image.stats()).isOpaque
        )
          throw new AppError(
            "蒙版或标注图必须为有透明像素的 PNG，且与首张参考图方向校正后的尺寸一致",
          );
      }
      attachments.push({ role: extra.role, bytes: data });
    }
    // Decoding yields to other requests. Recheck idempotency before choosing a
    // direction or reserving quota, then persist the choice once with the task.
    const raced = this.store.findRequest(clientId, instanceId, requestId);
    if (raced) {
      if (
        raced.integration.fingerprint !== fingerprint ||
        raced.origin.scope !== scope
      )
        throw new AppError("相同请求标识不能用于不同内容", 409);
      return raced;
    }
    const explicitSize = input.size != null && input.size !== "auto";
    const aspectSource =
      input.aspect != null || explicitSize
        ? "user"
        : referenceSize
          ? "reference"
          : "random";
    let aspect =
      input.aspect ??
      (referenceSize
        ? referenceDirection(referenceSize)
        : this.randomDirection());
    if (explicitSize) {
      const dimensions = /^(\d{3,4})x(\d{3,4})$/.exec(input.size);
      if (!isOpenAI(model) || !dimensions) throw new AppError("输出尺寸无效");
      const direction = referenceDirection({
        width: Number(dimensions[1]),
        height: Number(dimensions[2]),
      });
      if (input.aspect != null && input.aspect !== direction)
        throw new AppError("指定画幅与输出尺寸冲突");
      aspect = direction;
    }
    if (!["square", "portrait", "landscape"].includes(aspect))
      throw new AppError("画幅无效");
    if (bytes) {
      reference =
        "references/" +
        hash(
          clientId + "\n" + instanceId + "\n" + requestId + "\n" + fingerprint,
        ) +
        ".bin";
      const file = path.join(this.store.directory, reference);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, bytes, { mode: 0o600 });
    }
    for (const [index, extra] of attachments.entries()) {
      extra.path =
        "references/" +
        hash(
          clientId +
            "\n" +
            instanceId +
            "\n" +
            requestId +
            "\n" +
            fingerprint +
            "\n" +
            extra.role +
            "\n" +
            index,
        ) +
        ".bin";
      fs.writeFileSync(
        path.join(this.store.directory, extra.path),
        extra.bytes,
        { mode: 0o600 },
      );
    }
    const request = modelRequest({
      prompt,
      aspect,
      model,
      ...options,
      ...(isOpenAI(model)
        ? {
            quality: input.quality ?? p.openaiQuality,
            size: explicitSize || (input.outputFormat === "gif" && input.size === "auto") ? input.size : undefined,
          }
        : {}),
      ...(input.reference
        ? { sourceImage: "https://pending.invalid/reference.png" }
        : {}),
    });
    const [task] = this.manager.create(
      [
        {
          preset: isOpenAI(model) ? "openai" : "raw",
          title: input.title
            ? text(input.title, 160, "名称")
            : model + (scope ? " · " + scope : ""),
          submitPath: request.path,
          statusPath: modelStatusPath(model),
          body: request.body,
          callbackUrl: input.callbackUrl,
        },
      ],
      {
        origin: {
          clientId,
          instanceId,
          requestId,
          scope,
          correlationId: text(input.correlationId ?? "", 100, "关联标识", true),
        },
        tags,
        integration: {
          model,
          ...(isOpenAI(model)
            ? { quality: request.body.quality, size: request.body.size }
            : {}),
          aspect,
          aspectSource,
          referenceSize,
          rawPrompt,
          promptInjection: p.promptInjection,
          prompt,
          fingerprint,
          reference,
          ...(isOpenAI(model)
            ? {
                options,
                references: reference
                  ? [
                      reference,
                      ...attachments
                        .filter((a) => a.role === "reference")
                        .map((a) => a.path),
                    ]
                  : [],
                mask: attachments.find((a) => a.role === "mask")?.path,
                markup: attachments.find((a) => a.role === "markup")?.path,
              }
            : {}),
          charged: true,
          limits,
        },
      },
    );
    return task;
  }
  updateConstraints(clientId, instanceId, scope, limits) {
    const normalized = normalizeLimits(limits);
    const tasks = this.store
      .tasks(["queued", "preparing"])
      .filter((t) => this.own(t, clientId, instanceId, scope));
    this.store.transaction(() => {
      for (const task of tasks) {
        task.integration.limits = normalized;
        this.store.saveTask(task);
      }
    });
    this.manager.emit("change");
    return { updated: tasks.length };
  }
  assertReservation(task) {
    const current = this.store.getTask(task.id) ?? task;
    const limits = current.integration?.limits;
    if (!limits?.length) return;
    const history = this.store.tasks(undefined, { includeArchived: true });
    for (const q of limits)
      if (this.budget(q, history).used > q.maxImages) {
        const error = new AppError("生图额度已调整，本任务不再提交");
        error.definite = true;
        throw error;
      }
  }
  async prepare(task, signal, provider) {
    this.assertReservation(task);
    if (!task.integration.reference) return;
    if (task.input?.provider === "openai") {
      let total = 0;
      for (const role of ["reference", "mask", "markup"]) {
        const refs =
          role === "reference"
            ? (task.integration.references ?? [task.integration.reference])
            : [task.integration[role]].filter(Boolean);
        for (const ref of refs) {
          if (!/^references\/[a-f0-9]{64}\.bin$/.test(ref))
            throw new AppError("参考图归档路径无效");
          const bytes = await sharp(
            fs.readFileSync(path.join(this.store.directory, ref)),
            { limitInputPixels: 40000000 },
          )
            .rotate()
            .png()
            .toBuffer();
          total += bytes.length;
          if (bytes.length > 10 * 1024 * 1024 || total > 40 * 1024 * 1024)
            throw new AppError("处理后的图片超过输入大小限制");
          signal.throwIfAborted();
          await provider.upload(bytes, signal, role);
        }
      }
      task.input.body = modelRequest({
        ...task.integration,
        ...task.integration.options,
        sourceImage: "openai:reference",
      }).body;
      return;
    }
    const aspect = task.integration.aspect,
      [width, height] =
        aspect === "portrait"
          ? [768, 1024]
          : aspect === "landscape"
            ? [1280, 720]
            : [1024, 1024];
    const reference = task.integration.reference;
    const raw = /^references\/[a-f0-9]{64}\.bin$/.test(reference)
      ? fs.readFileSync(path.join(this.store.directory, reference))
      : Buffer.from(reference, "base64");
    if (raw.length > 10 * 1024 * 1024) throw new AppError("参考图片超过10MB");
    const image = sharp(raw, { limitInputPixels: 40000000 }).rotate();
    const meta = await image.metadata(),
      referenceSize = meta.autoOrient ?? meta;
    // Preserve the image's ratio and pixels when its direction already fits.
    // Only an explicit conflicting direction requires cropping; never pad white.
    const matches = referenceDirection(referenceSize) === aspect;
    const bytes = await image
      .resize(
        matches
          ? {
              width: 1536,
              height: 1536,
              fit: "inside",
              withoutEnlargement: true,
            }
          : { width, height, fit: "cover", position: "centre" },
      )
      .png()
      .toBuffer();
    if (bytes.length > 10 * 1024 * 1024)
      throw new AppError("参考图片处理后超过10MB");
    signal.throwIfAborted();
    const sourceImage = await provider.upload(bytes, signal);
    signal.throwIfAborted();
    task.input.body = modelRequest({ ...task.integration, sourceImage }).body;
  }
  settle(task) {
    if (!task.integration) return;
    const confirmedFree = task.output?.pointsCost === 0 &&
      ([5, 6, 7].includes(task.output.generateStatus) ||
        (["succeeded", "failed"].includes(task.status) && task.errorCode !== "TASK_TIMEOUT"));
    if (task.status === "cancelled" || confirmedFree)
      task.integration.charged = false;
  }
  record(task) {
    if (!task.integration) return;
    const folder = path.join(this.store.directory, "tasks", task.id);
    atomic(path.join(folder, "request.json"), {
      taskId: task.id,
      origin: task.origin,
      request: {
        ...task.integration,
        reference: Boolean(task.integration.reference),
      },
    });
    atomic(path.join(folder, "result.json"), {
      taskId: task.id,
      state: task.status,
      charged: task.integration.charged,
      submittedAt: task.integration.submittedAt ?? task.createdAt,
      startedAt: task.startedAt,
      deadlineAt: task.deadlineAt,
      pointsCost: task.output?.pointsCost ?? null,
      provider: task.input?.provider ?? "liblib",
      usage: task.output?.usage ?? null,
      costUSD: task.output?.costUSD ?? null,
      costEstimated: task.output?.costEstimated ?? null,
      providerStatus: task.providerStatus ?? null,
      files: task.files ?? [],
      archiveStatus: task.archiveStatus ?? null,
      failure: this.failure(task),
    });
  }
  failure(task) {
    if (task.integration?.legacyFailure) return task.integration.legacyFailure;
    if (task.status !== "failed" && !task.lastError) return undefined;
    return {
      stage: task.remoteId ? "provider" : "submit",
      category: taskFailureCategory(task),
      code:
        task.errorCode ??
        (task.output?.generateMsg?.trim() === "[-1]执行异常"
          ? "PROVIDER_EXECUTION_ERROR"
          : `PROVIDER_STATUS_${task.providerStatus ?? "UNKNOWN"}`),
      message:
        task.output?.generateMsg?.trim() === "[-1]执行异常"
          ? "供应商执行异常（-1）"
          : (taskFailureReason(task) ?? task.lastError ?? "供应商生成失败"),
      providerError: task.providerError,
      at: task.finishedAt ?? task.updatedAt,
    };
  }
  dto(task, positions) {
    return {
      id: task.id,
      tags: taskTags(task),
      model: task.integration.model,
      provider: task.input?.provider ?? "liblib",
      quality: task.integration.quality,
      options: task.integration.options,
      partialImages: task.partialImages,
      previewUrl: task.previewUrl,
      usage: task.output?.usage ?? undefined,
      costUSD: task.output?.costUSD ?? undefined,
      costEstimated: task.output?.costEstimated ?? undefined,
      aspect: task.integration.aspect,
      aspectSource: task.integration.aspectSource,
      state:
        { running: "pending", attention: "unknown" }[task.status] ??
        task.status,
      submittedAt: task.integration.submittedAt ?? task.createdAt,
      startedAt: task.startedAt ?? undefined,
      completedAt: task.finishedAt ?? undefined,
      pointsCost: task.output?.pointsCost ?? undefined,
      progress: task.progress || undefined,
      providerStatus: task.providerStatus,
      archived: task.archiveStatus === "complete",
      archiveError: ["partial", "failed"].includes(task.archiveStatus),
      delivery: task.integration.legacyDelivery ?? "none",
      autoSend: false,
      failure: this.failure(task),
      files: (task.files ?? [])
        .filter((f) => f.kind === "image")
        .map(({ url, size, sha256 }) => ({ url, size, sha256 })),
      queuePosition:
        task.status === "queued"
          ? positions?.get(task.id) ?? (this.store.tasks(["queued"]).findIndex((t) => t.id === task.id) + 1)
          : undefined,
    };
  }
  status({ clientId, instanceId, scope, limits = [] }) {
    // Quotas include archived charges, but queue positions use only visible tasks.
    const history = this.store.tasks(undefined, { includeArchived: true }),
      all = history.filter((t) => !t.archived),
      queued = all.filter((t) => t.status === "queued").reverse(),
      positions = new Map(queued.map((t, i) => [t.id, i + 1])),
      items = all.filter((t) => this.own(t, clientId, instanceId, scope)),
      s = this.manager.settings();
    const reason =
      !(s.accessKey && s.secretKey) && !s.openaiApiKey
        ? "请先配置 Liblib AK/SK 或 OpenAI API Key"
        : "";
    return {
      backend: this.backend,
      available: !reason,
      reason,
      limits: normalizeLimits(limits).map((q) => this.budget(q, history)),
      queue: {
        concurrency: s.maxConcurrency,
        active: all.filter(occupied).length,
        queued: queued.length,
        scopeActive: items.filter(occupied).length,
        scopeQueued: items.filter((t) => t.status === "queued").length,
      },
      tasks: items.slice(0, 50).map((t) => this.dto(t, positions)),
    };
  }
}
export { imageModels };
