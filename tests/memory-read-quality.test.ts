import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { MemoryRecord } from '@qq-harness/contracts';
import { memoryEvidenceText, memoryService, storageService, configService } from '@qq-harness/domain';
import { createApplication } from '../apps/server/src/app.js';
import { openSqliteStorage } from '../plugins/storage-sqlite/src/index.js';
import { retained } from '../plugins/agent-memory/src/service.js';
import { memoryQualityReasons } from '../plugins/agent-memory/src/quality-audit.js';
import { mediaService, outboundService, accessService, memoryRepository } from '@qq-harness/domain';
import { z } from 'zod';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
const directory = () => fs.mkdtempSync(path.join(os.tmpdir(), 'memory-projection-'));
const sample = (): MemoryRecord => ({
  id: crypto.randomUUID(), scope: 'chat', tier: 'long', chatKey: 'group:1', personId: null,
  key: 'preference', text: '固定每周六讨论项目', visibility: 'chat_only', sensitive: false,
  confidence: 0.95, importance: 0.9, pinned: false, sources: [], origin: 'admin', status: 'active',
  revision: 1, createdAt: Date.now(), updatedAt: Date.now(), lastConfirmedAt: Date.now(), expiresAt: null,
});

test('原始纯文本投影剥离混合图片、OCR、机器人输出与纯媒体', () => {
  const base = { text: '图片识别：喜欢猫', self: false, metadata: {
    segments: [{ type: 'image', data: { file: 'base64://AAAA' } }, { type: 'text', data: { text: '我喜欢茶' } }],
    ocr: '我喜欢猫',
  } };
  expect(memoryEvidenceText(base)).toBe('我喜欢茶');
  expect(memoryEvidenceText({ ...base, self: true })).toBe('');
  expect(memoryEvidenceText({ ...base, metadata: { segments: [base.metadata.segments[0]] } })).toBe('');
  expect(memoryEvidenceText({ text: '[图片][引用消息 #5][CQ:image,file=abc]', self: false })).toBe('');
  expect(memoryEvidenceText({ text: '戳一戳', self: false, metadata: { poke: true } })).toBe('');
  expect(memoryEvidenceText({ text: '', self: false, metadata: {
    segments: [{ type: 'text', data: { text: '我负责[图片检索]项目' } }],
  } })).toBe('我负责[图片检索]项目');
  expect(memoryEvidenceText({ text: '[表情][音频][合并转发聊天记录]', self: false })).toBe('');
});

test('SQLite 轻投影不返回大图片，扫描仍含空文本ID，成员查询排除机器人', () => {
  const store = openSqliteStorage(path.join(directory(), 'harness.sqlite'));
  cleanup.push(() => store.close());
  const raw = { id: '1', chatKey: 'group:1', senderId: '42', senderName: '甲', text: '图片识别内容', atMe: false,
    timestamp: Date.now(), metadata: { segments: [{ type: 'image', data: { file: 'base64://' + 'A'.repeat(2_000_000) } }] } };
  const image = store.store.append(raw);
  const mixed = store.store.append({ ...raw, id: '2', metadata: { segments: [
    ...raw.metadata.segments, { type: 'text', data: { text: '我的周末是周六' } },
  ] } });
  store.store.append({ ...raw, id: '3', senderId: 'self' }, true);
  const evidence = store.store.textMessagesAfter!('group:1', 0, 100);
  expect(evidence.map(value => value.localId)).toEqual([image.localId, mixed.localId]);
  expect(evidence.map(value => value.text)).toEqual(['', '我的周末是周六']);
  expect(JSON.stringify(evidence).length).toBeLessThan(1000);
  expect(store.store.messageText!('group:1', mixed.localId)?.text).toBe('我的周末是周六');
  expect(store.store.messageText!('group:2', mixed.localId)).toBeUndefined();
  expect(store.store.recentSenders!('group:1', 100, 0)).toEqual(['42']);
  expect(store.store.lastMessageId!('group:1')).toBeGreaterThan(mixed.localId);
  expect(store.store.message!('group:2', mixed.localId)).toBeUndefined();
});

test('到期独立于是否整理，隔离记录不可召回', () => {
  const record = { ...sample(), tier: 'short' as const, expiresAt: 100 };
  expect(retained(record, 100)).toBe(false);
  expect(retained({ ...record, consolidatedAt: 50 }, 100)).toBe(false);
  expect(retained({ ...sample(), qualityReview: { status: 'quarantined', reasons: ['missing-provenance'], reviewedAt: 1 } })).toBe(false);
});

test('记忆列表使用成员投影，检索按相关性质量排序且不泄露隔离记录', async () => {
  const app = await createApplication({ dataDir: directory() });
  cleanup.push(() => app.stop());
  app.runtime.use(configService).saveMemorySchedule('group:1', { enabled: false });
  const memory = app.runtime.use(memoryService), storage = app.runtime.use(storageService);
  const strong = memory.remember({ ...sample(), key: 'strong', text: '固定每周六讨论项目' });
  const weak = memory.remember({ ...sample(), key: 'weak', text: '周六不确定', tier: 'short',
    confidence: 0.1, importance: 0.1, expiresAt: Date.now() + 60000 });
  const hidden = memory.remember({ ...sample(), key: 'hidden', qualityReview: { status: 'quarantined', reasons: ['missing-provenance'], reviewedAt: 1 } });
  const recent = vi.spyOn(storage, 'recent').mockImplementation(() => { throw Error('不得读取完整媒体消息'); });
  expect(memory.list('group:1').map(value => value.id)).toContain(strong.id);
  const matches = await memory.search('group:1', '周六');
  expect(matches[0]?.record.id).toBe(strong.id);
  expect(matches.map(value => value.record.id)).toContain(weak.id);
  expect(matches.map(value => value.record.id)).not.toContain(hidden.id);
  expect(recent).not.toHaveBeenCalled();
  recent.mockRestore();
});

test('历史质量审计只报告结构性问题，人工内容和有证据内容保留', () => {
  const record = { ...sample(), origin: 'automatic' as const };
  expect(memoryQualityReasons(record, () => undefined)).toEqual(['missing-provenance']);
  expect(memoryQualityReasons(sample(), () => undefined)).toEqual([]);
  const source = { chatKey: 'group:1', localId: 1, senderId: '42' };
  const message = { id: '1', localId: 1, chatKey: 'group:1', senderId: '42', senderName: '',
    self: false, read: false, atMe: false, timestamp: 1, text: '[图片]', metadata: { segments: [{ type: 'image', data: {} }] } };
  expect(memoryQualityReasons({ ...record, sources: [source] }, () => message)).toEqual(['no-authored-text-source']);
  expect(memoryQualityReasons({ ...record, sources: [source] }, () => ({ ...message, metadata: {}, text: '我固定周六讨论项目' }))).toEqual([]);
});

test('发送图片保存资源引用，可回放且不在消息JSON中保留base64', async () => {
  const app = await createApplication({ dataDir: directory(), v2Managers: false, extensionHotReload: false,
    initialConfig: { acceptAllSessions: true, send: { minIntervalMs: 0, maxIntervalMs: 0, byLengthMs: 0 } } });
  cleanup.push(() => app.stop());
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQ0AAAAASUVORK5CYII=';
  app.runtime.install({ id: 'image-archive-test', setup(ctx) {
    ctx.mode({ id: 'test.image.archive', input: z.object({}), execute: async run => {
      await app.runtime.use(outboundService).sendPayload(run, 'group:1', '[图片]', {
        segments: [{ type: 'image', data: { file: 'base64://' + png } }],
      });
    } });
  } });
  await app.runtime.start();
  const job = app.runtime.submit({ mode: 'test.image.archive', input: {}, partitionKey: 'test.image.archive' });
  expect((await app.runtime.wait(job.id)).status).toBe('completed');
  const message = app.runtime.use(storageService).messages('group:1').find(value => value.self)!;
  expect(JSON.stringify(message)).not.toContain('base64://');
  expect(JSON.stringify(message)).toContain('asset://');
  const allMessages = vi.spyOn(app.runtime.use(storageService), 'messages').mockImplementation(() => { throw Error('不得为单图读取全会话'); });
  const result = await app.runtime.use(mediaService).image('group:1', message.localId, 0);
  expect(Buffer.from(result.bytes).equals(Buffer.from(png, 'base64'))).toBe(true);
  expect(allMessages).not.toHaveBeenCalled();
  allMessages.mockRestore();
});

test('恢复批准不跨正文改写，历史各修订独立检查来源会话权限', async () => {
  const app = await createApplication({ dataDir: directory(), v2Managers: false, extensionHotReload: false });
  cleanup.push(() => app.stop());
  const storage = app.runtime.use(storageService), memory = app.runtime.use(memoryService), repo = app.runtime.use(memoryRepository);
  const sources = ['group:1', 'group:2'].map((chatKey, index) => {
    const message = storage.append({ id: String(index), chatKey, senderId: '42', senderName: '甲',
      text: '我喜欢喝茶', atMe: false, timestamp: Date.now() });
    return { chatKey, localId: message.localId, senderId: '42' };
  });
  const record = memory.remember({ ...sample(), scope: 'person', chatKey: null, personId: '42', visibility: 'cross_chat', sources: [sources[1]!] });
  const approved = repo.saveRecord({ ...record, revision: 2, consolidatedAt: Date.now(), qualityReview: { status: 'approved', reasons: [], reviewedAt: Date.now() } }, 1);
  memory.publish(record.id, { text: '我更喜欢喝红茶', sources: [sources[0]!] }, approved.revision);
  expect(repo.record(record.id)?.qualityReview).toBeUndefined();
  expect(repo.record(record.id)?.consolidatedAt).toBeUndefined();
  const access = app.runtime.use(accessService);
  const allowed = access.allowed.bind(access);
  const guard = vi.spyOn(access, 'allowed').mockImplementation((key, sender) => key !== 'group:2' && allowed(key, sender));
  expect(memory.history(record.id, 'group:1').map(entry => entry.record.revision)).toEqual([3]);
  guard.mockRestore();
});
