import { Agent, ProxyAgent, fetch as fetchHTTP, request } from "undici";
import { Readable } from "node:stream";

export function normalizeProxy(value = "") {
  if (typeof value !== "string" || value.length > 2048)
    throw Error("代理地址无效");
  if (!value.trim()) return "";
  let url;
  try {
    url = new URL(
      value.includes("://") ? value.trim() : "http://" + value.trim(),
    );
  } catch {
    throw Error("代理地址无效");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !url.hostname
  )
    throw Error(
      "代理请使用无账号信息的 HTTP(S) 地址，例如 http://127.0.0.1:7897",
    );
  return url.origin;
}
/** Per-service, per-provider dispatchers. Never change the process global proxy. */
export class ProviderTransport {
  constructor() {
    this.agents = new Map();
  }
  agent(proxy = "", servername = "") {
    proxy = normalizeProxy(proxy);
    const key = proxy + "|" + servername;
    if (!this.agents.has(key)) {
      this.agents.set(
        key,
        proxy
          ? new ProxyAgent({
              uri: proxy,
              proxyTunnel: false,
              headersTimeout: 0,
              bodyTimeout: 0,
              ...(servername ? { requestTls: { servername } } : {}),
            })
          : new Agent({ headersTimeout: 0, bodyTimeout: 0 }),
      );
      if (this.agents.size > 32) {
        const first = this.agents.keys().next().value;
        const old = this.agents.get(first);
        this.agents.delete(first);
        void old.close().catch(() => {});
      }
    }
    return this.agents.get(key);
  }
  fetch(provider, url, options, settings) {
    return fetchHTTP(url, {
      ...options,
      dispatcher: this.agent(settings[provider + "Proxy"] ?? ""),
    });
  }
  async pinnedMedia(url, address, { signal, proxyUrl }) {
    const target = new URL(url);
    target.hostname = address.includes(":") ? "[" + address + "]" : address;
    const r = await request(target, {
      method: "GET",
      headers: { host: url.host, "user-agent": "ImageConsole/1.1" },
      signal,
      dispatcher: this.agent(proxyUrl, url.hostname.replace(/^\[|\]$/g, "")),
      maxRedirections: 0,
    });
    return new Response(Readable.toWeb(r.body), {
      status: r.statusCode,
      headers: r.headers,
    });
  }
  async close() {
    await Promise.all(
      [...this.agents.values()].map((a) => a.destroy().catch(() => {})),
    );
    this.agents.clear();
  }
}
