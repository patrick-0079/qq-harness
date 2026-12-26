import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { openSqliteStorage } from '../plugins/storage-sqlite/src/index.js';

test('recent senders upgrades v3 archives and covers media-free lookup while preserving message-limit, timestamp and chat/self rules', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'recent-senders-')), 'harness.sqlite');
  let storage = openSqliteStorage(file);
  let serial = 0;
  const append = (senderId: string, timestamp: number, self = false, chatKey = 'group:1') =>
    storage.store.append(
      {
        id: String(++serial),
        chatKey,
        senderId,
        senderName: 'fixture',
        atMe: false,
        text: 'fixture',
        timestamp,
        metadata: { image: 'A'.repeat(65536) },
      },
      self,
    );
  append('2', 700);
  append('3', 900);
  append('4', 1000, true);
  append('2', 50);
  append('5', 800);
  append('6', 1000, false, 'group:2');
  append('5', 950);
  append('3', 100);
  append('7', 1000);
  append('2', 750);
  storage.close();
  const legacy = new DatabaseSync(file);
  legacy.exec('DROP INDEX messages_recent_senders');
  legacy.close();
  storage = openSqliteStorage(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    expect(storage.store.recentSenders!('group:1', 4, 500)).toEqual(['2', '7', '5']);
    expect(storage.store.recentSenders!('group:1', 5, 500)).toEqual(['2', '7', '5', '3']);
    expect(storage.store.recentSenders!('group:1', 100, 1000)).toEqual(['7']);
    expect(storage.store.recentSenders!('group:1', 100, 2000)).toEqual([]);
    expect(storage.store.recentSenders!('group:2', 100, 0)).toEqual(['6']);
    storage.store.append({
      id: 'new',
      chatKey: 'group:1',
      senderId: '8',
      senderName: 'fixture',
      text: 'new',
      atMe: false,
      timestamp: 1100,
    });
    expect(storage.store.recentSenders!('group:1', 4, 500)).toEqual(['8', '2', '7', '5']);
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT DISTINCT sender_id FROM (SELECT json_extract(payload,'$.senderId') sender_id FROM messages INDEXED BY messages_recent_senders WHERE chat_key=? AND timestamp>=? AND self=0 ORDER BY id DESC LIMIT ?)",
      )
      .all('group:1', 500, 4)
      .map((r) => String(r.detail))
      .join('\n');
    expect(plan).toMatch(/COVERING INDEX messages_recent_senders/);
    expect(plan).not.toContain('TEMP B-TREE FOR ORDER BY');
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
  } finally {
    db.close();
    storage.close();
  }
});
