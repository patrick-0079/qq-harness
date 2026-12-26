const unfinished = ["queued", "preparing", "submitting", "running", "attention", "unknown"];
export function updateTaskBadge(stats) {
  const badge = document.querySelector("#nav-total");
  if (badge) {
    const count = unfinished.reduce((sum, status) => sum + (stats?.counts?.[status] ?? 0), 0);
    badge.textContent = String(count);
    badge.title = "未完成的生成任务";
    badge.setAttribute("aria-label", `${count} 个未完成的生成任务`);
  }
}
// Settings must refresh the badge without replacing an unsaved settings form.
export function watchTaskBadge() {
  let busy = false;
  async function refresh() {
    if (document.hidden || busy) return;
    busy = true;
    try {
      const response = await fetch("/api/unfinished", { signal: AbortSignal.timeout(5000) });
      if (response.ok) updateTaskBadge(await response.json());
    } catch {} finally { busy = false; }
  }
  void refresh();
  const timer = setInterval(refresh, 3000);
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("pagehide", () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", refresh);
  }, { once: true });
}
