import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskFailureReason, taskFailureCategory } from "../src/failure.js";
import { createApplication } from "../src/server.js";
import { defaults } from "../src/config.js";

test("failure descriptions explain region rejections, preserve other causes, and ignore nonfailed tasks", () => {
  assert.equal(taskFailureReason({ status: "failed", errorCode: "unsupported_country_region_territory", lastError: "OpenAI 403" }), "OpenAI 拒绝请求：当前访问地区不受支持");
  assert.equal(taskFailureReason({ status: "failed", lastError: "供应商审核失败" }), "供应商审核失败");
  assert.equal(taskFailureReason({ status: "failed" }), "供应商未提供具体失败原因");
  assert.equal(taskFailureReason({ status: "succeeded", lastError: "曾经查询失败" }), undefined);
});

test('coarse failure categories preserve the known cause and never infer NSFW from raw text or missing output', () => {
  const classify = data => taskFailureCategory({ status: 'failed', ...data });
  assert.equal(classify({ errorCode: 'TASK_TIMEOUT' }), 'timeout');
  assert.equal(classify({ errorCode: 'TASK_TIMEOUT', requestFailure: { reason: 'connection_error' } }), 'network');
  assert.equal(classify({ errorCode: 'TASK_TIMEOUT', requestFailure: { reason: 'dns_error' } }), 'network');
  assert.equal(classify({ errorCode: 'TASK_TIMEOUT', requestFailure: { reason: 'service_stopped' } }), 'interrupted');
  assert.equal(classify({ errorCode: 'NSFW_DETECTED' }), 'nsfw');
  assert.equal(classify({ errorCode: 'moderation_blocked' }), 'content_review');
  assert.equal(classify({ errorCode: 'AUDIT_NOT_APPROVED', output: { images: [{ auditStatus: 2 }] } }), 'content_review');
  assert.equal(classify({ errorCode: 'AUDIT_NOT_APPROVED', output: { images: [] } }), 'no_image');
  assert.equal(classify({ errorCode: 'AUDIT_NOT_APPROVED', output: { images: {} } }), 'no_image');
  assert.equal(classify({ errorCode: 'AUDIT_NOT_APPROVED', output: { images: [null] } }), 'no_image');
  assert.equal(classify({ lastError: 'NSFW prompt text https://signed.invalid/?Signature=secret' }), 'unknown');
  assert.equal(classify({ errorCode: 'insufficient_quota' }), 'quota');
  assert.equal(classify({ errorCode: 'HTTP_429' }), 'rate_limit');
  assert.equal(classify({ errorCode: 'invalid_api_key' }), 'auth');
  assert.equal(classify({ errorCode: 'unsupported_country_region_territory' }), 'region');
  assert.equal(classify({ errorCode: 'HTTP_400' }), 'invalid_request');
  assert.equal(classify({ providerStatus: 7 }), 'timeout');
  assert.equal(classify({ providerStatus: 6 }), 'provider_error');
  assert.equal(taskFailureCategory({ status: 'succeeded', errorCode: 'TASK_TIMEOUT' }), undefined);
});

test('integration DTO adds a safe category for old failures without rewriting the task', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'image-failure-category-'));
  const app = createApplication({ directory, initialSettings: { ...defaults, paused: true, accessKey: 'mock-ak', secretKey: 'mock-sk' }, managerOptions: { env: {} } });
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const task = await app.integration.create({ clientId: 'test', instanceId: 'fixture', scope: 'one', requestId: 'category', prompt: 'fixture' });
  app.manager.update(task, { status: 'failed', errorCode: 'TASK_TIMEOUT', requestFailure: { reason: 'connection_error' } });
  const before = JSON.stringify(app.store.getTask(task.id));
  assert.equal(app.integration.dto(app.manager.require(task.id)).failure.category, 'network');
  assert.equal(JSON.stringify(app.store.getTask(task.id)), before);
});
test("task list and detail derive failure cause for historical tasks without rewriting their records", async t => {
  const directory = mkdtempSync(join(tmpdir(), "image-failure-"));
  const app = createApplication({ directory, initialSettings: { ...defaults, paused: true, accessKey: "mock-ak", secretKey: "mock-sk" }, managerOptions: { env: {} } });
  t.after(async () => { await app.close(); rmSync(directory, { recursive: true, force: true }); });
  const task = app.manager.create([{ preset: "star3", title: "old failure", body: { templateUuid: "mock", generateParams: { prompt: "mock" } } }])[0];
  app.manager.update(task, { status: "failed", errorCode: "unsupported_country_region_territory", lastError: "OpenAI 请求失败（403 / unsupported_country_region_territory）" });
  const before = JSON.stringify(app.store.getTask(task.id));
  const url = await app.listen(0);
  const listed = (await (await fetch(url + "/api/state")).json()).tasks.find(t => t.id === task.id);
  assert.equal(listed.errorCode, "unsupported_country_region_territory");
  assert.equal(listed.failureReason, "OpenAI 拒绝请求：当前访问地区不受支持");
  const detail = await (await fetch(url + "/api/tasks/" + task.id)).json();
  assert.equal(detail.failureReason, listed.failureReason);
  assert.match(detail.lastError, /403/);
  assert.equal(JSON.stringify(app.store.getTask(task.id)), before);
});
