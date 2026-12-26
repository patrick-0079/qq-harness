import { updateTaskBadge } from "./navigation.js";
const $ = (selector) => document.querySelector(selector);
const escapeHtml = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const stateNames = {
  queued: "排队中",
  preparing: "准备参考图",
  submitting: "提交中",
  running: "生成中",
  attention: "需要关注",
  unknown: "结果待确认",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
const providerNames = {
  1: "云端排队",
  2: "执行中",
  3: "已生图",
  4: "审核中",
  5: "成功",
  6: "失败",
  7: "超时",
};
const archiveNames = {
  pending: "等待本地保存",
  saving: "正在保存到本地",
  complete: "已保存到本地",
  partial: "部分文件保存失败",
  failed: "本地保存失败",
};
const eventNames = {
  queued: "进入队列",
  submitting: "开始提交",
  submitted: "提交成功",
  request: "API 请求",
  progress: "状态变化",
  succeeded: "生成完成",
  failed: "任务失败",
  cancelled: "取消排队",
  recovery: "重启恢复",
  "poll-error": "查询失败",
  unconfirmed: "提交待确认",
  reconciled: "人工核对",
  retry: "复制重试",
  "credentials-required": "需要原账号密钥",
  "internal-error": "本地异常",
  "archive-started": "开始保存文件",
  "asset-saved": "文件已保存",
  "archive-completed": "文件保存完成",
  "archive-error": "文件保存失败",
  "archive-retry": "重试文件保存",
  "archive-interrupted": "保存中断",
  "callback-sending": "发送完成回调",
  "callback-delivered": "完成回调已送达",
  "callback-error": "完成回调失败",
  "callback-retry": "重试完成回调",
};
const pageParams = new URLSearchParams(location.search);
let snapshot,
  presetData,
  currentPreset,
  filter = "",
  search = "",
  tag = pageParams.get("tag") || "",
  offset = 0,
  selectedId;
let refreshTimer,
  toastTimer,
  presetsLoading,
  refreshSequence = 0,
  detailSequence = 0;
const limit = 30;

function duration(ms) {
  if (ms < 1000) return "< 1s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
function date(value, full = false) {
  return value == null
    ? "—"
    : new Date(value).toLocaleString(
        "zh-CN",
        full
          ? { hour12: false }
          : {
              month: "2-digit",
              day: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
              hour12: false,
            },
      );
}
function badge(task) {
  return `<span class="status-badge status-${escapeHtml(task.status)}">${stateNames[task.status] || escapeHtml(task.status)}</span>`;
}
function toast(message) {
  clearTimeout(toastTimer);
  $("#toast").textContent = message;
  $("#toast").classList.remove("hidden");
  toastTimer = setTimeout(() => $("#toast").classList.add("hidden"), 4500);
}
function formError(id, error) {
  $(id).textContent = error.message;
  $(id).classList.remove("hidden");
}
async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data;
  try {
    data = await res.json();
  } catch {
    throw Error("服务响应格式不正确");
  }
  if (!res.ok) throw Error(data.error || `请求失败 ${res.status}`);
  return data;
}
function imageUrl(value) {
  try {
    const url = new URL(value, location.origin);
    if (
      url.protocol === "https:" ||
      (url.origin === location.origin &&
        /^\/files\/(picture|vide)\/[a-f0-9-]{36}-\d+\.(png|jpe?g|webp|gif|avif|mp4|webm|mov)$/.test(
          url.pathname,
        ))
    )
      return url.href;
  } catch {}
  return "";
}
function safeImage(image, css = "") {
  const url = imageUrl(image.imageUrl);
  return url
    ? `<img src="${escapeHtml(url)}" class="${css}" alt="生成图片" loading="lazy" referrerpolicy="no-referrer">`
    : "";
}
function queueNote(task) {
  if (task.status === "queued" && task.lastError) return "等待原账号密钥";
  if (task.queuePosition) return `队列第 ${task.queuePosition} 位`;
  if (task.status === "running")
    return `${providerNames[task.providerStatus] || "等待云端状态"} · ${Math.round(task.progress * 100)}%`;
  if (task.status === "submitting")
    return task.provider === "openai"
      ? "OpenAI 正在生成 · 等待最终结果"
      : "正在获取云端 UUID";
  if (task.status === "unknown") return "保留并发占位 · 请核对";
  if (task.status === "attention") return "持续查询 · 保留占位";
  if (task.archiveStatus) return archiveNames[task.archiveStatus];
  return "";
}
function render() {
  if (!snapshot) return;
  const { settings: s, stats, tasks, total } = snapshot;
  const configured = (s.hasAccessKey && s.hasSecretKey) || s.hasOpenaiApiKey;
  updateTaskBadge(stats);
  $("#active-count").textContent = stats.active;
  $("#concurrency-count").textContent = s.maxConcurrency;
  $("#queued-count").textContent = stats.counts.queued;
  $("#success-count").textContent = stats.counts.succeeded;
  $("#average-time").textContent = stats.counts.succeeded
    ? duration(stats.averageRunMs)
    : "—";
  $("#active-note").textContent =
    stats.active > s.maxConcurrency
      ? "等待已有云端任务结束"
      : `${Math.max(0, s.maxConcurrency - stats.active)} 个可用并发位`;
  $("#queue-note").textContent = s.paused
    ? "调度已暂停 · 仍在监控云端任务"
    : "按进入顺序依次提交";
  $("#list-total").textContent = total;
  $("#api-status").textContent =
    [
      s.hasAccessKey && s.hasSecretKey && "LiblibAI",
      s.hasOpenaiApiKey && "OpenAI",
    ]
      .filter(Boolean)
      .join(" / ") + (configured ? " · 已配置" : "API · 待配置");
  $("#api-status").classList.toggle("ready", configured);
  $("#pause-queue").textContent = s.paused ? "▷ 恢复调度" : "Ⅱ 暂停调度";
  $("#dispatch-note").textContent =
    `提交间隔 ${s.submitIntervalMs / 1000}s · 查询间隔 ${s.pollIntervalMs / 1000}s`;
  const attentionCount = stats.counts.unknown + stats.counts.attention;
  const blockedQueued = stats.blockedQueued;
  $("#attention-banner").classList.toggle(
    "hidden",
    !attentionCount &&
      !blockedQueued &&
      !stats.archiveFailures &&
      !s.paused &&
      configured,
  );
  $("#attention-banner").textContent = attentionCount
    ? `${attentionCount} 个任务需要关注。未确认云端结束前仍占用并发，请打开任务详情查看或核对。`
    : blockedQueued
      ? "队首任务正在等待原账号 API 密钥。请在运行设置中恢复原账号密钥。"
      : stats.archiveFailures
        ? `${stats.archiveFailures} 个任务的本地文件保存失败。打开详情可重试保存，不会重新生成。`
        : s.paused
          ? "任务调度已暂停。正在云端执行的任务仍会持续监控。"
          : "请在运行设置中配置 Liblib AK/SK 或 OpenAI API Key，配置后即可创建对应供应商任务。";
  $("#task-rows").innerHTML = tasks
    .map((task) => {
      const failure = task.failureReason || (["failed", "unknown"].includes(task.status) ? task.lastError : "");
      return `<tr>
    <td><div class="task-identity"><span class="task-icon">▧</span><div><button class="task-title" data-detail="${task.id}" title="${escapeHtml(task.title)}">${escapeHtml(task.title)}</button><div class="task-meta"><span>${escapeHtml(task.presetName)}</span>${(task.tags || []).map((t) => `<span>${escapeHtml(t)}</span>`).join("")}</div></div></div></td>
    <td><span class="task-model" title="${escapeHtml(task.modelName || "未记录 / 无法识别")}">${escapeHtml(task.modelName || "未记录 / 无法识别")}</span></td>
    <td>${badge(task)}${["running", "attention"].includes(task.status) && task.remoteId ? `<progress class="task-progress" value="${task.progress}" max="1" aria-label="生成进度"></progress>` : ""}<div class="status-extra" title="${escapeHtml(task.lastError || "")}">${escapeHtml(queueNote(task))}</div></td>
    <td class="task-failure">${failure ? `<div class="failure-reason">${escapeHtml(failure)}</div>${task.errorCode ? `<div class="secondary-line failure-code">${escapeHtml(task.errorCode)}</div>` : ""}` : '<span class="no-output">—</span>'}</td>
    <td>${task.provider === "openai" ? (task.costUSD == null ? '<span class="no-output">美元待确认</span>' : `约 USD ${Number(task.costUSD).toFixed(6)}`) + (task.usage ? `<div class="secondary-line">输入 ${escapeHtml(task.usage.input_tokens ?? "?")} / 输出 ${escapeHtml(task.usage.output_tokens ?? "?")} token</div>` : "") : task.pointsCost == null ? '<span class="no-output">待确认</span>' : `${escapeHtml(task.pointsCost)} 积分`}</td>
    <td><div class="timing-main">${duration(task.timing.queueMs)}<span>/</span>${task.startedAt == null ? "—" : duration(task.timing.runMs)}</div><div class="secondary-line">总耗时 ${duration(task.timing.totalMs)}</div></td>
    <td><div class="date-main">${date(task.createdAt)}</div><div class="secondary-line">${task.id.slice(0, 8)}</div></td>
    <td><div class="thumbnails">${
      task.images?.length
        ? task.images
            .slice(0, 3)
            .map(
              (image) =>
                `<a href="${escapeHtml(imageUrl(image.imageUrl))}" target="_blank" rel="noopener noreferrer">${safeImage(image, "thumbnail")}</a>`,
            )
            .join("")
        : task.videos?.length
          ? `<button class="text-button" data-detail="${task.id}">▷ ${task.videos.length} 个本地视频</button>`
          : '<span class="no-output">—</span>'
    }</div></td>
    <td><div class="row-actions"><button class="text-button" data-detail="${task.id}">详情 ↗</button>${task.status === "queued" ? `<button class="text-button danger" data-cancel="${task.id}">取消</button>` : ""}</div></td>
  </tr>`;
    })
    .join("");
  $("#empty-state").classList.toggle("hidden", tasks.length > 0);
  $("#empty-state h3").textContent = stats.total
    ? "没有符合条件的任务"
    : "从第一份创意开始";
  $("#empty-state p").textContent = stats.total
    ? "尝试调整状态筛选或搜索关键词。"
    : "新建任务后，系统会自动排队并跟踪生成过程。";
  $("#result-range").textContent = total
    ? `显示 ${offset + 1}–${offset + tasks.length}，共 ${total} 个任务`
    : "0 个任务";
  $("#page-label").textContent =
    `${Math.floor(offset / limit) + 1} / ${Math.max(1, Math.ceil(total / limit))}`;
  $("#prev-page").disabled = offset === 0;
  $("#next-page").disabled = offset + limit >= total;
}
async function refresh() {
  const sequence = ++refreshSequence;
  if (!currentPreset && !presetsLoading) {
    presetsLoading = loadPresets()
      .then(enableCreation)
      .catch((error) => toast(`加载生成类型失败：${error.message}`))
      .finally(() => { presetsLoading = undefined; });
  }
  try {
    const result = await api(
      `/api/state?${new URLSearchParams({ status: filter, q: search, tag, offset, limit })}`,
    );
    if (sequence !== refreshSequence) return;
    snapshot = result;
    enableCreation();
    if (offset && offset >= result.total) {
      offset = Math.max(0, Math.ceil(result.total / limit) - 1) * limit;
      return refresh();
    }
    render();
    $("#connection").textContent = "已连接";
    $("#connection").classList.remove("offline");
    if (
      $("#detail-dialog").open &&
      selectedId &&
      ![...document.querySelectorAll("#detail-body video")].some(
        (video) => !video.paused,
      )
    )
      await refreshDetail();
  } catch (error) {
    if (sequence !== refreshSequence) return;
    $("#connection").textContent = "连接中断";
    $("#connection").classList.add("offline");
    if (!snapshot) {
      $("#empty-state").classList.remove("hidden");
      $("#empty-state h3").textContent = "暂时无法连接本地服务";
      $("#empty-state p").textContent = error.message;
    }
  }
}
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 150);
}
function syncSimpleBody() {
  if (currentPreset?.id === "openai") {
    $("#request-body").value = JSON.stringify(
      {
        model: $("#openai-model").value,
        prompt: $("#prompt").value,
        n: 1,
        quality: $("#openai-quality").value,
      },
      null,
      2,
    );
    return;
  }
  if (
    $("#edit-json").checked ||
    !["star3", "star3-image"].includes(currentPreset?.id)
  )
    return;
  const body = structuredClone(currentPreset.body);
  body.generateParams.prompt = $("#prompt").value;
  body.generateParams.imgCount = Number($("#img-count").value);
  if (currentPreset.id === "star3") {
    if ($("#aspect").value === "auto") delete body.generateParams.aspectRatio;
    else body.generateParams.aspectRatio = $("#aspect").value;
  }
  if (currentPreset.id === "star3-image")
    body.generateParams.sourceImage = $("#source-image").value;
  $("#request-body").value = JSON.stringify(body, null, 2);
}
function selectPreset() {
  currentPreset = presetData.presets.find((p) => p.id === $("#preset").value);
  const simple = ["star3", "star3-image", "openai"].includes(currentPreset.id);
  $("#openai-fields").classList.toggle("hidden", currentPreset.id !== "openai");
  $("#edit-json").parentElement.classList.toggle(
    "hidden",
    currentPreset.id === "openai",
  );
  $("#simple-fields").classList.toggle("hidden", !simple);
  $("#reference-field").classList.toggle(
    "hidden",
    currentPreset.id !== "star3-image",
  );
  $("#aspect-fields").classList.toggle(
    "hidden",
    !["star3", "openai"].includes(currentPreset.id),
  );
  $("#raw-paths").classList.toggle("hidden", currentPreset.id !== "raw");
  $("#edit-json").checked = !simple;
  $("#edit-json").disabled = !simple;
  $("#json-fields").classList.toggle("hidden", simple);
  $("#request-body").value = JSON.stringify(currentPreset.body, null, 2);
  $("#submit-path").value = currentPreset.submitPath;
  $("#status-path").value = currentPreset.statusPath;
  $("#template-help").textContent =
    currentPreset.id === "comfy"
      ? "请粘贴 Liblib 工作流 API 页面提供的完整请求 Body；各工作流的 templateUuid、workflowUuid 和节点参数不同。"
      : currentPreset.id === "custom"
        ? "请按模型 API 页面填写 checkPointId 和生成参数。"
        : "参数按 JSON 原样提交。请根据对应接口的最新文档检查参数。";
  $("#prompt").required = simple;
  $("#source-image").required = currentPreset.id === "star3-image";
  syncSimpleBody();
  toggleJsonFields();
}
function toggleJsonFields() {
  const edit = $("#edit-json").checked;
  $("#json-fields").classList.toggle("hidden", !edit);
  $("#simple-fields").classList.toggle(
    "hidden",
    edit || !["star3", "star3-image", "openai"].includes(currentPreset.id),
  );
  $("#prompt").required =
    !edit && ["star3", "star3-image", "openai"].includes(currentPreset.id);
  $("#source-image").required = !edit && currentPreset.id === "star3-image";
  $("#source-image").disabled = edit || currentPreset.id !== "star3-image";
  $("#img-count").disabled = edit || currentPreset.id !== "star3";
  $("#request-body").required = edit;
}
function enableCreation() {
  if (!snapshot || !currentPreset) return;
  for (const button of document.querySelectorAll('#new-task, [data-action="new"]'))
    button.disabled = false;
}
function openCreate() {
  if (!snapshot || !currentPreset) return toast("正在连接本地服务，请稍后重试");
  if (
    !(snapshot.settings.hasAccessKey && snapshot.settings.hasSecretKey) &&
    !snapshot.settings.hasOpenaiApiKey
  ) {
    toast("请先配置供应商 API 密钥");
    return openSettings();
  }
  $("#create-error").classList.add("hidden");
  $("#create-dialog").showModal();
}
function openSettings() {
  location.assign("/settings");
}
function jsonPanel(value) {
  return `<pre class="detail-json">${escapeHtml(JSON.stringify(value, null, 2))}</pre>`;
}
async function openDetail(id) {
  selectedId = id;
  $("#detail-title").textContent = "任务详情";
  $("#detail-body").textContent = "加载中…";
  $("#detail-actions").innerHTML = "";
  $("#detail-dialog").showModal();
  await refreshDetail();
}
async function refreshDetail() {
  const id = selectedId;
  const sequence = ++detailSequence;
  let task;
  try {
    task = await api(`/api/tasks/${id}`);
  } catch (error) {
    if (selectedId === id) $("#detail-body").textContent = error.message;
    return;
  }
  if (
    selectedId !== id ||
    sequence !== detailSequence ||
    !$("#detail-dialog").open
  )
    return;
  // Preserve expanded traces and editable UUID during live refreshes.
  const expanded = new Set(
    [...$("#detail-body").querySelectorAll("details[open]")].map(
      (el) => el.dataset.eventId,
    ),
  );
  const remoteDraft = $("#reconcile-id")?.value || "";
  const focused = document.activeElement?.id;
  const selection =
    focused === "reconcile-id"
      ? [
          document.activeElement.selectionStart,
          document.activeElement.selectionEnd,
        ]
      : null;
  $("#detail-title").textContent = task.title;
  $("#detail-body").innerHTML =
    `<div>${badge(task)}<div class="detail-id">本地 ID：${task.id}<br>标签：${(task.tags || []).map(escapeHtml).join(" · ") || "无"}<br>云端 UUID：${escapeHtml(task.remoteId || "尚未获得")}<br>创建：${date(task.createdAt, true)} · 开始：${date(task.startedAt, true)} · 结束：${date(task.finishedAt, true)}<br>任务超时截止：${task.deadlineAt == null ? "开始执行后计算" : date(task.deadlineAt, true)}</div></div>
    <dl class="detail-summary"><div><dt>排队耗时</dt><dd>${duration(task.timing.queueMs)}</dd></div><div><dt>生成耗时</dt><dd>${task.startedAt == null ? "—" : duration(task.timing.runMs)}</dd></div><div><dt>总耗时</dt><dd>${duration(task.timing.totalMs)}</dd></div><div><dt>云端进度 / 积分</dt><dd>${Math.round(task.progress * 100)}% / ${escapeHtml(task.output?.pointsCost ?? "—")}</dd></div></dl>
    ${task.failureReason || task.lastError ? `<div class="notice">${escapeHtml(task.failureReason || task.lastError)}</div>` : ""}
    ${task.providerError?.requestId ? `<p class="detail-id">供应商请求 ID：${escapeHtml(task.providerError.requestId)}</p>` : ""}
    ${task.status === "unknown" ? `<section class="detail-section"><h3>核对云端任务</h3><p class="reconcile-help">${task.input.provider === "openai" ? "请核对 OpenAI 账号请求记录；同步图片接口不能通过请求 ID 查询。确认任务已结束后才可释放并发占位；窗口额度仍按原记账保留。" : "请在 Liblib 核对提交结果。填写已有 UUID 可以恢复监控；只有确认云端未接单或任务已结束后才可释放占位。"}</p><form id="reconcile-form" class="reconcile-form"><input id="reconcile-id" placeholder="填入云端 generateUuid" value="${escapeHtml(remoteDraft)}" required pattern="[\\w-]{1,160}"><button class="secondary" type="submit">恢复监控</button><button class="text-button danger" type="button" id="resolve-unknown">已核对，释放占位</button></form></section>` : ""}
    <section class="detail-section"><h3>生成输出 · ${escapeHtml(archiveNames[task.archiveStatus] || "暂无本地文件")}</h3>${task.images?.length ? `<div class="output-grid">${task.images.map((image, i) => `<a href="${escapeHtml(imageUrl(image.imageUrl))}" target="_blank" rel="noopener noreferrer">${safeImage(image)}<span>图片 ${i + 1} · 打开原图 ↗</span></a>`).join("")}</div>` : ""}${task.videos?.length ? `<div class="output-grid">${task.videos.map((video) => `<video controls preload="metadata" src="${escapeHtml(imageUrl(video.videoUrl))}"></video>`).join("")}</div>` : ""}<p class="output-note">图片保存于数据目录的 picture，视频保存于 vide。完整云端返回值保留在输出记录中。</p>${task.archiveErrors?.length ? jsonPanel(task.archiveErrors) : ""}${task.files?.length ? jsonPanel(task.files) : ""}</section>
    ${task.callback ? `<section class="detail-section"><h3>完成回调 · ${{ waiting: "等待任务结束", sending: "发送中", delivered: "已送达", retrying: "等待重试", failed: "失败" }[task.callback.status] || "等待发送"}</h3>${jsonPanel({ ...task.callback, payload: undefined })}</section>` : ""}
    <section class="detail-section"><h3>输入参数 · ${escapeHtml(task.input.submitPath)}</h3>${jsonPanel(task.input.body)}</section>
    <section class="detail-section"><h3>输出记录 · 查询 ${task.pollCount} 次</h3>${jsonPanel(task.output)}</section>
    <section class="detail-section"><h3>事件与请求追踪 · 最近 200 条</h3><div class="timeline">${[
      ...task.events,
    ]
      .reverse()
      .map(
        (event) =>
          `<details data-event-id="${event.id}" ${expanded.has(String(event.id)) ? "open" : ""}><summary><time>${date(event.time)}</time><span>${escapeHtml(eventNames[event.kind] || event.kind)}</span><span class="event-path">${escapeHtml(event.path || event.message || "")}</span>${event.durationMs != null ? `<span class="event-ms">${event.durationMs}ms${event.httpStatus ? ` · HTTP ${event.httpStatus}` : ""}</span>` : ""}</summary>${jsonPanel(event)}</details>`,
      )
      .join("")}</div></section>`;
  $("#detail-actions").innerHTML =
    `<span>状态：${escapeHtml(providerNames[task.providerStatus] || stateNames[task.status])}</span><div class="detail-actions-group"><a class="secondary" href="/api/tasks/${id}/export" download>导出 JSON</a><button class="secondary" id="copy-task-id">复制 UUID</button>${["partial", "failed"].includes(task.archiveStatus) ? `<button class="secondary" data-archive="${id}">重试保存</button>` : ""}${task.callback?.status === "failed" ? `<button class="secondary" data-callback-retry="${id}">重试回调</button>` : ""}${task.status === "queued" ? `<button class="secondary" data-cancel="${id}">取消排队</button>` : ""}${!task.archived && ["succeeded", "failed", "cancelled"].includes(task.status) ? `<button class="primary" data-retry="${id}">${task.status === "succeeded" ? "再次生成" : "重新排队"}</button>` : ""}</div>`;
  $("#copy-task-id").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(task.remoteId || id);
      toast("已复制");
    } catch {
      toast("复制失败，可在详情中选择 UUID 复制");
    }
  });
  $("#reconcile-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await api(`/api/tasks/${id}/reconcile`, {
        method: "POST",
        body: { remoteId: $("#reconcile-id").value.trim() },
      });
      toast("已恢复云端任务监控");
      scheduleRefresh();
    } catch (error) {
      toast(error.message);
    }
  });
  $("#resolve-unknown")?.addEventListener("click", async () => {
    if (
      !confirm(
        "请确认你已在供应商处核对：此任务未被接单或已经结束。释放占位后会继续调度队列。",
      )
    )
      return;
    try {
      await api(`/api/tasks/${id}/reconcile`, {
        method: "POST",
        body: { confirmRemoteFinished: true },
      });
      toast("已释放本地占位");
      scheduleRefresh();
    } catch (error) {
      toast(error.message);
    }
  });
  if (selection && $("#reconcile-id")) {
    $("#reconcile-id").focus();
    $("#reconcile-id").setSelectionRange(...selection);
  }
}

document.addEventListener("click", async (event) => {
  const archive = event.target.closest("[data-archive]");
  const callbackRetry = event.target.closest("[data-callback-retry]");
  if (archive || callbackRetry) {
    const id = archive
      ? archive.dataset.archive
      : callbackRetry.dataset.callbackRetry;
    try {
      await api(`/api/tasks/${id}/${archive ? "archive" : "callback/retry"}`, {
        method: "POST",
        body: {},
      });
      toast(archive ? "已重新安排本地保存" : "已重新安排完成回调");
      scheduleRefresh();
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  const close = event.target.closest("[data-close]");
  if (close) {
    $(`#${close.dataset.close}`).close();
    return;
  }
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action === "settings") openSettings();
  if (action === "new") openCreate();
  const detail = event.target.closest("[data-detail]");
  if (detail) return openDetail(detail.dataset.detail);
  const cancel = event.target.closest("[data-cancel]");
  if (cancel) {
    try {
      await api(`/api/tasks/${cancel.dataset.cancel}/cancel`, {
        method: "POST",
        body: {},
      });
      toast("已取消排队");
      scheduleRefresh();
    } catch (error) {
      toast(error.message);
    }
  }
  const retry = event.target.closest("[data-retry]");
  if (retry) {
    if (!confirm("创建新的生成任务将再次产生供应商费用，是否继续？")) return;
    retry.disabled = true;
    try {
      await api(`/api/tasks/${retry.dataset.retry}/retry`, {
        method: "POST",
        body: {},
      });
      toast("已创建新任务并排队，原任务记录已保留");
      $("#detail-dialog").close();
      scheduleRefresh();
    } catch (error) {
      toast(error.message);
      retry.disabled = false;
    }
  }
});
$("#new-task").addEventListener("click", openCreate);
$("#refresh").addEventListener("click", refresh);
$(".tabs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-filter]");
  if (!button) return;
  filter = button.dataset.filter;
  offset = 0;
  for (const tab of document.querySelectorAll("[data-filter]"))
    tab.classList.toggle("active", tab === button);
  refresh();
});
let searchTimer;
$("#tag-filter").value = tag;
$("#tag-filter").addEventListener("input", (event) => {
  tag = event.target.value.trim();
  offset = 0;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(refresh, 250);
});
$("#search").addEventListener("input", (event) => {
  search = event.target.value;
  offset = 0;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(refresh, 250);
});
$("#prev-page").addEventListener("click", () => {
  offset = Math.max(0, offset - limit);
  refresh();
});
$("#next-page").addEventListener("click", () => {
  offset += limit;
  refresh();
});
$("#pause-queue").addEventListener("click", async () => {
  if (!snapshot) return;
  try {
    await api("/api/settings", {
      method: "PATCH",
      body: { paused: !snapshot.settings.paused },
    });
    await refresh();
  } catch (error) {
    toast(error.message);
  }
});
$("#preset").addEventListener("change", selectPreset);
for (const selector of ["#prompt", "#aspect", "#img-count", "#source-image"])
  $(selector).addEventListener("input", syncSimpleBody);
$("#edit-json").addEventListener("change", () => {
  if (!$("#edit-json").checked) syncSimpleBody();
  toggleJsonFields();
});
$("#reset-template").addEventListener("click", selectPreset);
$("#detail-dialog").addEventListener("close", () => {
  selectedId = null;
  detailSequence++;
});
$("#create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("#create-error").classList.add("hidden");
  const button = $("#create-submit");
  button.disabled = true;
  try {
    syncSimpleBody();
    let body;
    try {
      body = JSON.parse($("#request-body").value);
    } catch {
      throw Error("请求 JSON 格式不正确");
    }
    const count = Number($("#batch-count").value);
    if (!Number.isInteger(count) || count < 1 || count > 20)
      throw Error("任务数量应为 1–20 的整数");
    if (currentPreset.id === "openai") {
      const file = $("#openai-reference").files[0];
      let reference;
      if (file) {
        if (file.size > 10 * 1024 * 1024) throw Error("参考图片超过 10MB");
        reference = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1]);
          reader.onerror = () => reject(Error("参考图读取失败"));
          reader.readAsDataURL(file);
        });
      }
      const identity = await api("/api/health");
      let accepted = 0;
      try {
        for (let i = 0; i < count; i++) {
          await api("/api/generation/tasks", {
            method: "POST",
            body: {
              clientId: "image-console",
              instanceId: identity.instanceId,
              requestId: crypto.randomUUID(),
              model: body.model,
              quality: body.quality,
              prompt: body.prompt,
              reference,
              aspect:
                $("#aspect").value === "auto" ? undefined : $("#aspect").value,
              title: $("#create-form").elements.title.value.trim() || undefined,
              callbackUrl: $("#callback-url").value.trim() || undefined,
            },
          });
          accepted++;
        }
      } catch (error) {
        throw Error(`${accepted} 个任务已入队；后续未受理：${error.message}`);
      }
      $("#create-dialog").close();
      toast(`${accepted} 个任务已加入队列`);
      offset = 0;
      scheduleRefresh();
      return;
    }
    const title = $("#create-form").elements.title.value.trim();
    const tasks = Array.from({ length: count }, (_, i) => ({
      preset: currentPreset.id,
      title:
        count > 1
          ? `${title || (typeof body?.generateParams?.prompt === "string" ? body.generateParams.prompt.slice(0, 30) : "") || currentPreset.name} #${i + 1}`
          : title,
      submitPath: $("#submit-path").value,
      statusPath: $("#status-path").value,
      callbackUrl: $("#callback-url").value.trim(),
      body,
    }));
    await api("/api/tasks", { method: "POST", body: { tasks } });
    $("#create-dialog").close();
    $("#aspect").value = "auto";
    syncSimpleBody();
    toast(`${count} 个任务已加入队列`);
    offset = 0;
    scheduleRefresh();
  } catch (error) {
    formError("#create-error", error);
  } finally {
    button.disabled = false;
  }
});

async function loadPresets() {
  const [presets, catalog, defaults] = await Promise.all([
    api("/api/presets"),
    api("/api/models"),
    api("/api/generation/settings"),
  ]);
  presetData = presets;
  const models = catalog.models.filter((m) => m.provider === "openai");
  $("#openai-model").innerHTML = models
    .map(
      (m) =>
        `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`,
    )
    .join("");
  $("#openai-model").value = models.some((m) => m.id === defaults.textModel)
    ? defaults.textModel
    : "gpt-image-2.6-flare";
  const qualityOptions = () => {
    const m = models.find((m) => m.id === $("#openai-model").value);
    $("#openai-quality").innerHTML = (m?.qualities ?? ["auto"])
      .map((v) => `<option>${escapeHtml(v)}</option>`)
      .join("");
    if (m?.qualities?.includes(defaults.openaiQuality))
      $("#openai-quality").value = defaults.openaiQuality;
  };
  $("#openai-model").onchange = qualityOptions;
  qualityOptions();
  $("#preset").innerHTML = presetData.presets
    .map(
      (p) =>
        `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`,
    )
    .join("");
  $("#submit-path").innerHTML = presetData.submitPaths
    .map((path) => `<option>${escapeHtml(path)}</option>`)
    .join("");
  $("#status-path").innerHTML = presetData.statusPaths
    .map((path) => `<option>${escapeHtml(path)}</option>`)
    .join("");
  $("#preset").value = "star3";
  selectPreset();
}
await refresh();
if (pageParams.has("settings")) openSettings();
const events = new EventSource("/api/events");
events.addEventListener("change", scheduleRefresh);
events.onerror = () => {
  $("#connection").textContent = "正在重连";
};
setInterval(() => {
  if (!document.hidden) refresh();
}, 4000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});
