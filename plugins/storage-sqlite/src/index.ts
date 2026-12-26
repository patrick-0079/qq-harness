import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { definePlugin } from '@qq-harness/plugin-sdk';
import {
  chatKeySchema,
  incomingSchema,
  type Archive,
  type ArchiveSummary,
  type StoredMessage,
} from '@qq-harness/contracts';
import {
  storageService,
  memoryTextMessage,
  instrumentSyncOperations,
  type StorageService,
  type ArchiveQuery,
} from '@qq-harness/domain';
import { memoryRepository } from '@qq-harness/domain';
import { sqliteMemoryRepository } from './memory.js';

interface MessageRow {
  id: number;
  payload: string;
  self: number;
  read: number;
}
export function openSqliteStorage(
  file: string,
  publish: (type: string, payload: unknown) => void = () => {},
) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(
    'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;',
  );
  const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  if (version > 3) {
    db.close();
    throw new Error('数据库由更新版本创建，拒绝降级写入');
  }
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_key TEXT NOT NULL, source_id TEXT NOT NULL,
      self INTEGER NOT NULL CHECK(self IN (0,1)), read INTEGER NOT NULL CHECK(read IN (0,1)),
      timestamp INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
      UNIQUE(chat_key, source_id, self)
    );
    CREATE INDEX IF NOT EXISTS messages_chat ON messages(chat_key, id);
    CREATE INDEX IF NOT EXISTS messages_unread ON messages(chat_key, read, self, id);
    -- Membership checks must not parse every historical media payload for an absent sender.
    -- An additive expression index stays readable by the preceding release on rollback.
    CREATE INDEX IF NOT EXISTS messages_sender ON messages(chat_key, self, json_extract(payload,'$.senderId'));
    CREATE INDEX IF NOT EXISTS messages_recent_senders ON messages(chat_key,self,id DESC,timestamp,json_extract(payload,'$.senderId'));
    CREATE INDEX IF NOT EXISTS messages_metrics ON messages(chat_key,self,timestamp,json_extract(payload,'$.metadata.triggered'),json_type(payload,'$.metadata.triggered'));
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, chat_key TEXT NOT NULL, started_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload))
    );
    CREATE INDEX IF NOT EXISTS runs_chat_time ON runs(chat_key, started_at DESC);
    CREATE INDEX IF NOT EXISTS runs_failure_time ON runs(status,ended_at DESC,started_at DESC,id,json_extract(payload,'$.mode'));
    CREATE INDEX IF NOT EXISTS runs_time ON runs(started_at DESC,id);
    CREATE INDEX IF NOT EXISTS runs_usage ON runs(json_extract(payload,'$.startedAt'),json_extract(payload,'$.usage'));
    CREATE INDEX IF NOT EXISTS runs_stats ON runs(chat_key,started_at DESC,id,json_extract(payload,'$.startedAt'),json_extract(payload,'$.endedAt'),json_extract(payload,'$.sent'),json_extract(payload,'$.reason'),json_extract(payload,'$.trace'),json_extract(payload,'$.usage'));
    CREATE TABLE IF NOT EXISTS memory (chat_key TEXT PRIMARY KEY, content TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_records (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, tier TEXT NOT NULL, chat_key TEXT,
      person_id TEXT, status TEXT NOT NULL, updated_at INTEGER NOT NULL,
      payload TEXT NOT NULL CHECK(json_valid(payload))
    );
    CREATE INDEX IF NOT EXISTS memory_records_scope ON memory_records(scope,chat_key,person_id,status);
    CREATE TABLE IF NOT EXISTS memory_revisions (
      record_id TEXT NOT NULL, revision INTEGER NOT NULL, changed_at INTEGER NOT NULL,
      payload TEXT NOT NULL CHECK(json_valid(payload)), PRIMARY KEY(record_id,revision)
    );
    CREATE TABLE IF NOT EXISTS memory_notes (
      id TEXT PRIMARY KEY, chat_key TEXT NOT NULL, updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload))
    );
    CREATE INDEX IF NOT EXISTS memory_notes_chat ON memory_notes(chat_key,expires_at);
    CREATE TABLE IF NOT EXISTS memory_note_revisions (
      note_id TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
      PRIMARY KEY(note_id,revision)
    );
    INSERT OR IGNORE INTO memory_note_revisions SELECT id,json_extract(payload,'$.revision'),payload FROM memory_notes;
    CREATE TABLE IF NOT EXISTS memory_cursors (chat_key TEXT PRIMARY KEY, local_id INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS memory_index_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, record_id TEXT NOT NULL,
      revision INTEGER NOT NULL, operation TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_index_checkpoints (
      provider_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS plugin_state (
      namespace TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
      PRIMARY KEY(namespace, key)
    );
    PRAGMA user_version=3;
    COMMIT;`);
  const decode = (row: unknown): StoredMessage => {
    const record = row as MessageRow;
    return {
      ...incomingSchema.parse(JSON.parse(record.payload)),
      localId: Number(record.id),
      self: Boolean(record.self),
      read: Boolean(record.read),
    };
  };
  const append = db.prepare(
    'INSERT OR IGNORE INTO messages(chat_key,source_id,self,read,timestamp,payload) VALUES(?,?,?,?,?,?)',
  );
  const find = db.prepare('SELECT * FROM messages WHERE chat_key=? AND source_id=? AND self=?');
  const bySourceId = db.prepare(
    'SELECT * FROM messages WHERE chat_key=? AND source_id=? ORDER BY id LIMIT 1',
  );
  const exists = db.prepare('SELECT 1 FROM messages WHERE chat_key=? AND source_id=? AND self=?');
  const lastMeta = db.prepare(
    'SELECT id AS localId,timestamp FROM messages WHERE chat_key=? ORDER BY id DESC LIMIT 1',
  );
  const chatKeys = db.prepare('SELECT DISTINCT chat_key FROM messages');
  const recentPage = db.prepare(
    'SELECT * FROM messages WHERE chat_key=? AND id<? AND (?=1 OR self=0) ORDER BY id DESC LIMIT ?',
  );
  const historyText = db.prepare(`SELECT id,chat_key,source_id,self,read,timestamp,
    json_extract(payload,'$.senderId') AS sender_id,json_extract(payload,'$.senderName') AS sender_name,
    COALESCE(json_extract(payload,'$.text'),'') AS text FROM messages
    WHERE chat_key=? AND id<? AND (?=1 OR read=1 OR self=1) ORDER BY id DESC LIMIT ?`);
  const list = db.prepare('SELECT * FROM messages WHERE chat_key=? ORDER BY id');
  const recent = db.prepare(
    `SELECT * FROM messages WHERE chat_key=? AND timestamp>=? AND (? IS NULL OR json_extract(payload,'$.senderId')=?)
     ORDER BY id DESC LIMIT ?`,
  );
  const after = db.prepare('SELECT * FROM messages WHERE chat_key=? AND id>? AND self=0 ORDER BY id LIMIT ?');
  // Project inside SQLite so V8 never parses image blobs merely to obtain text evidence.
  const textProjection = `id, chat_key, source_id, self, read, timestamp,
    json_type(payload,'$.metadata.segments')='array' AS authored_segments,
    json_extract(payload,'$.senderId') AS sender_id,
    json_extract(payload,'$.senderName') AS sender_name,
    CASE WHEN json_extract(payload,'$.metadata.poke') IS NOT NULL
      AND json_extract(payload,'$.metadata.poke') != 0 THEN ''
    WHEN json_type(payload,'$.metadata.segments')='array' THEN
      COALESCE((SELECT group_concat(json_extract(value,'$.data.text'),'')
        FROM json_each(payload,'$.metadata.segments') WHERE json_extract(value,'$.type')='text'), '')
    ELSE COALESCE(json_extract(payload,'$.text'),'') END AS text`;
  const textAfter = db.prepare(
    `SELECT ${textProjection} FROM messages WHERE chat_key=? AND id>? AND self=0 ORDER BY id LIMIT ?`,
  );
  const textById = db.prepare(`SELECT ${textProjection} FROM messages WHERE chat_key=? AND id=?`);
  const recentSenders = db.prepare(`SELECT DISTINCT sender_id FROM (
    SELECT json_extract(payload,'$.senderId') AS sender_id FROM messages INDEXED BY messages_recent_senders
    WHERE chat_key=? AND timestamp>=? AND self=0 ORDER BY id DESC LIMIT ?)`);
  const decodeText = (row: Record<string, unknown>): StoredMessage =>
    memoryTextMessage({
      id: String(row.source_id),
      chatKey: String(row.chat_key),
      senderId: String(row.sender_id),
      senderName: String(row.sender_name ?? ''),
      timestamp: Number(row.timestamp),
      atMe: false,
      text: String(row.text ?? ''),
      metadata: row.authored_segments
        ? { segments: [{ type: 'text', data: { text: String(row.text ?? '') } }] }
        : {},
      localId: Number(row.id),
      self: Boolean(row.self),
      read: Boolean(row.read),
    });
  const hasSender = db.prepare(
    "SELECT 1 AS found FROM messages WHERE chat_key=? AND json_extract(payload,'$.senderId')=? AND self=0 LIMIT 1",
  );
  const unread = db.prepare('SELECT * FROM messages WHERE chat_key=? AND read=0 AND self=0 ORDER BY id');
  const markRead = db.prepare('UPDATE messages SET read=? WHERE chat_key=? AND id=?');
  let closed = false;
  const assert = () => {
    if (closed) throw new Error('SQLite 存储已关闭');
  };
  const archivePage = <T extends ArchiveSummary>(
    keys: string[] | undefined,
    q: ArchiveQuery,
    summary: boolean,
  ) => {
    assert();
    const clauses = ['started_at>=?', 'started_at<=?'],
      args: (string | number)[] = [q.from ?? 0, q.to ?? Number.MAX_SAFE_INTEGER];
    if (keys) {
      clauses.push(keys.length === 1 ? 'chat_key=?' : 'chat_key IN (SELECT value FROM json_each(?))');
      args.push(keys.length === 1 ? keys[0]! : JSON.stringify(keys));
    }
    if (q.status) {
      clauses.push('status=?');
      args.push(q.status);
    }
    if (q.query) {
      clauses.push('instr(lower(payload),lower(?))>0');
      args.push(q.query);
    }
    const where = clauses.join(' AND ');
    const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE ${where}`).get(...args)?.n ?? 0);
    // Search still sees the complete document, only the projected page crosses into JS.
    const projection = summary
      ? `json_object(
        'id',id,'chatKey',chat_key,'startedAt',started_at,'endedAt',ended_at,'status',status,
        'sent',coalesce(json_extract(payload,'$.sent'),0),
        'mode',json_extract(payload,'$.mode'),'reason',json_extract(payload,'$.reason'),
        'usage',json_object('input',coalesce(json_extract(payload,'$.usage.input'),0),
                            'output',coalesce(json_extract(payload,'$.usage.output'),0))
      )`
      : 'payload';
    const items = db
      .prepare(
        `SELECT ${projection} AS payload FROM runs WHERE ${where} ORDER BY started_at DESC,id LIMIT ? OFFSET ?`,
      )
      .all(...args, q.pageSize, (q.page - 1) * q.pageSize)
      .map((row) => {
        const item = JSON.parse(String(row.payload)) as T;
        // json_extract represents absent optional fields as SQL NULL.
        if (summary) {
          if (item.mode === null) delete item.mode;
          if (item.reason === null) delete item.reason;
        }
        return item;
      });
    return { items, total, page: q.page, pageSize: q.pageSize };
  };
  const store: StorageService = {
    updateMessage: (key, localId, patch) => {
      assert();
      chatKeySchema.parse(key);
      const row = db.prepare('SELECT * FROM messages WHERE chat_key=? AND id=?').get(key, localId);
      if (!row) throw new Error('消息不存在或不属于当前会话');
      const old = decode(row),
        payload = incomingSchema.parse({ ...old, ...patch });
      db.prepare('UPDATE messages SET payload=? WHERE chat_key=? AND id=?').run(
        JSON.stringify(payload),
        key,
        localId,
      );
      publish('messages.changed', { chatKey: key });
      return { ...payload, localId: old.localId, self: old.self, read: old.read };
    },
    queryMessages: (keys, q) => {
      const where =
        "chat_key IN (SELECT value FROM json_each(?)) AND (?='' OR instr(lower(json_extract(payload,'$.text')),lower(?))>0) AND (? IS NULL OR json_extract(payload,'$.senderId')=?) AND timestamp>=? AND timestamp<=?";
      const args = [
        JSON.stringify(keys),
        q.query ?? '',
        q.query ?? '',
        q.senderId ?? null,
        q.senderId ?? null,
        q.from ?? 0,
        q.to ?? Number.MAX_SAFE_INTEGER,
      ];
      const total = Number(
        db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`).get(...args)?.n ?? 0,
      );
      const items = db
        .prepare(`SELECT * FROM messages WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
        .all(...args, q.pageSize, (q.page - 1) * q.pageSize)
        .map(decode)
        .reverse();
      return { items, total, page: q.page, pageSize: q.pageSize };
    },
    queryArchives: (keys, q) => archivePage<Archive>(keys, q, false),
    queryArchiveSummaries: (keys, q) => archivePage<ArchiveSummary>(keys, q, true),
    messageMetrics: (keys) => {
      const args = JSON.stringify(keys);
      const counts = db
        .prepare(
          "SELECT SUM(self=0) AS received,SUM(self=1) AS sent,SUM(CASE WHEN self=0 AND json_extract(payload,'$.metadata.triggered')=1 THEN 1 ELSE 0 END) AS triggered,SUM(CASE WHEN self=0 AND json_type(payload,'$.metadata.triggered') IS NOT NULL THEN 1 ELSE 0 END) AS measured FROM messages INDEXED BY messages_metrics WHERE chat_key IN (SELECT value FROM json_each(?))",
        )
        .get(args);
      const daily = db
        .prepare(
          "SELECT strftime('%Y-%m-%d',timestamp/1000,'unixepoch','localtime') AS day,SUM(self=0) AS received,SUM(self=1) AS sent FROM messages INDEXED BY messages_metrics WHERE chat_key IN (SELECT value FROM json_each(?)) GROUP BY day ORDER BY day DESC LIMIT 30",
        )
        .all(args) as unknown as { day: string; received: number; sent: number }[];
      return {
        received: Number(counts?.received ?? 0),
        sent: Number(counts?.sent ?? 0),
        triggered:
          Number(counts?.measured ?? 0) === Number(counts?.received ?? 0)
            ? Number(counts?.triggered ?? 0)
            : null,
        daily,
      };
    },
    append: (raw, self = false) => {
      assert();
      const message = incomingSchema.parse(raw);
      const result = append.run(
        message.chatKey,
        message.id,
        self ? 1 : 0,
        self ? 1 : 0,
        message.timestamp,
        JSON.stringify(message),
      );
      if (result.changes) publish('messages.changed', { chatKey: message.chatKey });
      return decode(find.get(message.chatKey, message.id, self ? 1 : 0));
    },
    messages: (key) => {
      assert();
      return list.all(chatKeySchema.parse(key)).map(decode);
    },
    messageBySourceId: (key, sourceId) => {
      assert();
      const row = bySourceId.get(chatKeySchema.parse(key), sourceId);
      return row ? decode(row) : undefined;
    },
    messageExists: (key, sourceId, self = false) => {
      assert();
      return !!exists.get(chatKeySchema.parse(key), sourceId, self ? 1 : 0);
    },
    lastMessageMeta: (key) => {
      assert();
      return lastMeta.get(chatKeySchema.parse(key)) as { localId: number; timestamp: number } | undefined;
    },
    chatKeys: () => {
      assert();
      return chatKeys.all().map((row) => String(row.chat_key));
    },
    recentMessagePage: (key, query) => {
      assert();
      return recentPage
        .all(
          chatKeySchema.parse(key),
          query.beforeId ?? Number.MAX_SAFE_INTEGER,
          query.includeSelf ? 1 : 0,
          Math.max(1, Math.min(128, query.limit)),
        )
        .reverse()
        .map(decode);
    },
    historyTextMessages: (key, query) => {
      assert();
      return historyText
        .all(
          chatKeySchema.parse(key),
          query.beforeId ?? Number.MAX_SAFE_INTEGER,
          query.includeUnread ? 1 : 0,
          Math.max(1, Math.min(128, query.limit)),
        )
        .reverse()
        .map((row) => ({
          id: String(row.source_id),
          chatKey: String(row.chat_key),
          localId: Number(row.id),
          senderId: String(row.sender_id),
          senderName: String(row.sender_name ?? ''),
          timestamp: Number(row.timestamp),
          atMe: false,
          self: Boolean(row.self),
          read: Boolean(row.read),
          text: String(row.text),
          metadata: {},
        }));
    },
    message: (key, id) => {
      assert();
      const row = db
        .prepare('SELECT * FROM messages WHERE chat_key=? AND id=?')
        .get(chatKeySchema.parse(key), id);
      return row ? decode(row) : undefined;
    },
    lastMessageId: (key) => {
      assert();
      return Number(
        db.prepare('SELECT MAX(id) AS id FROM messages WHERE chat_key=?').get(chatKeySchema.parse(key))?.id ??
          0,
      );
    },
    recent: (key, limit, since, senderId) => {
      assert();
      return recent
        .all(chatKeySchema.parse(key), since, senderId ?? null, senderId ?? null, limit)
        .reverse()
        .map(decode);
    },
    messagesAfter: (key, afterLocalId, limit) => {
      assert();
      return after.all(chatKeySchema.parse(key), afterLocalId, limit).map(decode);
    },
    messageText: (key, id) => {
      assert();
      const row = textById.get(chatKeySchema.parse(key), id);
      return row ? decodeText(row) : undefined;
    },
    textMessagesAfter: (key, id, limit) => {
      assert();
      return textAfter.all(chatKeySchema.parse(key), id, Math.max(1, Math.min(1000, limit))).map(decodeText);
    },
    recentSenders: (key, limit, since) => {
      assert();
      return recentSenders.all(chatKeySchema.parse(key), since, limit).map((row) => String(row.sender_id));
    },
    hasSender: (key, senderId) => {
      assert();
      return !!hasSender.get(chatKeySchema.parse(key), senderId);
    },
    unread: (key) => {
      assert();
      return unread.all(chatKeySchema.parse(key)).map(decode);
    },
    markRead: (key, ids, read = true) => {
      assert();
      chatKeySchema.parse(key);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const id of ids) markRead.run(read ? 1 : 0, key, id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      publish('messages.changed', { chatKey: key });
    },
    chats: () => {
      assert();
      return db
        .prepare(
          `SELECT chat_key AS chatKey, COUNT(*) AS messages,
        SUM(CASE WHEN read=0 THEN 1 ELSE 0 END) AS unread,
        (SELECT json_extract(last.payload, '$.text') FROM messages last WHERE last.chat_key=m.chat_key ORDER BY id DESC LIMIT 1) AS lastText
        FROM messages m GROUP BY chat_key ORDER BY MAX(id) DESC`,
        )
        .all() as unknown as ReturnType<StorageService['chats']>;
    },
    archive: (archive) => {
      assert();
      db.prepare(
        'INSERT INTO runs(id,chat_key,started_at,ended_at,status,payload) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ended_at=excluded.ended_at,status=excluded.status,payload=excluded.payload',
      ).run(
        archive.id,
        chatKeySchema.parse(archive.chatKey),
        archive.startedAt,
        archive.endedAt,
        archive.status,
        JSON.stringify(archive),
      );
      publish('archives.changed', { chatKey: archive.chatKey });
    },
    archives: (chatKey) => {
      assert();
      const rows = chatKey
        ? db
            .prepare('SELECT payload FROM runs WHERE chat_key=? ORDER BY started_at DESC')
            .all(chatKeySchema.parse(chatKey))
        : db.prepare('SELECT payload FROM runs ORDER BY started_at DESC').all();
      return rows.map((row) => JSON.parse(String(row.payload)) as Archive);
    },
    archiveOverview: (limit) => {
      assert();
      const total = Number(db.prepare('SELECT count(*) AS n FROM runs').get()?.n);
      // runs_time supplies the order. Extract only the visible rows' send counts.
      const recent = db
        .prepare(
          `SELECT id,chat_key AS chatKey,started_at AS startedAt,status,
        coalesce(json_extract(payload,'$.sent'),0) AS sent FROM runs ORDER BY started_at DESC,id LIMIT ?`,
        )
        .all(Math.min(100, Math.max(1, limit))) as unknown as Pick<
        Archive,
        'id' | 'chatKey' | 'startedAt' | 'status' | 'sent'
      >[];
      return { total, recent };
    },
    archiveById: (id) => {
      assert();
      const row = db.prepare('SELECT payload FROM runs WHERE id=?').get(id);
      return row ? (JSON.parse(String(row.payload)) as Archive) : undefined;
    },
    recentArchiveFailures: (limit) => {
      assert();
      return db
        .prepare(
          `SELECT id,status,ended_at,json_extract(payload,'$.mode') mode,
             json_extract(payload,'$.stopReason') stop_reason,
             substr(json_extract(payload,'$.reason'),1,200) reason
           FROM runs WHERE status='failed' ORDER BY ended_at DESC,started_at DESC LIMIT ?`,
        )
        .all(Math.max(1, Math.min(100, limit)))
        .map((row) => ({
          id: String(row.id),
          status: 'failed' as const,
          endedAt: Number(row.ended_at),
          ...(row.mode ? { mode: String(row.mode) } : {}),
          ...(typeof row.reason === 'string' ? { reason: row.reason } : {}),
          ...(row.stop_reason === 'reply_limit' || row.stop_reason === 'memory_evidence'
            ? { stopReason: row.stop_reason }
            : {}),
        }));
    },
    archiveUsageRows: (since, until = Number.MAX_SAFE_INTEGER) => {
      assert();
      return db
        .prepare(
          "SELECT json_extract(payload,'$.startedAt') started_at,json_extract(payload,'$.usage') usage FROM runs INDEXED BY runs_usage WHERE json_extract(payload,'$.startedAt')>=? AND json_extract(payload,'$.startedAt')<=?",
        )
        .all(since, until)
        .map((row) => ({
          startedAt: Number(row.started_at),
          usage: JSON.parse(String(row.usage)) as Archive['usage'],
        }));
    },
    archiveStatRows: (keys, page, pageSize) => {
      assert();
      const limit = Math.max(1, Math.min(100, pageSize)),
        where = keys.length === 1 ? 'chat_key=?' : 'chat_key IN (SELECT value FROM json_each(?))';
      return db
        .prepare(
          `SELECT id,json_extract(payload,'$.startedAt') started_at,json_extract(payload,'$.endedAt') ended_at,json_extract(payload,'$.sent') sent,json_extract(payload,'$.reason') reason,json_extract(payload,'$.trace') trace,json_extract(payload,'$.usage') usage FROM runs INDEXED BY runs_stats WHERE ${where} ORDER BY runs.started_at DESC LIMIT ? OFFSET ?`,
        )
        .all(keys.length === 1 ? keys[0]! : JSON.stringify(keys), limit, (Math.max(1, page) - 1) * limit)
        .map((row) => ({
          id: String(row.id),
          startedAt: Number(row.started_at),
          endedAt: Number(row.ended_at),
          sent: Number(row.sent),
          ...(row.reason ? { reason: String(row.reason) } : {}),
          trace: JSON.parse(String(row.trace ?? '[]')) as Archive['trace'],
          usage: JSON.parse(String(row.usage)) as Archive['usage'],
        }));
    },
    memory: (key) => {
      assert();
      return String(
        db.prepare('SELECT content FROM memory WHERE chat_key=?').get(chatKeySchema.parse(key))?.content ??
          '',
      );
    },
    setMemory: (key, content) => {
      assert();
      db.prepare(
        'INSERT INTO memory(chat_key,content) VALUES(?,?) ON CONFLICT(chat_key) DO UPDATE SET content=excluded.content',
      ).run(chatKeySchema.parse(key), content);
    },
    state: (namespace, key) => {
      assert();
      const row = db
        .prepare('SELECT payload FROM plugin_state WHERE namespace=? AND key=?')
        .get(namespace, key);
      return row ? (JSON.parse(String(row.payload)) as unknown) : null;
    },
    setState: (namespace, key, value) => {
      assert();
      db.prepare(
        'INSERT INTO plugin_state(namespace,key,payload) VALUES(?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET payload=excluded.payload',
      ).run(namespace, key, JSON.stringify(value));
    },
  };
  return {
    store: instrumentSyncOperations(store, 'storage-sqlite', 'store', publish),
    memory: instrumentSyncOperations(sqliteMemoryRepository(db), 'storage-sqlite', 'memory', publish),
    close: () => {
      if (!closed) {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        db.close();
        closed = true;
      }
    },
    integrity: () => String(db.prepare('PRAGMA integrity_check').get()?.integrity_check),
  };
}
export function storageSqlite(dataDir: string) {
  return definePlugin({
    id: 'storage-sqlite',
    name: 'SQLite 消息、运行与插件状态',
    setup(ctx) {
      const storage = openSqliteStorage(path.join(dataDir, 'harness.sqlite'), (type, payload) =>
        ctx.host.publish(type, payload),
      );
      ctx.effect(storage.close);
      ctx.provide(storageService, storage.store);
      ctx.provide(memoryRepository, storage.memory);
    },
  });
}
