import { watchTaskBadge } from "./navigation.js";
watchTaskBadge();
const $ = (selector) => document.querySelector(selector);
const form = $("#settings-form"),
  fields = form.elements;
const escapeHtml = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
async function api(path, body) {
  const response = await fetch(path, {
    headers: { "content-type": "application/json" },
    ...(body === undefined
      ? {}
      : { method: "PATCH", body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "请求失败");
  return result;
}
let dirty = false;
form.addEventListener("input", () => {
  dirty = true;
  $("#settings-status").textContent = "";
});
window.addEventListener("beforeunload", (event) => {
  if (dirty) event.preventDefault();
});
async function load() {
  const [runtime, defaults, catalog] = await Promise.all([
    api("/api/settings"),
    api("/api/generation/settings"),
    api("/api/models"),
  ]);
  for (const key of [
    "maxConcurrency",
    "submitIntervalMs",
    "pollIntervalMs",
    "requestTimeoutMs",
    "taskTimeoutMs",
    "openaiTimeoutMs",
  ])
    fields[key].value = runtime[key];
  fields.generationTimeoutMinutes.value = (runtime.generationTimeoutMs ?? 600000) / 60000;
  for (const key of ["host", "port", "directory"])
    $("#runtime-" + key).textContent = runtime.runtime[key];
  $("#credential-status").textContent =
    runtime.hasAccessKey && runtime.hasSecretKey
      ? "API 密钥已配置；留空保留"
      : "API 密钥未完整配置";
  $("#openai-credential-status").textContent = runtime.hasOpenaiApiKey
    ? "OpenAI API Key 已配置；留空保留"
    : "OpenAI API Key 未配置";
  for (const provider of ["liblib", "openai"])
    fields[provider + "Proxy"].value = runtime[provider + "Proxy"] ?? "";
  for (const [name, mode] of [
    ["textModel", "text"],
    ["imageModel", "image"],
  ])
    fields[name].innerHTML = catalog.models
      .filter((m) => m[mode])
      .map(
        (m) =>
          '<option value="' +
          escapeHtml(m.id) +
          '">' +
          escapeHtml(m.name) +
          "</option>",
      )
      .join("");
  for (const key of [
    "textModel",
    "imageModel",
    "promptInjection",
    "openaiQuality",
  ])
    fields[key].value = defaults[key];
  $("#model-prices").innerHTML = catalog.models
    .map(
      (m) =>
        "<tr><td>" +
        escapeHtml(m.name) +
        (m.provider === "openai"
          ? " <small>OpenAI</small>"
          : " <small>LiblibAI</small>") +
        "</td><td>" +
        [m.text && "文生图", m.image && "图生图"].filter(Boolean).join(" / ") +
        "</td><td>" +
        escapeHtml(m.price) +
        (m.qualities
          ? "<br>质量：" + m.qualities.map(escapeHtml).join(" / ")
          : "") +
        (m.pricingSource
          ? ' <a href="' +
            escapeHtml(m.pricingSource) +
            '" target="_blank" rel="noopener noreferrer">官方价格</a>'
          : "") +
        "</td></tr>",
    )
    .join("");
  $("#connection").textContent = "本地服务已连接";
  $("#api-status").textContent = "LiblibAI / OpenAI";
  return runtime;
}
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = form.querySelector("[type=submit]");
  button.disabled = true;
  $("#settings-error").classList.add("hidden");
  $("#settings-status").textContent = "";
  try {
    const runtime = {
      openaiProxy: fields.openaiProxy.value.trim(),
      liblibProxy: fields.liblibProxy.value.trim(),
      accessKey: fields.accessKey.value,
      secretKey: fields.secretKey.value,
      callbackSecret: fields.callbackSecret.value,
      clearCredentials: fields.clearCredentials.checked,
      openaiApiKey: fields.openaiApiKey.value,
      clearOpenaiCredentials: fields.clearOpenaiCredentials.checked,
    };
    for (const key of [
      "maxConcurrency",
      "submitIntervalMs",
      "pollIntervalMs",
      "requestTimeoutMs",
      "taskTimeoutMs",
      "openaiTimeoutMs",
    ])
      runtime[key] = Number(fields[key].value);
    runtime.generationTimeoutMs = Math.round(Number(fields.generationTimeoutMinutes.value) * 60000);
    const defaults = Object.fromEntries(
      ["textModel", "imageModel", "promptInjection", "openaiQuality"].map(
        (key) => [key, fields[key].value],
      ),
    );
    await api("/api/generation/settings", defaults);
    await api("/api/settings", runtime);
    for (const key of [
      "accessKey",
      "secretKey",
      "callbackSecret",
      "openaiApiKey",
    ])
      fields[key].value = "";
    fields.clearCredentials.checked = false;
    fields.clearOpenaiCredentials.checked = false;
    dirty = false;
    await load();
    $("#settings-status").textContent = "设置已保存";
  } catch (error) {
    $("#settings-error").textContent = error.message;
    $("#settings-error").classList.remove("hidden");
  } finally {
    button.disabled = false;
  }
});
try {
  await load();
} catch (error) {
  $("#settings-error").textContent = error.message;
  $("#settings-error").classList.remove("hidden");
}
