import { updateTaskBadge } from "./navigation.js";
const $ = (s) => document.querySelector(s),
  form = $("#generation-form"),
  f = form.elements;
const escape = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const safeURL = (value) =>
  /^\/files\/picture\/[a-f0-9-]{36}-\d+\.(png|jpe?g|webp|gif|avif)$/.test(
    value ?? "",
  )
    ? value
    : "";
async function api(url, body) {
  const r = await fetch(url, {
    headers: { "content-type": "application/json" },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  const value = await r.json();
  if (!r.ok) throw Error(value.error ?? "请求失败");
  return value;
}
let models = [],
  defaults = {},
  identity,
  referenceFiles = [],
  objectURLs = [],
  pendingRequest;
const model = () => models.find((m) => m.id === f.model.value);
function updateFields() {
  const m = model(),
    openai = f.provider.value === "openai";
  $("#openai-parameters").disabled = !openai;
  $("#openai-parameters").classList.toggle("hidden", !openai);
  f.prompt.maxLength = openai ? 32000 : 2000;
  const gifOption = f.outputFormat.querySelector('[value=gif]');
  gifOption.disabled = !m?.outputFormats?.includes('gif');
  if (f.outputFormat.value === 'gif' && gifOption.disabled) f.outputFormat.value = 'png';
  const gif = openai && f.outputFormat.value === 'gif';
  const smallGifOption = f.size.querySelector('[value="512x512"]');
  smallGifOption.hidden = smallGifOption.disabled = !gif;
  $('#gif-parameters').classList.toggle('hidden', !gif);
  f.frameCount.disabled = f.frameDurationMs.disabled = !gif;
  f.complexity.disabled = !m?.complexities?.length;
  if (f.complexity.disabled) f.complexity.value = '';
  f.stream.disabled = gif;
  if (gif) f.stream.checked = false;
  f.background.querySelector('[value=transparent]').disabled = gif;
  if (gif && f.background.value === 'transparent') f.background.value = 'auto';
  $("#custom-size").classList.toggle("hidden", f.size.value !== "custom");
  f.outputCompression.disabled = !["jpeg", "webp"].includes(
    f.outputFormat.value,
  );
  const fidelity =
    referenceFiles.length &&
    (/gpt-image-1\.5/.test(m?.id ?? "") || m?.id === "gpt-image-1-mini");
  f.inputFidelity.disabled = !fidelity;
  f.inputFidelity.querySelector("[value=high]").disabled =
    m?.id === "gpt-image-1-mini";
  if (!fidelity) f.inputFidelity.value = "";
  f.editGuide.disabled = !referenceFiles.length || !openai || gif;
  f.editGuide.querySelector("[value=markup]").disabled =
    !m?.markup;
  if (
    f.editGuide.disabled ||
    (f.editGuide.value === "markup" && !m?.markup)
  )
    f.editGuide.value = "";
  $("#guide-upload").classList.toggle("hidden", !f.editGuide.value);
  f.partialImages.disabled = !f.stream.checked;
  const custom = m?.id.startsWith("gpt-image-2");
  for (const option of f.size.options)
    if (
      ["2048x2048", "2048x1152", "3840x2160", "custom"].includes(option.value)
    )
      option.disabled = !custom;
  if (f.size.selectedOptions[0]?.disabled) f.size.value = "auto";
  $("#model-price").textContent = m?.price ?? "";
}
function updateModels() {
  const current = f.model.value;
  f.model.innerHTML = models
    .filter((m) => (m.provider ?? "liblib") === f.provider.value)
    .map((m) => `<option value="${escape(m.id)}">${escape(m.name)}</option>`)
    .join("");
  const preferred = referenceFiles.length
    ? defaults.imageModel
    : defaults.textModel;
  if ([...f.model.options].some((o) => o.value === current))
    f.model.value = current;
  else if ([...f.model.options].some((o) => o.value === preferred))
    f.model.value = preferred;
  else if (f.provider.value === "openai") f.model.value = "gpt-image-2.6-flare";
  updateQuality();
}
function updateQuality() {
  const values = model()?.qualities ?? ["auto"];
  f.quality.innerHTML = values
    .map((q) => `<option>${escape(q)}</option>`)
    .join("");
  if (values.includes(defaults.openaiQuality))
    f.quality.value = defaults.openaiQuality;
  updateFields();
}
function referencesChanged() {
  for (const url of objectURLs) URL.revokeObjectURL(url);
  objectURLs = [];
  $("#reference-previews").innerHTML = referenceFiles
    .map((file, i) => {
      const url = URL.createObjectURL(file);
      objectURLs.push(url);
      return `<div class="reference-tile"><img src="${url}" alt="参考图 ${i + 1}"><button type="button" data-primary="${i}">${i === 0 ? "主图" : "设为主图"}</button></div>`;
    })
    .join("");
  updateFields();
  pendingRequest = undefined;
}
f.provider.addEventListener("change", updateModels);
f.model.addEventListener("change", updateQuality);
form.addEventListener("input", () => {
  pendingRequest = undefined;
  updateFields();
});
f.references.addEventListener("change", () => {
  referenceFiles = [...f.references.files];
  referencesChanged();
});
$("#clear-references").addEventListener("click", () => {
  referenceFiles = [];
  f.references.value = "";
  referencesChanged();
});
$("#reference-previews").addEventListener("click", (event) => {
  const button = event.target.closest("[data-primary]");
  if (!button) return;
  const index = Number(button.dataset.primary);
  referenceFiles.unshift(...referenceFiles.splice(index, 1));
  referencesChanged();
});
const file64 = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(Error("图片读取失败"));
    reader.readAsDataURL(file);
  });
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#generation-error").classList.add("hidden");
  $("#generate-submit").disabled = true;
  try {
    const openai = f.provider.value === "openai",
      m = model(),
      count = Number(f.count.value),
      guide = f.editGuide.value ? f.guide.files[0] : undefined;
    if (!Number.isInteger(count) || count < 1 || count > 10)
      throw Error("图片数量为1–10");
    if (referenceFiles.length > (openai ? 16 : 1))
      throw Error(openai ? "最多16张参考图" : "此模式只支持一张参考图");
    if (!m?.[referenceFiles.length ? "image" : "text"])
      throw Error("该模型不支持当前生成方式");
    const files = [...referenceFiles, ...(guide ? [guide] : [])];
    if (
      files.some((file) => file.size > 10 * 1024 * 1024) ||
      files.reduce((n, file) => n + file.size, 0) > 40 * 1024 * 1024
    )
      throw Error("每张图片最多10MB，总共40MB");
    if (f.editGuide.value && !guide) throw Error("请选择透明PNG蒙版或标注图");
    const references = await Promise.all(referenceFiles.map(file64));
    const payload = {
      clientId: "image-console",
      instanceId: identity.instanceId,
      model: m.id,
      prompt: f.prompt.value,
      aspect: f.aspect.value || undefined,
      tags: ["image-console:playground"],
    };
    if (openai) {
      Object.assign(payload, {
        quality: f.quality.value,
        background: f.background.value,
        outputFormat: f.outputFormat.value,
        moderation: f.moderation.value,
        stream: f.stream.checked,
      });
      if (!f.complexity.disabled && f.complexity.value) payload.complexity = f.complexity.value;
      if (f.outputFormat.value === 'gif') {
        payload.frameCount = Number(f.frameCount.value);
        payload.frameDurationMs = Number(f.frameDurationMs.value);
      }
      if (f.size.value !== "auto" || payload.outputFormat === "gif")
        payload.size =
          f.size.value === "custom"
            ? `${Number(f.width.value)}x${Number(f.height.value)}`
            : f.size.value;
      if (!f.outputCompression.disabled && f.outputCompression.value !== "")
        payload.outputCompression = Number(f.outputCompression.value);
      if (!f.inputFidelity.disabled && f.inputFidelity.value)
        payload.inputFidelity = f.inputFidelity.value;
      if (f.stream.checked)
        payload.partialImages = Number(f.partialImages.value);
      if (references.length) payload.references = references;
      if (guide) payload[f.editGuide.value] = await file64(guide);
    } else if (references.length) payload.reference = references[0];
    pendingRequest ??= crypto.randomUUID();
    let accepted = 0;
    try {
      for (let i = 0; i < count; i++) {
        await api("/api/generation/tasks", {
          ...payload,
          requestId: pendingRequest + "-" + i,
        });
        accepted++;
        $("#generation-status").textContent = `${accepted} / ${count} 张已入队`;
      }
    } catch (error) {
      throw Error(`${accepted} 张已入队；其余受理失败：${error.message}`);
    }
    pendingRequest = undefined;
    await refresh();
  } catch (error) {
    $("#generation-error").textContent = error.message;
    $("#generation-error").classList.remove("hidden");
  } finally {
    $("#generate-submit").disabled = false;
  }
});
async function refresh() {
  const state = await api(
    "/api/state?tag=image-console%3Aplayground&limit=100",
  );
  updateTaskBadge(state.stats);
  $("#queue-summary").textContent =
    `执行 ${state.stats.active} / ${state.settings.maxConcurrency} · 排队 ${state.stats.counts.queued}`;
  if (!state.tasks.length) return;
  $("#generation-gallery").innerHTML = state.tasks
    .map((t) => {
      const image = t.files?.find((file) => file.kind === "image"),
        url = safeURL(image?.url ?? t.previewUrl),
        preview = !image && !!url;
      const status =
        t.status === "queued"
          ? `排队第 ${t.queuePosition} 位`
          : ({
              preparing: "准备参考图",
              submitting: "生成中",
              running: "生成中",
              succeeded: "已完成",
              failed: "生成失败",
              unknown: "结果待确认",
              attention: "需要关注",
              cancelled: "已取消",
            }[t.status] ?? t.status);
      return `<article class="creation-card"><div class="creation-image">${url ? `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer"><img src="${escape(url)}" alt="${preview ? "生成中预览" : "生成图片"}"></a>` : `<div class="creation-pending">${escape(status)}</div>`}</div><div class="creation-meta"><strong>${escape(t.modelName)} · ${escape(t.quality ?? "")}</strong>${preview ? '<span class="preview-badge">生成中预览</span>' : ""}<p>${escape(status)}${image?.contentType === "image/gif" ? ` · GIF ${escape(image.frames ?? "?")}帧 · ${escape((image.durationMs ?? 0) / 1000)}秒` : ""} · ${new Date(t.createdAt).toLocaleString()}</p><p>${t.provider === "openai" ? (t.costUSD == null ? "美元费用待确认" : `约 USD ${Number(t.costUSD).toFixed(6)}`) : `${escape(t.pointsCost ?? "待确认")} 积分`}${t.usage ? ` · 输入 ${escape(t.usage.input_tokens ?? "?")} / 输出 ${escape(t.usage.output_tokens ?? "?")} token` : ""}</p>${t.failureReason || t.lastError ? `<p>${escape(t.failureReason || t.lastError)}</p>` : ""}<div class="creation-links">${image ? `<a href="${escape(safeURL(image.url))}" download>下载原图 ↗</a>` : ""}<a href="/?q=${encodeURIComponent(t.id)}">任务详情 ↗</a></div></div></article>`;
    })
    .join("");
}
try {
  const [catalog, settings, health] = await Promise.all([
    api("/api/models"),
    api("/api/generation/settings"),
    api("/api/health"),
  ]);
  models = catalog.models;
  defaults = settings;
  identity = health;
  updateModels();
  await refresh();
} catch (error) {
  $("#generation-error").textContent = error.message;
  $("#generation-error").classList.remove("hidden");
}
setInterval(() => {
  if (!document.hidden)
    void refresh().catch(() => {
      $("#queue-summary").textContent = "正在重连";
    });
}, 1500);
window.addEventListener("beforeunload", () =>
  objectURLs.forEach((url) => URL.revokeObjectURL(url)),
);
