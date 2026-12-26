import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { memoryRecordSchema, scratchpadNoteSchema } from '@qq-harness/contracts';
import { openSqliteStorage } from '../plugins/storage-sqlite/src/index.js';
import { memoryQualityReasons } from '../plugins/agent-memory/src/quality-audit.js';
import { acquireDataLock } from '../apps/server/src/lock.js';
import { writeJsonAtomic } from '@qq-harness/files';

const root = fileURLToPath(new URL('../', import.meta.url));
const option = (name: string) => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const directory = path.resolve(option('data') ?? path.join(root, 'var/production'));
const apply = process.argv.includes('--apply');
const restore = option('restore');
if ((apply || restore) && !process.argv.includes('--offline')) throw Error('写入前停止后端并使用 --offline；默认只生成检查报告');
const database = path.join(directory, 'harness.sqlite');
if (!fs.existsSync(database)) throw Error('找不到 harness.sqlite');
const unlock = apply || restore ? acquireDataLock(directory) : undefined;
const output = path.resolve(option('out') ?? path.join(root, 'var/verification', `memory-quality-${Date.now()}.json`));
try {
  const db = new DatabaseSync(database, { readOnly: true });
  const records = db.prepare('SELECT payload FROM memory_records').all().map(row => memoryRecordSchema.parse(JSON.parse(String(row.payload))));
  const projection = db.prepare(`SELECT id,source_id,chat_key,self,read,timestamp,
    json_type(payload,'$.metadata.segments')='array' AS authored_segments,
    json_extract(payload,'$.senderId') AS sender_id,
    json_extract(payload,'$.metadata.poke') AS poke,
    CASE WHEN json_type(payload,'$.metadata.segments')='array' THEN
      COALESCE((SELECT group_concat(json_extract(value,'$.data.text'),'') FROM json_each(payload,'$.metadata.segments')
        WHERE json_extract(value,'$.type')='text'),'') ELSE COALESCE(json_extract(payload,'$.text'),'') END AS text
    FROM messages WHERE chat_key=? AND id=?`);
  const findings = records.filter(r => r.qualityReview?.status !== 'approved').flatMap(record => {
    const reasons = memoryQualityReasons(record, (chatKey, id) => {
      const row = projection.get(chatKey, id);
      return row ? {
        id: String(row.source_id), chatKey, localId: Number(row.id), senderId: String(row.sender_id), senderName: '',
        self: Boolean(row.self), read: Boolean(row.read), timestamp: Number(row.timestamp), atMe: false,
        text: String(row.text), metadata: { poke: row.poke, ...(row.authored_segments
          ? { segments: [{ type: 'text', data: { text: String(row.text) } }] } : {}) },
      } : undefined;
    }, (id, revision) => {
      const row = db.prepare('SELECT payload FROM memory_note_revisions WHERE note_id=? AND revision=?').get(id, revision);
      return row ? scratchpadNoteSchema.parse(JSON.parse(String(row.payload))) : undefined;
    });
    return reasons.length ? [{ id: record.id, revision: record.revision, scope: record.scope, tier: record.tier, reasons }] : [];
  });
  db.close();
  let changed = 0;
  if (apply || restore) {
    const storage = openSqliteStorage(database);
    try {
      const changes = restore
        ? z.object({
            operation: z.literal('quarantine'),
            changes: z.array(z.object({ id: z.string().min(1), revision: z.number().int().positive() })),
          }).parse(JSON.parse(fs.readFileSync(path.resolve(restore), 'utf8'))).changes
            .map((item) => ({ ...item, reasons: [] as string[] }))
        : findings;
      // The backup is local and contains exact revisions; stdout/report never include private text.
      const stem = output.replace(/\.json$/u, '');
      const backup = fs.existsSync(stem + '.backup.json')
        ? `${stem}.${randomUUID()}.backup.json`
        : stem + '.backup.json';
      const updated: { id: string; revision: number }[] = [];
      storage.memory.transaction(() => {
        const pending = changes.map((item) => {
          const record = storage.memory.record(item.id);
          if (!record || record.revision !== item.revision) throw Error('记录已变更，请重新检查：' + item.id);
          if (restore && record.qualityReview?.status !== 'quarantined')
            throw Error('只有隔离中的记忆可以恢复：' + item.id);
          return { record, reasons: item.reasons };
        }).filter(({ record }) => restore || record.qualityReview?.status !== 'quarantined');
        writeJsonAtomic(backup, { at: Date.now(), records: pending.map(({ record }) => record) });
        for (const { record, reasons } of pending) {
          const saved = storage.memory.saveRecord({ ...record, revision: record.revision + 1, updatedAt: Date.now(),
            qualityReview: { status: restore ? 'approved' : 'quarantined', reasons, reviewedAt: Date.now() },
          }, record.revision);
          updated.push({ id: saved.id, revision: saved.revision });
        }
      });
      changed = updated.length;
      writeJsonAtomic(output, { at: Date.now(), operation: restore ? 'restore' : 'quarantine', findings, changes: updated, backup });
    } finally { storage.close(); }
  } else writeJsonAtomic(output, { at: Date.now(), operation: 'audit', findings });
  console.log(JSON.stringify({ output, checked: records.length, flagged: findings.length, changed }));
} finally { unlock?.(); }
