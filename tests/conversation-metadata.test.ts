import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createApplication } from '../apps/server/src/app.js';
import {
  configService,
  storageService,
  conversationService,
  modelService,
  accessService,
} from '@qq-harness/domain';
import { conversationContext } from '../plugins/agent-basic/src/context.js';

const apps: Awaited<ReturnType<typeof createApplication>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});
const message = (id: string, chatKey = 'group:1') => ({
  id,
  chatKey,
  senderId: '2',
  senderName: 'fixture',
  text: 'test',
  atMe: false,
  timestamp: Date.now(),
});
async function boot(storage: 'sqlite' | 'files' = 'sqlite') {
  const app = await createApplication({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-meta-')),
    storage,
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: {
      acceptAllSessions: true,
      paused: true,
      defaults: { wakeDelayMs: 0, memory: { enabled: false } },
    },
  });
  apps.push(app);
  return app;
}
test.each(['sqlite', 'files'] as const)(
  '%s metadata lookups distinguish incoming/outgoing IDs without cloning image history',
  async (kind) => {
    const app = await boot(kind),
      store = app.runtime.use(storageService),
      conversation = app.runtime.use(conversationService);
    const original = store.append(
      { ...message('old'), metadata: { image: 'data:image/png;base64,' + 'A'.repeat(1024 * 1024) } },
      true,
    );
    const received = store.append(message('existing'));
    store.markRead('group:1', [received.localId]);
    expect(store.messageExists!('group:1', 'old')).toBe(false);
    expect(store.messageExists!('group:1', 'old', true)).toBe(true);
    expect(store.messageExists!('group:1', 'existing')).toBe(true);
    expect(store.lastMessageMeta!('group:1')).toEqual({
      localId: received.localId,
      timestamp: received.timestamp,
    });
    expect(store.chatKeys!()).toEqual(['group:1']);
    let firstHistoryRead: string | undefined;
    vi.spyOn(store, 'messages').mockImplementation(() => {
      const error = Error('Full history must not be read');
      firstHistoryRead ??= error.stack;
      throw error;
    });
    await conversation.ingest(message('existing'));
    expect(store.lastMessageId!('group:1')).toBe(received.localId);
    await conversation.ingest(message('new'));
    expect(store.messageExists!('group:1', 'new')).toBe(true);
    expect(store.lastMessageMeta!('group:1')?.localId).toBeGreaterThan(original.localId);
    vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue({
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'finish',
            type: 'function',
            function: {
              name: 'finish',
              arguments: JSON.stringify({ mode: 'silent', silentReason: 'metadata fixture' }),
            },
          },
        ],
      },
      usage: { input: 1, output: 1 },
    });
    app.runtime.use(configService).patch({ paused: false });
    const run = conversation.wake('group:1', {
      signal: new AbortController().signal,
      reason: 'manual',
      text: 'fixture',
    });
    const result = await app.runtime.wait(run);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('completed');
    expect(firstHistoryRead).toBeUndefined();
  },
);

test('主动话题只在消息变化时读取末条元数据，空闲轮询不查询正文、总数或会话聚合', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    cfg = app.runtime.use(configService);
  store.append(message('start'));
  const meta = vi.spyOn(store, 'lastMessageMeta');
  let firstHistoryRead: string | undefined;
  vi.spyOn(store, 'messages').mockImplementation(() => {
    const error = Error('Unexpected history read');
    firstHistoryRead ??= error.stack;
    throw error;
  });
  vi.spyOn(store, 'queryMessages').mockImplementation(() => {
    throw Error('Unexpected paginated count');
  });
  const aggregates = vi.spyOn(store, 'chats');
  cfg.patch({
    paused: false,
    defaults: {
      behavior: { proactive: { enabled: true, idleSeconds: 3600, checkEverySeconds: 60, probability: 0 } },
    },
  });
  await vi.waitFor(() => expect(meta).toHaveBeenCalledTimes(1), { timeout: 2000 });
  aggregates.mockClear();
  await new Promise((resolve) => setTimeout(resolve, 1100));
  expect(meta).toHaveBeenCalledTimes(1);
  store.append(message('next'));
  await vi.waitFor(() => expect(meta).toHaveBeenCalledTimes(2), { timeout: 2000 });
  store.append(message('new-chat', 'group:3'));
  await vi.waitFor(() => expect(meta.mock.calls.some(([key]) => key === 'group:3')).toBe(true), {
    timeout: 2000,
  });
  expect(firstHistoryRead).toBeUndefined();
  expect(store.queryMessages).not.toHaveBeenCalled();
  expect(store.chats).not.toHaveBeenCalled();
});

test('分页文本上下文保留权限过滤、锚点扩展与重建，并只保留一次触发消息', async () => {
  const app = await boot(),
    store = app.runtime.use(storageService),
    cfg = app.runtime.use(configService);
  cfg.patch({
    deniedUsers: ['9'],
    defaults: { behavior: { historyCount: 2, promptAnchor: { enabled: true, maxExtraRead: 2 } } },
  });
  const append = (id: string, senderId = '2') => {
    const row = store.append({
      ...message(id),
      senderId,
      text: id,
      metadata: { image: 'A'.repeat(1024 * 1024) },
    });
    store.markRead('group:1', [row.localId]);
    return row;
  };
  append('one');
  append('two');
  append('hidden', '9');
  const full = vi.spyOn(store, 'messages').mockImplementation(() => {
    throw Error('Unexpected full history');
  });
  const render = (triggers: any[] = []) =>
    conversationContext(
      store,
      app.runtime.use(accessService),
      'group:1',
      triggers,
      cfg.effective('group:1'),
      ['9'],
    );
  expect(render()).toContain('one');
  expect(render()).not.toContain('hidden');
  append('three');
  expect(render()).toContain('one');
  append('four');
  expect(render()).toContain('one');
  append('five');
  const reset = render();
  expect(reset).not.toContain('one');
  expect(reset).not.toContain('three');
  expect(reset).toContain('four');
  expect(reset).toContain('five');
  const trigger = append('focus');
  expect((render([trigger]).match(/#focus \[/g) ?? []).length).toBe(1);
  expect(full).not.toHaveBeenCalled();
  expect(
    store.historyTextMessages!('group:1', { limit: 2, includeUnread: true }).every(
      (m) => Object.keys(m.metadata ?? {}).length === 0,
    ),
  ).toBe(true);
});
