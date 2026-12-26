import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { definePlugin } from '@qq-harness/plugin-sdk';
import { chatKeySchema, incomingSchema, type Archive, type StoredMessage } from '@qq-harness/contracts';
import { storageService, memoryRepository, memoryTextMessage, summarizeArchive } from '@qq-harness/domain';
import { fileMemoryRepository } from './memory.js';
import { appendJsonl, readJson, readJsonl, writeJsonAtomic } from '@qq-harness/files';

export function storageFile(dataDir: string) {
  return definePlugin({
    id: 'storage-file',
    name: 'JSONL 消息与 gzip 运行档案',
    setup(ctx) {
      const cache = new Map<string, StoredMessage[]>();
      const known = new Set<string>();
      const dir = path.join(dataDir, 'messages');
      fs.mkdirSync(dir, { recursive: true });
      const filename = (key: string) => path.join(dir, chatKeySchema.parse(key).replace(':', '_') + '.jsonl');
      for (const file of fs.readdirSync(dir)) {
        const match = /^(group|private)_([0-9]+)\.jsonl$/.exec(file);
        if (match) known.add(`${match[1]}:${match[2]}`);
      }
      const messages = (key: string): StoredMessage[] => {
        if (cache.has(key)) return cache.get(key)!;
        let list: StoredMessage[] = [];
        for (const raw of readJsonl(filename(key))) {
          const event = raw as {
            t: string;
            message?: StoredMessage;
            ids?: number[];
            read?: boolean;
            localId?: number;
            patch?: { text?: string; metadata?: Record<string, unknown> };
          };
          if (event.t === 'm' && event.message) list.push(event.message);
          if (event.t === 'update')
            list = list.map((message) =>
              message.localId === event.localId ? { ...message, ...event.patch } : message,
            );
          if (event.t === 'read') {
            const ids = new Set(event.ids);
            list = list.map((message) =>
              ids.has(message.localId) ? { ...message, read: event.read !== false } : message,
            );
          }
        }
        cache.set(key, list);
        return list;
      };
      const archiveDir = path.join(dataDir, 'sessions', 'archive');
      fs.mkdirSync(archiveDir, { recursive: true });
      const index = path.join(dataDir, 'sessions', 'index.jsonl');
      const archiveById = (id: string) => {
        if (!/^[a-zA-Z0-9_-]+$/.test(id)) return undefined;
        const file = path.join(archiveDir, id + '.json.gz');
        return fs.existsSync(file)
          ? (JSON.parse(gunzipSync(fs.readFileSync(file)).toString('utf8')) as Archive)
          : undefined;
      };
      type Header = Pick<Archive, 'id' | 'chatKey' | 'startedAt' | 'endedAt' | 'status' | 'sent'>;
      const header = ({ id, chatKey, startedAt, endedAt, status, sent }: Archive): Header => ({
        id,
        chatKey,
        startedAt,
        endedAt,
        status,
        sent,
      });
      let overview: Map<string, Header> | undefined;
      const readIndex = () => {
        const entries = new Map<string, Header>();
        const files = new Set(
          fs
            .readdirSync(archiveDir)
            .filter((file) => /^[a-zA-Z0-9_-]+\.json\.gz$/.test(file))
            .map((file) => file.slice(0, -8)),
        );
        try {
          for (const row of readJsonl(index) as Header[]) {
            if (files.has(row?.id) && Number.isFinite(row.startedAt)) entries.set(row.id, row);
          }
        } catch {
          // Reconstruct missing or damaged index rows from the authoritative archive files.
        }
        for (const id of files) {
          if (entries.has(id)) continue;
          const value = archiveById(id);
          if (value) entries.set(id, header(value));
        }
        return entries;
      };
      let ordered: Header[] | undefined;
      const orderedHeaders = () => {
        const entries = (overview ??= readIndex());
        return (ordered ??= [...entries.values()].sort(
          (a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id),
        ));
      };
      ctx.provide(storageService, {
        updateMessage: (key, localId, patch) => {
          ctx.assertActive();
          const list = messages(key),
            old = list.find((m) => m.localId === localId);
          if (!old) throw new Error('消息不存在或不属于当前会话');
          const message = {
            ...old,
            ...incomingSchema.parse({ ...old, ...patch }),
            localId: old.localId,
            self: old.self,
            read: old.read,
          };
          appendJsonl(filename(key), {
            t: 'update',
            localId,
            patch: { text: message.text, metadata: message.metadata },
          });
          cache.set(
            key,
            list.map((m) => (m.localId === localId ? message : m)),
          );
          ctx.host.publish('messages.changed', { chatKey: key });
          return structuredClone(message);
        },
        append: (input, self = false) => {
          ctx.assertActive();
          const value = incomingSchema.parse(input);
          const list = messages(value.chatKey);
          const duplicate = list.find((message) => message.id === value.id && message.self === self);
          if (duplicate) return structuredClone(duplicate);
          const message: StoredMessage = {
            ...value,
            localId: (list.at(-1)?.localId ?? 0) + 1,
            self,
            read: self,
          };
          appendJsonl(filename(value.chatKey), { t: 'm', message });
          list.push(message);
          known.add(value.chatKey);
          ctx.host.publish('messages.changed', { chatKey: value.chatKey });
          return structuredClone(message);
        },
        messages: (key) => structuredClone(messages(key)),
        messageBySourceId: (key, id) => structuredClone(messages(key).find((message) => message.id === id)),
        messageExists: (key, sourceId, self = false) =>
          messages(key).some((message) => message.id === sourceId && message.self === self),
        lastMessageMeta: (key) => {
          const last = messages(key).at(-1);
          return last ? { localId: last.localId, timestamp: last.timestamp } : undefined;
        },
        chatKeys: () => [...known],
        recentMessagePage: (key, query) =>
          structuredClone(
            messages(key)
              .filter(
                (message) =>
                  message.localId < (query.beforeId ?? Number.MAX_SAFE_INTEGER) &&
                  (query.includeSelf || !message.self),
              )
              .slice(-Math.max(1, Math.min(128, query.limit))),
          ),
        historyTextMessages: (key, query) =>
          messages(key)
            .filter(
              (message) =>
                message.localId < (query.beforeId ?? Number.MAX_SAFE_INTEGER) &&
                (query.includeUnread || message.read || message.self),
            )
            .slice(-Math.max(1, Math.min(128, query.limit)))
            .map((message) => ({
              id: message.id,
              chatKey: message.chatKey,
              localId: message.localId,
              senderId: message.senderId,
              senderName: message.senderName,
              timestamp: message.timestamp,
              atMe: false,
              self: message.self,
              read: message.read,
              text: message.text,
              metadata: {},
            })),
        message: (key, id) => structuredClone(messages(key).find((message) => message.localId === id)),
        lastMessageId: (key) => messages(key).at(-1)?.localId ?? 0,
        messageText: (key, id) => {
          const message = messages(key).find((message) => message.localId === id);
          return message ? memoryTextMessage(message) : undefined;
        },
        textMessagesAfter: (key, id, limit) =>
          messages(key)
            .filter((message) => !message.self && message.localId > id)
            .slice(0, limit)
            .map(memoryTextMessage),
        recentSenders: (key, limit, since) => [
          ...new Set(
            messages(key)
              .filter((message) => !message.self && message.timestamp >= since)
              .slice(-limit)
              .map((message) => message.senderId),
          ),
        ],
        recent: (key, limit, since, senderId) =>
          structuredClone(
            messages(key)
              .filter((message) => message.timestamp >= since && (!senderId || message.senderId === senderId))
              .slice(-limit),
          ),
        messagesAfter: (key, afterLocalId, limit) =>
          structuredClone(
            messages(key)
              .filter((message) => !message.self && message.localId > afterLocalId)
              .slice(0, limit),
          ),
        hasSender: (key, senderId) =>
          messages(key).some((message) => !message.self && message.senderId === senderId),
        unread: (key) => structuredClone(messages(key).filter((message) => !message.read && !message.self)),
        markRead: (key, ids, read = true) => {
          ctx.assertActive();
          appendJsonl(filename(key), { t: 'read', ids, read });
          const selected = new Set(ids);
          cache.set(
            key,
            messages(key).map((message) => (selected.has(message.localId) ? { ...message, read } : message)),
          );
          ctx.host.publish('messages.changed', { chatKey: key });
        },
        chats: () =>
          [...known].map((chatKey) => {
            const list = messages(chatKey);
            return {
              chatKey,
              messages: list.length,
              unread: list.filter((message) => !message.read).length,
              lastText: list.at(-1)?.text ?? '',
            };
          }),
        archive: (archive) => {
          ctx.assertActive();
          if (!/^[a-zA-Z0-9_-]+$/.test(archive.id)) throw new Error('非法运行档案 ID');
          const file = path.join(archiveDir, archive.id + '.json.gz');
          const temp = file + '.' + process.pid + '.tmp';
          fs.writeFileSync(temp, gzipSync(JSON.stringify(archive)));
          fs.renameSync(temp, file);
          const row = header(archive);
          overview?.set(archive.id, row);
          ordered = undefined;
          appendJsonl(index, row);
          ctx.host.publish('archives.changed', { chatKey: archive.chatKey });
        },
        archiveById,
        archiveOverview: (limit) => {
          ctx.assertActive();
          const entries = orderedHeaders();
          const recent = entries.slice(0, Math.min(100, Math.max(1, limit))).map((row) => {
            // Old JSONL indexes lack sent. Only open archives that will actually be displayed.
            if (!Number.isFinite(row.sent)) row.sent = archiveById(row.id)?.sent ?? 0;
            const { id, chatKey, startedAt, status, sent } = row;
            return { id, chatKey, startedAt, status, sent };
          });
          return { total: entries.length, recent };
        },
        queryArchiveSummaries: (keys, q) => {
          ctx.assertActive();
          const scope = keys ? new Set(keys) : undefined;
          const items = [];
          let total = 0;
          const start = (q.page - 1) * q.pageSize;
          for (const row of orderedHeaders()) {
            if (
              (scope && !scope.has(row.chatKey)) ||
              (q.status && row.status !== q.status) ||
              row.startedAt < (q.from ?? 0) ||
              row.startedAt > (q.to ?? Infinity)
            )
              continue;
            // Only a free text search needs the full contents of off-page files.
            const selected = total >= start && items.length < q.pageSize;
            if (selected || q.query) {
              const archive = archiveById(row.id);
              if (!archive || (q.query && !JSON.stringify(archive).includes(q.query))) continue;
              if (selected) items.push(summarizeArchive(archive));
            }
            total++;
          }
          return { items, total, page: q.page, pageSize: q.pageSize };
        },
        archives: (chatKey) =>
          fs
            .readdirSync(archiveDir)
            .filter((file) => file.endsWith('.json.gz'))
            .map(
              (file) =>
                JSON.parse(
                  gunzipSync(fs.readFileSync(path.join(archiveDir, file))).toString('utf8'),
                ) as Archive,
            )
            .filter((value) => !chatKey || value.chatKey === chatKey)
            .sort((a, b) => b.startedAt - a.startedAt),
        memory: (key) =>
          String(
            readJson(path.join(dataDir, 'memory', chatKeySchema.parse(key).replace(':', '_') + '.json'), ''),
          ),
        setMemory: (key, content) => {
          ctx.assertActive();
          writeJsonAtomic(
            path.join(dataDir, 'memory', chatKeySchema.parse(key).replace(':', '_') + '.json'),
            content,
          );
        },
        state: (namespace, key) =>
          readJson(
            path.join(
              dataDir,
              'plugin-state',
              encodeURIComponent(namespace),
              encodeURIComponent(key) + '.json',
            ),
            null,
          ),
        setState: (namespace, key, value) => {
          ctx.assertActive();
          writeJsonAtomic(
            path.join(
              dataDir,
              'plugin-state',
              encodeURIComponent(namespace),
              encodeURIComponent(key) + '.json',
            ),
            value,
          );
        },
      });
      ctx.provide(memoryRepository, fileMemoryRepository(dataDir));
    },
  });
}
