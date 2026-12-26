import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { chatSettingsSchema, type MemoryRecord, type StoredMessage } from '@qq-harness/contracts';
import {
  configService,
  memoryService,
  modelService,
  storageService,
  type AccessService,
  type MemoryService,
  type StorageService,
} from '@qq-harness/domain';
import { mentionTrigger } from '../plugins/agent-basic/src/mention.js';
import { mentionMemory, mentionMemoryHeader } from '../plugins/agent-memory/src/mention.js';
import { createApplication } from '../apps/server/src/app.js';
import { memoryToolView } from '../plugins/agent-memory/src/tool-view.js';

const source = (patch: Partial<StoredMessage> = {}): StoredMessage => ({
  id: 'message',
  chatKey: 'group:1',
  senderId: '42',
  senderName: 'fixture',
  timestamp: Date.now(),
  localId: 1,
  self: false,
  read: false,
  atMe: true,
  text: '编程偏好',
  metadata: {
    selfId: '99',
    segments: [
      { type: 'at', data: { qq: '99' } },
      { type: 'text', data: { text: '编程偏好' } },
    ],
  },
  ...patch,
});
const record = (patch: Partial<MemoryRecord> = {}): MemoryRecord => ({
  id: randomUUID(),
  scope: 'chat_person',
  tier: 'long',
  chatKey: 'group:1',
  personId: '42',
  key: 'preference',
  text: '喜欢使用 TypeScript 编程',
  visibility: 'chat_only',
  sensitive: false,
  confidence: 0.9,
  importance: 0.8,
  pinned: false,
  sources: [{ chatKey: 'group:1', senderId: '42', localId: 1 }],
  origin: 'agent',
  status: 'active',
  revision: 1,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  lastConfirmedAt: Date.now(),
  expiresAt: null,
  ...patch,
});
const apps: Awaited<ReturnType<typeof createApplication>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});

test('mention recall defaults off and requires the actual native @bot focus', () => {
  expect(chatSettingsSchema.parse({}).memoryMentionRecall).toBe(false);
  const input = { chatKey: 'group:1' };
  expect(mentionTrigger(source(), input)?.senderId).toBe('42');
  for (const message of [
    undefined,
    source({ atMe: false }),
    source({ self: true }),
    source({ metadata: { poke: true, selfId: '99', segments: [{ type: 'at', data: { qq: '99' } }] } }),
    source({ metadata: { selfId: '99', segments: [{ type: 'at', data: { qq: '66' } }] } }),
    source({ metadata: {} }),
    source({ chatKey: 'group:2' }),
  ]) {
    expect(mentionTrigger(message, input)).toBeUndefined();
  }
  expect(mentionTrigger(source(), { ...input, proactive: true })).toBeUndefined();
  expect(mentionTrigger(source(), { ...input, wake: { reason: 'keyword' } })).toBeUndefined();
  expect(mentionTrigger(source({ chatKey: 'private:42' }), { chatKey: 'private:42' })).toBeUndefined();
});

test('model memory views paginate long documents and sources without repeating history metadata', () => {
  const document = record({
    text: '纯文本'.repeat(10000),
    sources: Array.from({ length: 45 }, (_, i) => ({ chatKey: 'group:1', senderId: '42', localId: i + 1 })),
  });
  const found = memoryToolView(document);
  expect(found.text).toHaveLength(1200);
  expect(found.truncated).toBe(true);
  expect(found).not.toHaveProperty('sources');
  expect(found).not.toHaveProperty('derivedFrom');
  const detail = memoryToolView(document, 1200, 4000, 10);
  expect(detail.text).toHaveLength(4000);
  expect(detail.nextOffset).toBe(5200);
  if (!('sources' in detail)) throw Error('detail should include paginated sources');
  expect(detail.sources).toHaveLength(10);
  expect(detail.sources?.[0]?.localId).toBe(11);
  expect(detail).toHaveProperty('sourceCount', 45);
});

test('recall enforces person/chat/source/quality boundaries and ignores image-only evidence', async () => {
  const good = record(),
    global = record({ scope: 'person', chatKey: null, text: '偏好简洁说明', visibility: 'cross_chat' });
  const bad = [
    record({ scope: 'person', chatKey: null, visibility: 'cross_chat', sensitive: true }),
    record({ scope: 'person', chatKey: null, visibility: 'chat_only' }),
    record({
      scope: 'person',
      chatKey: null,
      visibility: 'cross_chat',
      sources: [
        { chatKey: 'private:42', senderId: '42', localId: 1 },
        { chatKey: 'group:1', senderId: '42', localId: 1 },
      ],
    }),
    record({
      scope: 'person',
      chatKey: null,
      visibility: 'cross_chat',
      sources: [
        { chatKey: 'group:9', senderId: '42', localId: 1 },
        { chatKey: 'group:1', senderId: '42', localId: 1 },
      ],
    }),
    record({
      scope: 'person',
      chatKey: null,
      visibility: 'cross_chat',
      sources: [
        { chatKey: 'group:1', senderId: '43', localId: 1 },
        { chatKey: 'group:1', senderId: '42', localId: 1 },
      ],
    }),
    record({ personId: '43' }),
    record({ chatKey: 'group:2' }),
    record({ scope: 'chat', personId: null }),
    record({ confidence: 0.3 }),
    record({ importance: 0.1 }),
    record({ status: 'deleted' }),
    record({ expiresAt: Date.now() - 1 }),
    record({ document: { role: 'persona', title: 'persona', topic: 'persona' } }),
    record({ qualityReview: { status: 'quarantined', reasons: ['unverified'], reviewedAt: Date.now() } }),
    record({ text: 'data:image/png;base64,ABC' }),
    record({ text: 'OCR: 带入图片文字' }),
    record({ sources: [{ chatKey: 'group:9', senderId: '42', localId: 1 }] }),
    record({ sources: [{ chatKey: 'group:1', senderId: '42', localId: 2 }] }),
    record({ sources: [] }),
  ];
  const memory = {
    search: vi.fn().mockResolvedValue([...bad, good, global].map((record) => ({ record, score: 1 }))),
    list: vi.fn(),
  } as unknown as MemoryService;
  const storage = {
    messageText: vi.fn((_chat: string, id: number) =>
      id === 1
        ? source()
        : source({
            text: '视觉描述应被忽略',
            metadata: { segments: [{ type: 'image', data: { file: 'base64://ABC' } }] },
          }),
    ),
    messages: vi.fn(),
  } as unknown as StorageService;
  const access = { allowed: (chat: string) => chat !== 'group:9' } as AccessService;
  const result = await mentionMemory({ memory, storage, access }, 'group:1', {
    senderId: '42',
    localId: 10,
    text: '偏好',
  });
  expect(result).toContain(good.id);
  expect(result).toContain(global.id);
  for (const row of bad) expect(result).not.toContain(row.id);
  expect(storage.messages).not.toHaveBeenCalled();
  expect(memory.list).not.toHaveBeenCalled();
});

test('recall has a bounded person-only fallback, preserves search ranking and limits prompt bytes', async () => {
  const rows = Array.from({ length: 30 }, (_, i) =>
    record({ key: String(i), text: `${i}：${'纯文本偏好'.repeat(250)}` }),
  );
  const memory = {
    search: vi.fn().mockResolvedValue(rows.map((record) => ({ record, score: 1 }))),
    list: vi.fn().mockReturnValue(rows),
  } as unknown as MemoryService;
  const deps = {
    memory,
    storage: { messageText: vi.fn(() => source()) } as unknown as StorageService,
    access: { allowed: () => true, assert() {} } as AccessService,
  };
  const result = await mentionMemory(deps, 'group:1', { senderId: '42', localId: 99, text: '偏好' });
  expect(result.indexOf(rows[0]!.id)).toBeLessThan(result.indexOf(rows[1]!.id));
  expect(result.length).toBeLessThanOrEqual(3000);
  expect(result.split('\n- ').length - 1).toBeLessThanOrEqual(6);
  await mentionMemory(deps, 'group:1', { senderId: '42', localId: 99, text: '' });
  expect(memory.list).toHaveBeenCalledWith('group:1', '42');
  expect(memory.search).toHaveBeenCalledTimes(1);
});

test('real agent uses the focus sender once, keeps configured persona and honors the switch', async () => {
  const app = await createApplication({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'harness-mention-')),
    v2Managers: false,
    extensionHotReload: false,
    initialConfig: {
      acceptAllSessions: true,
      paused: false,
      defaults: {
        memoryMentionRecall: true,
        memory: { enabled: false },
        persona: '管理员配置人设',
        silencePolicy: 'off',
      },
    },
  });
  apps.push(app);
  const storage = app.runtime.use(storageService),
    memory = app.runtime.use(memoryService),
    cfg = app.runtime.use(configService);
  const evidence = storage.append(source({ id: 'evidence', atMe: false }));
  memory.remember({
    ...record({
      sources: [{ chatKey: 'group:1', localId: evidence.localId, senderId: '42' }],
      origin: 'admin',
    }),
  });
  const spy = vi.spyOn(app.runtime.use(modelService), 'complete').mockResolvedValue({
    message: {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'finish',
          type: 'function',
          function: {
            name: 'finish',
            arguments: JSON.stringify({ mode: 'silent', silentReason: 'fixture' }),
          },
        },
      ],
    },
    usage: { input: 1, output: 1 },
  });
  const run = async (focus: StoredMessage, ids: number[]) => {
    const request = app.runtime.submit({
      mode: 'agent.basic',
      partitionKey: 'group:1',
      input: { chatKey: 'group:1', ids, triggerId: focus.localId },
    });
    expect((await app.runtime.wait(request.id)).status).toBe('completed');
    return String(spy.mock.calls.at(-1)![0][0]!.content);
  };
  const mention = storage.append(source({ id: 'mention' }));
  const first = await run(mention, [evidence.localId, mention.localId]);
  expect(first).toContain('管理员配置人设');
  expect(first.split(mentionMemoryHeader)).toHaveLength(2);
  expect(first).toContain('喜欢使用 TypeScript 编程');
  const backlog = storage.append(source({ id: 'backlog' }));
  const keyword = storage.append(
    source({
      id: 'keyword',
      senderId: '43',
      atMe: false,
      metadata: { segments: [{ type: 'text', data: { text: '关键词唤醒' } }] },
    }),
  );
  expect(await run(keyword, [backlog.localId, keyword.localId])).not.toContain(mentionMemoryHeader);
  cfg.saveProfile('group:1', { memoryMentionRecall: false });
  const disabled = storage.append(source({ id: 'disabled' }));
  expect(await run(disabled, [disabled.localId])).not.toContain(mentionMemoryHeader);
});
