import { createHash } from "node:crypto";
import { liveProvider } from "./provider.js";
import { statusPaths } from "./presets.js";

const fingerprint = (key) => createHash("sha256").update(key || "").digest("hex").slice(0, 16);
const validBalance = (value) => typeof value === "number" && Number.isFinite(value);
function consumption(provider) {
  return {
    spent: 0,
    spentEstimated: provider === "openai",
    spentTaskCount: 0,
    unsettledTaskCount: 0,
    spendScope: "本控制台中当前凭据的任务记录（含归档任务），不包含其他应用的消耗。",
  };
}

function ledger(queries, settings) {
  const keys = { liblib: fingerprint(settings.accessKey), openai: fingerprint(settings.openaiApiKey) };
  const totals = { liblib: consumption("liblib"), openai: consumption("openai") };
  let task, recorded;
  for (const item of queries.billing(keys.liblib, keys.openai)) {
    const provider = item.input?.provider ?? "liblib";
    if (provider !== "openai" && item.credentialFingerprint === keys.liblib) {
      const dated = item.finishedAt ?? item.createdAt;
      const known = validBalance(item.output?.accountBalance);
      if (known && (!recorded || dated > (recorded.finishedAt ?? recorded.createdAt))) recorded = item;
      if (item.remoteId && statusPaths.includes(item.input?.statusPath)) {
        const previous = validBalance(task?.output?.accountBalance);
        if (!task || (known && !previous) || (known === previous && item.createdAt > task.createdAt)) task = item;
      }
    }
    if (item.legacySimulation || !Object.hasOwn(keys, provider) || item.credentialFingerprint !== keys[provider]) continue;
    const total = totals[provider];
    const cost = provider === "openai" ? item.output?.costUSD : item.output?.pointsCost;
    if (Number.isFinite(cost) && cost >= 0) {
      total.spent += cost;
      total.spentTaskCount++;
    } else if (item.startedAt != null || item.remoteId) total.unsettledTaskCount++;
  }
  for (const total of Object.values(totals)) total.spent = Number(total.spent.toFixed(9));
  return { totals, task, recorded };
}

/** Read-only observations: never create tasks, charge quota, or rewrite task history. */
export class BalanceService {
  constructor(manager, { clock = Date.now, fetchImpl } = {}) {
    this.manager = manager;
    this.clock = clock;
    this.fetchImpl = fetchImpl;
    this.cache = undefined;
    this.pending = new Map();
    this.controllers = new Set();
    this.closed = false;
  }
  async snapshot() {
    const settings = this.manager.settings();
    // Include every credential and proxy so observations never cross account changes.
    const key = createHash("sha256").update(JSON.stringify([
      settings.accessKey, settings.secretKey, settings.openaiApiKey, settings.liblibProxy,
    ])).digest("hex");
    if (this.cache?.key === key && this.clock() - this.cache.time < 10000) return this.cache.value;
    if (this.pending.has(key)) return this.pending.get(key);
    const promise = this.read(settings).then(value => {
      this.cache = { key, time: this.clock(), value };
      return value;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }
  async read(settings) {
    const { totals, task, recorded } = ledger(this.manager.store.queries, settings);
    const liblib = { ...await this.liblib(settings, task, recorded), ...totals.liblib };
    return { checkedAt: this.clock(), refreshIntervalMs: 60000, providers: [liblib, {
      id: "openai", name: "OpenAI", unit: "USD", balance: null,
      ...totals.openai,
      status: settings.openaiApiKey ? "unsupported" : "unconfigured",
      message: settings.openaiApiKey
        ? "无法自动读取 OpenAI 余额，改为显示已消耗金额。金额根据返回用量与公开费率估算，实际以官方账单为准。"
        : "尚未配置 OpenAI API Key，请在运行设置中配置。",
      billingUrl: "https://platform.openai.com/settings/organization/billing/overview",
    }] };
  }
  async liblib(settings, task, recorded) {
    const base = { id: "liblib", name: "LiblibAI", unit: "points", balance: null,
      billingUrl: "https://www.liblib.art/apis" };
    if (!settings.accessKey || !settings.secretKey) return { ...base, status: "unconfigured", message: "尚未完整配置 LiblibAI AK/SK，请在运行设置中配置。" };
    const fallback = recorded ? { balance: recorded.output.accountBalance, recordedAt: recorded.finishedAt ?? recorded.createdAt } : {};
    const note = "来源：已有任务状态接口的 accountBalance，可能为任务结算时余额；实时余额以官方控制台为准。";
    if (!task) return { ...base, ...fallback, status: recorded ? "stale" : "no_task", message: "当前账号没有可查询的已有任务。余额查询不会创建生图任务。", note };
    const controller = new AbortController();
    this.controllers.add(controller);
    if (this.closed) controller.abort();
    try {
      const provider = liveProvider({ settings: () => ({ ...settings, requestTimeoutMs: Math.min(settings.requestTimeoutMs, 15000) }),
        trace: () => {}, fetchImpl: this.fetchImpl ?? ((url, options) => this.manager.transport.fetch("liblib", url, options, settings)) });
      const output = await provider.query(task, controller.signal);
      if (!validBalance(output.accountBalance)) return { ...base, ...fallback, status: recorded ? "stale" : "unavailable", message: "供应商本次响应未包含有效余额。", note };
      return { ...base, status: "available", balance: output.accountBalance, observedAt: this.clock(), note };
    } catch {
      // Do not expose signed URLs, upstream error bodies, credentials, or task inputs.
      return { ...base, ...fallback, status: recorded ? "stale" : "unavailable", message: "余额查询失败，请检查供应商凭据、网络或代理；稍后会自动重试。", note };
    } finally { this.controllers.delete(controller); }
  }
  async close() {
    this.closed = true;
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled(this.pending.values());
  }
}
