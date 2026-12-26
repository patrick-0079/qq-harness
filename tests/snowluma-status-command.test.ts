import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, expect, test, vi } from 'vitest';
import { createApplication } from '../apps/server/src/app.js';
import {
  adapterService,
  configService,
  conversationService,
  modelService,
  storageService,
  outboundService,
} from '@qq-harness/domain';
import { snowlumaService } from '@qq-harness/snowluma-runtime';
import { incomingSchema, snowlumaSettingsSchema } from '@qq-harness/contracts';
import { matchesStatusCommand } from '../plugins/snowluma-status-command/src/index.js';
import {
  installStatusCommandPatch,
  statusCommandPatched,
} from '../plugins/snowluma-runtime/src/status-command-patch.js';
import { normalizeOneBot } from '../plugins/adapter-onebot/src/normalize.js';
import { mockSnowluma } from './fixtures/snowluma.js';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function temporary() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-sl-command-'));
  cleanups.push(() => {
    const resolved = fs.realpathSync(directory);
    if (
      path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(resolved).startsWith('harness-sl-command-')
    )
      throw new Error('清理目录越界');
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return directory;
}
async function boot(options: Partial<Parameters<typeof createApplication>[0]> = {}) {
  const app = await createApplication({
    dataDir: temporary(),
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: { acceptAllSessions: true, send: { minIntervalMs: 0, dedupeMs: 0 } },
    ...options,
  });
  cleanups.push(app.stop);
  return app;
}
function message(text = '#sl', chatKey = 'group:1', metadata: Record<string, unknown> = {}) {
  return incomingSchema.parse({
    id: crypto.randomUUID(),
    chatKey,
    text,
    senderId: '22',
    timestamp: Date.now(),
    metadata,
  });
}

test('#sl 只匹配纯文本指令，不匹配混合段或带参数的普通消息', () => {
  expect(matchesStatusCommand(message('  #SL \n'))).toBe(true);
  expect(
    matchesStatusCommand(message('#sl', 'group:1', { segments: [{ type: 'text', data: { text: '#sl' } }] })),
  ).toBe(true);
  for (const segments of [
    [],
    [{ type: 'image', data: {} }],
    [
      { type: 'text', data: { text: '#sl' } },
      { type: 'image', data: {} },
    ],
  ])
    expect(matchesStatusCommand(message('#sl', 'group:1', { segments }))).toBe(false);
  for (const text of ['#sl 参数', 'hello #sl', '#slx'])
    expect(matchesStatusCommand(message(text))).toBe(false);
});

test('全局开关控制群聊和私聊，关闭时不发送也不唤醒模型，文案热更新并保留每会话冷却', async () => {
  const app = await boot(),
    snow = app.runtime.use(snowlumaService);
  const conversation = app.runtime.use(conversationService),
    adapter = app.runtime.use(adapterService);
  const model = vi.spyOn(app.runtime.use(modelService), 'complete');
  snow.configure({ statusCommand: { text: '自定义 $& <状态>\n时长：{uptime} / {uptime}' } });
  await conversation.ingest(message(' #SL ', 'group:1', { snowlumaUptimeMs: 62000 }));
  await conversation.ingest(message('#sl', 'group:1'));
  await conversation.ingest(message('#sl', 'private:22', { snowlumaUptimeMs: 3600000 }));
  expect(adapter.sent).toEqual([
    { chatKey: 'group:1', text: '自定义 $& <状态>\n时长：1分钟 2秒 / 1分钟 2秒' },
    { chatKey: 'private:22', text: '自定义 $& <状态>\n时长：1小时 0分钟 / 1小时 0分钟' },
  ]);
  snow.configure({ statusCommand: { enabled: false } });
  expect(snow.getSettings().statusCommand.text).toContain('自定义');
  await conversation.ingest(message('#sl', 'group:2'));
  await conversation.ingest(message('#sl', 'private:33'));
  expect(adapter.sent).toHaveLength(2);
  expect(model).not.toHaveBeenCalled();
  expect(app.runtime.use(storageService).unread('group:2')).toHaveLength(0);
  snow.configure({ statusCommand: { enabled: true, text: '新文案' } });
  await conversation.ingest(message('#sl', 'group:2'));
  expect(adapter.sent?.at(-1)).toEqual({ chatKey: 'group:2', text: '新文案' });
  app.runtime.use(configService).patch({ acceptAllSessions: false, admissions: ['group:1'] });
  await conversation.ingest(message('#sl', 'group:3'));
  expect(adapter.sent).toHaveLength(3);
  expect(model).not.toHaveBeenCalled();
});

test('旧配置补全默认值，API 校验空白和过长文案，运行时配置持久化', async () => {
  expect(snowlumaSettingsSchema.parse({}).statusCommand.enabled).toBe(true);
  const app = await boot(),
    snow = app.runtime.use(snowlumaService);
  const patch = (statusCommand: unknown) =>
    app.app.request('/api/snowluma/settings', {
      method: 'PATCH',
      body: JSON.stringify({ statusCommand }),
    });
  for (const input of [
    { text: ' \n' },
    { text: 'x'.repeat(8001) },
    { enabled: 'false' },
    { extra: true },
    null,
  ])
    expect((await patch(input)).status).toBe(400);
  expect((await patch({ enabled: false, text: '持久化\n{uptime}' })).status).toBe(200);
  await app.runtime.setEnabled('snowluma-runtime', false);
  await app.runtime.setEnabled('snowluma-runtime', true);
  expect(app.runtime.use(snowlumaService).getSettings().statusCommand).toEqual({
    enabled: false,
    text: '持久化\n{uptime}',
  });
  expect(snow.getSettings().directory).toBe('');
});

test('关闭的 #sl 不进入限流积压，系统暂停与会话下线时不发送', async () => {
  const app = await boot(),
    snow = app.runtime.use(snowlumaService);
  const config = app.runtime.use(configService),
    storage = app.runtime.use(storageService);
  const conversation = app.runtime.use(conversationService),
    sent = app.runtime.use(adapterService).sent;
  config.patch({
    defaults: { behavior: { rateLimit: { enabled: true, windowMinutes: 1, maxMessages: 1 } } },
  });
  storage.setState('outbound-chat-rate-limit', 'group:1', [{ id: 'occupied', at: Date.now() }]);
  expect(app.runtime.use(outboundService).rateLimitStatus?.('group:1').limited).toBe(true);
  snow.configure({ statusCommand: { enabled: false } });
  await conversation.ingest(message('#sl'));
  expect(storage.unread('group:1')).toHaveLength(0);
  expect(storage.state('conversation-rate-limit', 'group:1')).not.toBe(true);
  snow.configure({ statusCommand: { enabled: true } });
  config.patch({ paused: true });
  await conversation.ingest(message('#sl', 'private:22'));
  config.patch({ paused: false });
  config.saveProfile('group:2', { online: false });
  await conversation.ingest(message('#sl', 'group:2'));
  expect(sent).toHaveLength(0);
});

test('兼容补丁备份原文件且重复安装不叠加，只把 #sl 交给 Harness，未知版本不修改', () => {
  const directory = temporary(),
    entry = path.join(directory, 'index.mjs');
  const original = `#!/usr/bin/env node
function matchesStatusCommand(message, trigger) { return message.trim().toLowerCase() === trigger; }
class Fake {
  startedAt = Date.now() - 62000;
  ctx = { config: { statusCommand: { enabled: true } } };
  handleStatusCommand(event) {
    const cfg = this.ctx.config.statusCommand;
    return cfg.enabled;
  }
}
globalThis.runtime = new Fake();`;
  fs.writeFileSync(entry, original);
  expect(statusCommandPatched(directory)).toBe(false);
  installStatusCommandPatch(directory);
  expect(statusCommandPatched(directory)).toBe(true);
  const patched = fs.readFileSync(entry, 'utf8');
  expect(patched.startsWith('#!/usr/bin/env node\n')).toBe(true);
  const backup = fs.readdirSync(directory).find((name) => name.endsWith('.bak'))!;
  expect(fs.readFileSync(path.join(directory, backup), 'utf8')).toBe(original);
  const sandbox: { runtime?: { handleStatusCommand(event: Record<string, unknown>): boolean } } = {};
  vm.runInNewContext(patched, sandbox);
  const event = { message: ' #SL ', harness_snowluma_uptime_ms: 0 };
  expect(sandbox.runtime!.handleStatusCommand(event)).toBe(false);
  expect(event.harness_snowluma_uptime_ms).toBeGreaterThanOrEqual(62000);
  expect(sandbox.runtime!.handleStatusCommand({ message: 'other' })).toBe(true);
  installStatusCommandPatch(directory);
  expect(fs.readFileSync(entry, 'utf8')).toBe(patched);
  fs.writeFileSync(entry, 'console.log("unknown version");');
  expect(() => installStatusCommandPatch(directory)).toThrow('不支持');
  expect(fs.readFileSync(entry, 'utf8')).toBe('console.log("unknown version");');
});

test('OneBot HTTP/WS 集成：原生运行时长传入响应，关闭后多个会话均不产生出站调用', async () => {
  const mock = await mockSnowluma();
  cleanups.push(mock.close);
  const app = await boot({
    demo: false,
    snowluma: { allowLaunch: false },
    initialConfig: {
      onebot: mock.config,
      imageGeneration: {
        console: {
          port: Number(new URL(mock.config.httpUrl).port),
          autoStart: false,
          dataDirectory: path.join(os.tmpdir(), 'harness-sl-disabled-image-console'),
        },
      },
      acceptAllSessions: true,
      send: { minIntervalMs: 0, dedupeMs: 0 },
    },
  });
  const snow = app.runtime.use(snowlumaService);
  snow.configure({ statusCommand: { text: 'WS 状态\n{uptime}' } });
  await vi.waitFor(() => expect(app.runtime.use(adapterService).connected()).toBe(true));
  const event = {
    post_type: 'message',
    message_type: 'group',
    group_id: 123,
    user_id: 456,
    self_id: 888,
    message_id: 1,
    time: Date.now() / 1000,
    message: [{ type: 'text', data: { text: '#sl' } }],
    harness_snowluma_uptime_ms: 62000,
  };
  // 未重启、仍由原生回复的连接不能再由 Harness 发送一份。
  mock.push({ ...event, message_id: 10, group_id: 125, harness_snowluma_uptime_ms: undefined });
  await vi.waitFor(() => expect(app.runtime.use(storageService).messages('group:125')).toHaveLength(1));
  expect(mock.calls.filter((call) => call.action.startsWith('send_'))).toHaveLength(0);
  mock.push(event);
  await vi.waitFor(() =>
    expect(mock.calls.filter((call) => call.action === 'send_group_msg')).toHaveLength(1),
  );
  expect(JSON.stringify(mock.calls.find((call) => call.action === 'send_group_msg')?.args)).toContain(
    '1分钟 2秒',
  );
  snow.configure({ statusCommand: { enabled: false } });
  mock.push({ ...event, message_id: 2, group_id: 124 });
  mock.push({ ...event, message_id: 3, message_type: 'private' });
  await vi.waitFor(() => expect(app.runtime.use(storageService).messages('private:456')).toHaveLength(1));
  expect(mock.calls.filter((call) => call.action.startsWith('send_'))).toHaveLength(1);
  expect(
    normalizeOneBot({ ...event, harness_snowluma_uptime_ms: -1 })?.metadata?.snowlumaUptimeMs,
  ).toBeUndefined();
});
