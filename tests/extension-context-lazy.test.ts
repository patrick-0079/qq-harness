import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createApplication } from '../apps/server/src/app.js';
import { ExtensionHost, extensionService } from '@qq-harness/extension-compat';
import { configService, storageService, toolService } from '@qq-harness/domain';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function boot() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-lazy-context-'));
  const root = path.join(dataDir, 'extensions');
  const toolRoot = path.join(root, 'tools', 'many');
  fs.mkdirSync(toolRoot, { recursive: true });
  fs.writeFileSync(
    path.join(toolRoot, 'tool.json'),
    JSON.stringify({ id: 'many', type: 'tool', name: 'fixture' }),
  );
  fs.writeFileSync(
    path.join(toolRoot, 'index.js'),
    `export function setup(api) { for (let i=0;i<20;i++) api.registerTool({id:'tool'+i,name:'fixture',description:'fixture',parameters:{type:'object',properties:{}},execute:async()=>({ok:true})}); }`,
  );
  cleanups.push(async () => {
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const app = await createApplication({
    dataDir,
    v2ExtensionDir: root,
    extensionHotReload: false,
    initialConfig: { paused: true, acceptAllSessions: true },
  });
  cleanups.push(app.stop);
  await app.runtime.use(extensionService).configure('many', { enabled: true });
  return {
    ...app,
    host: app.runtime.use(extensionService) as ExtensionHost,
    storage: app.runtime.use(storageService),
    config: app.runtime.use(configService),
  };
}
function append(
  app: Awaited<ReturnType<typeof boot>>,
  id: string,
  senderId = '2',
  self = false,
  chatKey = 'group:1',
) {
  return app.storage.append(
    { id, chatKey, senderId, senderName: 'fixture', text: id, atMe: false, timestamp: Date.now() },
    self,
  );
}
test('多工具availability直接传递惰性上下文，不读取聊天历史', async () => {
  const app = await boot();
  append(app, 'history');
  const history = vi.spyOn(app.storage, 'messages');
  const list = app.runtime.use(toolService).list('group:1');
  expect(list.filter((tool) => tool.function.name.startsWith('many__'))).toHaveLength(20);
  expect(history).not.toHaveBeenCalled();
  const context = app.host.context('group:1');
  expect(typeof Object.getOwnPropertyDescriptor(context, 'triggerEntries')?.get).toBe('function');
  const raw = app.host.raw();
  for (let i = 0; i < 20; i++) {
    expect(
      raw.tools.getToolAvailability('many__tool' + i, {
        toolsCfg: {},
        runtimeContext: context,
        skills: raw.skillManager,
      }).enabled,
    ).toBe(true);
  }
  expect(history).not.toHaveBeenCalled();
});
test('真实读取按准入过滤最后30条，同上下文复用可变数组和显式赋值', async () => {
  const app = await boot();
  app.config.patch({ deniedUsers: ['9'], defaults: { behavior: { blockedUsers: ['8'] } } });
  for (let i = 1; i <= 40; i++) {
    append(app, 'allowed-' + i);
    append(app, 'denied-' + i, '9');
    append(app, 'blocked-' + i, '8');
    append(app, 'self-' + i, '1', true);
  }
  append(app, 'other-chat', '2', false, 'group:2');
  const history = vi.spyOn(app.storage, 'messages');
  const context = app.host.context('group:1');
  expect(history).not.toHaveBeenCalled();
  const entries = context.triggerEntries;
  expect(history).not.toHaveBeenCalled();
  expect(entries.map((entry: { mid: string }) => entry.mid)).toEqual(
    Array.from({ length: 30 }, (_, i) => 'allowed-' + (i + 11)),
  );
  entries[0].text = 'changed by extension hook';
  entries.push({ mid: 'hook-added', text: 'fixture' });
  expect(context.triggerEntries).toBe(entries);
  expect(context.triggerEntries[0].text).toBe('changed by extension hook');
  expect(history).not.toHaveBeenCalled();
  const replacement = [{ mid: 'replacement' }];
  context.triggerEntries = replacement;
  expect(context.triggerEntries).toBe(replacement);
  const assignedBeforeRead = app.host.context('group:1');
  assignedBeforeRead.triggerEntries = replacement;
  expect(assignedBeforeRead.triggerEntries).toBe(replacement);
  expect(history).not.toHaveBeenCalled();
  expect(() => context.store.recent('group:2')).toThrow('当前会话');
  expect(context.store.findByMid('group:1', 'denied-40')).toBeUndefined();
  expect(
    context.store
      .recent('group:1', { limit: 30, includeSelf: false })
      .every((entry: { senderId: string }) => entry.senderId === '2'),
  ).toBe(true);
});
test('新上下文读取新消息，尚未取值的上下文使用最新准入状态', async () => {
  const app = await boot();
  append(app, 'first');
  const initial = app.host.context('group:1');
  expect(initial.triggerEntries.map((entry: { mid: string }) => entry.mid)).toEqual(['first']);
  append(app, 'second');
  const next = app.host.context('group:1');
  expect(next.triggerEntries.map((entry: { mid: string }) => entry.mid)).toEqual(['first', 'second']);
  const beforeRevocation = app.host.context('group:1');
  app.config.patch({ deniedUsers: ['2'] });
  expect(beforeRevocation.triggerEntries).toEqual([]);
  expect(app.host.context('group:1').triggerEntries).toEqual([]);
  app.config.patch({ deniedUsers: [], deniedChats: ['group:1'] });
  expect(app.host.context('group:1').triggerEntries).toEqual([]);
});

test('调用普通hook保留惰性属性，显式触发数组不会为了对象展开加载历史', async () => {
  const app = await boot();
  append(app, 'fixture');
  const history = vi.spyOn(app.storage, 'messages');
  const page = vi.spyOn(app.storage, 'recentMessagePage');
  await app.host.runHook('fixture-no-history-consumer', {}, 'group:1');
  await app.host.runHook('fixture-no-history-consumer', { triggerEntries: [] }, 'group:1');
  expect(history).not.toHaveBeenCalled();
  expect(page).not.toHaveBeenCalled();
});

test('扩展宿主卸载后旧上下文不能首次读取仍在线存储中的历史', async () => {
  const app = await boot();
  append(app, 'existing');
  const context = app.host.context('group:1');
  const history = vi.spyOn(app.storage, 'messages');
  await app.runtime.setEnabled('extension-system', false);
  expect(() => context.triggerEntries).toThrow();
  expect(() => context.store.recent('group:1')).toThrow();
  expect(() => context.store.unread('group:1')).toThrow();
  expect(() => context.store.findByMid('group:1', 'existing')).toThrow();
  expect(() => context.store.listChats()).toThrow();
  expect(history).not.toHaveBeenCalled();
  expect(app.storage.messages('group:1').map((message) => message.id)).toEqual(['existing']);
});
