import { watchTaskBadge } from "./navigation.js";
const $ = (selector) => document.querySelector(selector);
const labels = { available: "已查询", stale: "上次记录", unsupported: "已消耗金额", unconfigured: "未配置", no_task: "已记录消耗", unavailable: "已记录消耗" };
let busy = false, timer, controller;
async function refresh() {
  if (busy || document.hidden) return;
  busy = true;
  controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  $("#refresh-balance").disabled = true;
  $("#refresh-status").textContent = "正在查询…";
  try {
    const response = await fetch("/api/balance", { signal: controller.signal });
    if (!response.ok) throw Error();
    const data = await response.json();
    for (const provider of data.providers) {
      if (!["liblib", "openai"].includes(provider.id)) continue;
      const prefix = "#" + provider.id;
      $(prefix + "-status").textContent = labels[provider.status] ?? "暂不可用";
      $(prefix + "-status").dataset.status = provider.status;
      const hasBalance = typeof provider.balance === "number" && Number.isFinite(provider.balance);
      const amount = hasBalance ? provider.balance : provider.spent;
      $(prefix + "-amount").textContent = typeof amount === "number" && Number.isFinite(amount)
        ? amount.toLocaleString("zh-CN", { minimumFractionDigits: provider.unit === "USD" ? 6 : 0, maximumFractionDigits: 6 }) : "—";
      $(prefix + "-label").textContent = hasBalance ? "API 账户剩余" + (provider.unit === "USD" ? "余额" : "积分")
        : provider.unit === "USD" ? "已消耗金额（估算）" : "已消耗积分";
      $(prefix + "-message").textContent = provider.message ?? "供应商返回的余额。";
      $(prefix + "-note").textContent = [provider.note, provider.spendScope].filter(Boolean).join(" ");
      $(prefix + "-consumption").textContent = `${provider.spentTaskCount ?? 0} 个任务已记录消耗` + (provider.unsettledTaskCount ? ` · ${provider.unsettledTaskCount} 个任务费用尚未确认，未计入合计` : "");
      $(prefix + "-time").textContent = provider.observedAt
        ? "查询于 " + new Date(provider.observedAt).toLocaleString()
        : provider.recordedAt ? "上次任务记录于 " + new Date(provider.recordedAt).toLocaleString()
        : "消耗统计于 " + new Date(data.checkedAt).toLocaleString();
    }
    $("#balance-error").classList.add("hidden");
    $("#refresh-status").textContent = "最近检查：" + new Date(data.checkedAt).toLocaleTimeString();
  } catch {
    $("#balance-error").textContent = "本次刷新失败，已保留页面上的上次结果。请检查本地服务，稍后会自动重试。";
    $("#balance-error").classList.remove("hidden");
    $("#refresh-status").textContent = "刷新失败";
  } finally { clearTimeout(timeout); busy = false; $("#refresh-balance").disabled = false; }
}
function schedule() {
  clearInterval(timer);
  $("#refresh-policy").textContent = document.hidden ? "页面已隐藏，暂停刷新" : "页面可见时，每 60 秒刷新一次";
  if (!document.hidden) {
    void refresh();
    timer = setInterval(refresh, 60000);
  }
}
$("#refresh-balance").addEventListener("click", refresh);
document.addEventListener("visibilitychange", schedule);
window.addEventListener("pagehide", () => { clearInterval(timer); controller?.abort(); }, { once: true });
watchTaskBadge();
schedule();
