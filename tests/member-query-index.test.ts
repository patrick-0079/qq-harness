import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { openSqliteStorage } from '../plugins/storage-sqlite/src/index.js';

test('upgrading a v3 message archive adds an indexed membership lookup without changing sender/chat/self boundaries', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'member-index-')), 'harness.sqlite');
  let storage = openSqliteStorage(file);
  const incoming = {
    id: 'one',
    chatKey: 'group:1',
    senderId: '2',
    senderName: 'fixture',
    text: '原始文本',
    atMe: false,
    timestamp: Date.now(),
    metadata: { image: 'A'.repeat(1024 * 1024) },
  };
  storage.store.append(incoming);
  storage.store.append({ ...incoming, id: 'bot', senderId: '3' }, true);
  storage.store.append({ ...incoming, id: 'foreign', chatKey: 'group:2', senderId: '4' });
  storage.close();
  const old = new DatabaseSync(file);
  old.exec('DROP INDEX messages_sender');
  old.close();
  storage = openSqliteStorage(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    expect(storage.store.hasSender('group:1', '2')).toBe(true);
    expect(storage.store.hasSender('group:1', '3')).toBe(false);
    expect(storage.store.hasSender('group:1', '4')).toBe(false);
    expect(storage.store.hasSender('group:1', '999999')).toBe(false);
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT 1 FROM messages WHERE chat_key=? AND json_extract(payload,'$.senderId')=? AND self=0 LIMIT 1",
      )
      .all('group:1', '999999')
      .map((r) => String(r.detail))
      .join('\n');
    expect(plan).toMatch(/USING (?:COVERING )?INDEX messages_sender/);
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
    expect(storage.store.messageBySourceId!('group:1', 'one')?.text).toBe(incoming.text);
    expect(storage.store.messages('group:1')).toHaveLength(2);
  } finally {
    db.close();
    storage.close();
  }
});
