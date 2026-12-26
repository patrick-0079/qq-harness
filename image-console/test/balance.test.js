import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BalanceService } from "../src/balance.js";
import { createApplication } from "../src/server.js";
import { defaults } from "../src/config.js";

function fixture(fetchImpl) {
  let now = 100000;
  const settings = { ...defaults, accessKey: "test-ak", secretKey: "test-sk", openaiApiKey: "test-openai-key", liblibProxy: "http://127.0.0.1:19000" };
  const fingerprint = createHash("sha256").update(settings.accessKey).digest("hex").slice(0, 16);
  const tasks = [{ id: "local-task", createdAt: 1000, finishedAt: 2000, remoteId: "remote-task", credentialFingerprint: fingerprint,
    input: { statusPath: "/api/generate/webui/status" }, output: { accountBalance: 25 }, status: "succeeded", archived: true }];
  const manager = { settings: () => ({ ...settings }), store: { queries: { billing: () => structuredClone(tasks) } } };
  const service = new BalanceService(manager, { fetchImpl, clock: () => now });
  return { service, tasks, settings, advance: () => { now += 11000; } };
}
test("balance reads signed existing-task status, deduplicates queries and never changes task data", async () => {
  const calls = [];
  const f = fixture(async (url, options) => {
    calls.push({ url, options });
    return Response.json({ code: 0, data: { generateStatus: 5, accountBalance: 0 } });
  });
  const before = JSON.stringify(f.tasks);
  const [one, two] = await Promise.all([f.service.snapshot(), f.service.snapshot()]);
  assert.equal(calls.length, 1);
  assert.equal(one, two);
  assert.equal(one.providers[0].balance, 0);
  assert.equal(one.providers[0].status, "available");
  assert.equal(one.providers[1].balance, null);
  assert.equal(one.providers[1].status, "unsupported");
  assert.match(one.providers[0].note, /可能为任务结算时余额/);
  assert.equal(calls[0].url.origin, "https://openapi.liblibai.cloud");
  assert.equal(calls[0].url.pathname, "/api/generate/webui/status");
  assert.ok(calls[0].url.searchParams.get("Signature"));
  assert.equal(calls[0].options.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].options.body), { generateUuid: "remote-task" });
  await f.service.snapshot(); assert.equal(calls.length, 1);
  f.advance(); await f.service.snapshot(); assert.equal(calls.length, 2);
  assert.equal(JSON.stringify(f.tasks), before);
  assert.ok(!JSON.stringify(one).includes("test-ak"));
  assert.ok(!JSON.stringify(one).includes("test-openai-key"));
  await f.service.close();
});
test("unconfigured and new accounts do not query or borrow another account's balance", async () => {
  let calls = 0;
  const f = fixture(async () => { calls++; throw Error(); });
  f.settings.accessKey = "different-account";
  const fresh = await f.service.snapshot();
  assert.equal(fresh.providers[0].status, "no_task");
  assert.equal(fresh.providers[0].balance, null);
  f.settings.secretKey = ""; f.settings.openaiApiKey = "";
  const unconfigured = await f.service.snapshot();
  assert.equal(unconfigured.providers[0].status, "unconfigured");
  assert.equal(unconfigured.providers[1].status, "unconfigured");
  assert.equal(calls, 0);
  await f.service.close();
});
test("missing balances show current-account recorded consumption, including archived tasks and unconfirmed costs", async () => {
  const f = fixture(async () => Response.json({ code: 0, data: { generateStatus: 5, accountBalance: 10 } }));
  const key = createHash("sha256").update(f.settings.openaiApiKey).digest("hex").slice(0, 16);
  f.tasks.push(
    { input: { provider: "openai" }, credentialFingerprint: key, output: { costUSD: 0.006115 }, archived: true },
    { input: { provider: "openai" }, credentialFingerprint: key, output: { costUSD: 0.014377 } },
    { input: { provider: "openai" }, credentialFingerprint: key, startedAt: 100, output: {} },
    { input: { provider: "openai" }, credentialFingerprint: key, output: {}, startedAt: null },
    { input: { provider: "openai" }, credentialFingerprint: "another-account", output: { costUSD: 100 } },
  );
  const result = (await f.service.snapshot()).providers[1];
  assert.equal(result.balance, null);
  assert.equal(result.spent, 0.020492);
  assert.equal(result.spentEstimated, true);
  assert.equal(result.spentTaskCount, 2);
  assert.equal(result.unsettledTaskCount, 1);
  assert.match(result.spendScope, /不包含其他应用/);
  await f.service.close();
});
test("network and malformed balance results keep explicitly dated historical observations without credential leaks", async () => {
  let invalid = false;
  const f = fixture(async () => {
    if (invalid) return Response.json({ code: 0, data: { generateStatus: 5, accountBalance: "123" } });
    throw Error("signed-url-with-test-sk");
  });
  for (const mode of [false, true]) {
    invalid = mode; f.advance();
    const result = await f.service.snapshot();
    assert.equal(result.providers[0].status, "stale");
    assert.equal(result.providers[0].balance, 25);
    assert.equal(result.providers[0].recordedAt, 2000);
    assert.equal(result.providers[0].observedAt, undefined);
    assert.ok(!JSON.stringify(result).includes("test-sk"));
  }
  await f.service.close();
});
test("balance queries use the Liblib transport and its proxy; shutdown aborts a pending request", async () => {
  const f = fixture(); let seen;
  f.service.manager.transport = { fetch: (provider, url, options, settings) => {
    seen = { provider, proxy: settings.liblibProxy };
    return new Promise((resolve, reject) => options.signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }));
  } };
  const pending = f.service.snapshot();
  assert.deepEqual(seen, { provider: "liblib", proxy: "http://127.0.0.1:19000" });
  await f.service.close();
  assert.equal((await pending).providers[0].status, "stale");
});
test("balance page and read-only API retain local-only HTTP boundary and do not require generation credentials", async t => {
  const directory = mkdtempSync(join(tmpdir(), "image-balance-"));
  const app = createApplication({ directory, initialSettings: { ...defaults, paused: true }, managerOptions: { env: {} } });
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const url = await app.listen(0);
  for (const path of ["/balance", "/balance.js", "/balance.css", "/navigation.js"]) assert.equal((await fetch(url + path)).status, 200);
  const result = await (await fetch(url + "/api/balance")).json();
  assert.equal(result.refreshIntervalMs, 60000);
  assert.equal(result.providers.length, 2);
  assert.ok(result.providers.every(p => p.status === "unconfigured" && p.balance === null));
  assert.equal((await fetch(url + "/api/balance", { headers: { Origin: "https://attacker.invalid" } })).status, 403);
  assert.equal((await fetch(url + "/api/balance", { method: "POST" })).status, 404);
  assert.equal(app.store.tasks().length, 0);
});
