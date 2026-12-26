import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { Hono } from 'hono';
import { definePlugin } from '@qq-harness/plugin-sdk';
import { configService, httpService, traceService, measureSyncOperation } from '@qq-harness/domain';
import type { RunDetail } from '@qq-harness/contracts';
import { redactKnownSecrets } from '@qq-harness/files';
import { createTraceAttachments, retireAttachments } from './attachments.js';
import { Readable } from 'node:stream';
import { isTraceAttachment } from '@qq-harness/contracts';

interface ArchiveMetadata {
  expiresAt: number;
  replacement?: Uint8Array;
}
interface ArchiveFingerprint {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}
const sameFile = (a: ArchiveFingerprint, b: ArchiveFingerprint) =>
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

// Keep the worker inline so the bundled server needs no additional deployment file.
// Parsing stays off the HTTP thread; return metadata or a compressed orphan-recovery snapshot.
const archiveInspectorWorker = String.raw`
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs/promises');
const { promisify } = require('node:util');
const { gunzip, gzip } = require('node:zlib');
const decompress = promisify(gunzip), compress = promisify(gzip);
parentPort.on('message', async ({ target, id }) => {
  try {
    const bytes = await fs.readFile(target);
    const record = JSON.parse((await decompress(bytes, { maxOutputLength: 256 * 1024 * 1024 })).toString('utf8'));
    if (record.id !== id || !Number.isFinite(record.expiresAt)) throw new Error('Invalid archive');
    const result = { expiresAt: record.expiresAt };
    if (record.status === 'running' && record.expiresAt > Date.now()) {
      record.status = 'interrupted';
      record.endedAt = Date.now();
      const compressed = await compress(JSON.stringify(record));
      // Use an exact, independently owned buffer; pooled Buffer storage is not transferable.
      result.replacement = Uint8Array.from(compressed);
      parentPort.postMessage(result, [result.replacement.buffer]);
    } else parentPort.postMessage(result);
  } catch {
    parentPort.postMessage({ error: true });
  }
});
`;

/** Background retention checks must not decompress or parse large archives on the HTTP thread. */
export function createRunDetailCleanup(
  root: string,
  isActive: (id: string) => boolean,
  onError: (id: string) => void,
) {
  const checked = new Map<string, ArchiveFingerprint & { expiresAt: number }>();
  const versions = new Map<string, number>();
  let stopped = false;
  let work: Promise<void> | undefined;
  let worker: Worker | undefined;
  let pending: { resolve: (value: ArchiveMetadata) => void; reject: (error: Error) => void } | undefined;
  const inspect = (target: string, id: string) => {
    if (!worker) {
      const current = new Worker(archiveInspectorWorker, { eval: true });
      worker = current;
      current.on('message', (result: ArchiveMetadata & { error?: boolean }) => {
        if (worker !== current) return;
        const request = pending;
        pending = undefined;
        if (result.error) request?.reject(new Error('Archive inspection failed'));
        else request?.resolve(result);
      });
      // Wait for exit before rejecting so outstanding worker I/O has finished.
      current.on('error', () => {});
      current.on('exit', () => {
        if (worker !== current) return;
        worker = undefined;
        pending?.reject(new Error('Archive worker stopped'));
        pending = undefined;
      });
    }
    return new Promise<ArchiveMetadata>((resolve, reject) => {
      pending = { resolve, reject };
      worker!.postMessage({ target, id });
    });
  };
  const scan = async () => {
    const names = (await fs.promises.readdir(root)).filter((name) =>
      /^[a-zA-Z0-9_-]{1,100}\.json\.gz$/.test(name),
    );
    const present = new Set(names.map((name) => name.slice(0, -8)));
    for (const id of checked.keys()) if (!present.has(id)) checked.delete(id);
    for (const id of versions.keys()) if (!present.has(id) && !isActive(id)) versions.delete(id);
    for (const name of names) {
      await yieldTurn();
      if (stopped) return;
      const id = name.slice(0, -8),
        target = path.join(root, name);
      if (isActive(id)) continue;
      const version = versions.get(id) ?? 0;
      let before: ArchiveFingerprint | undefined;
      let temporary: string | undefined;
      const unchanged = () => {
        if (stopped || isActive(id) || (versions.get(id) ?? 0) !== version) return false;
        try {
          return sameFile(before!, fs.statSync(target));
        } catch {
          return false;
        }
      };
      try {
        before = await fs.promises.stat(target);
        if (stopped || isActive(id)) continue;
        const prior = checked.get(id);
        const metadata = prior && sameFile(prior, before) ? prior : await inspect(target, id);
        if (!unchanged()) continue;
        if (metadata.expiresAt <= Date.now()) {
          // Checking ownership and committing together prevents a new trace save interleaving.
          fs.rmSync(target);
          const retired = retireAttachments(root, id);
          checked.delete(id);
          versions.delete(id);
          if (retired) await fs.promises.rm(retired, { recursive: true, force: true });
        } else if ('replacement' in metadata && metadata.replacement) {
          temporary = target + '.cleanup-' + randomUUID() + '.tmp';
          await fs.promises.writeFile(temporary, metadata.replacement);
          if (!unchanged()) continue;
          fs.renameSync(temporary, target);
          checked.set(id, { ...fs.statSync(target), expiresAt: metadata.expiresAt });
        } else checked.set(id, { ...before, expiresAt: metadata.expiresAt });
      } catch (error) {
        if (!stopped) {
          // Retry corrupt/oversized archives only after they change, without retaining their bodies.
          if (
            error instanceof Error &&
            error.message === 'Archive inspection failed' &&
            before &&
            unchanged()
          )
            checked.set(id, { ...before, expiresAt: Infinity });
          onError(id);
        }
      } finally {
        if (temporary) await fs.promises.rm(temporary, { force: true });
      }
    }
    const base = path.join(root, 'attachments');
    if (fs.existsSync(base)) {
      if (fs.lstatSync(base).isSymbolicLink()) throw Error('附件目录不能使用符号链接');
      for (const entry of await fs.promises.readdir(base)) {
        await yieldTurn();
        if (stopped) return;
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(entry) || isActive(entry)) continue;
        const folder = path.join(base, entry),
          stat = await fs.promises.lstat(folder);
        if (!stat.isDirectory() || stat.isSymbolicLink() || Date.now() - stat.mtimeMs < 86400000) continue;
        if (fs.existsSync(path.join(root, entry + '.json.gz'))) continue;
        const retired = retireAttachments(root, entry);
        if (retired) await fs.promises.rm(retired, { recursive: true, force: true });
      }
    }
  };
  return {
    invalidate(id: string) {
      checked.delete(id);
      versions.set(id, (versions.get(id) ?? 0) + 1);
    },
    run(): Promise<void> {
      if (stopped) return Promise.resolve();
      if (!work)
        work = scan()
          .catch(() => {
            if (!stopped) onError('目录');
          })
          .finally(() => {
            work = undefined;
          });
      return work;
    },
    async stop() {
      stopped = true;
      await worker?.terminate();
      await work;
      checked.clear();
      versions.clear();
    },
  };
}

const archiveWriterWorker = String.raw`
const { parentPort } = require('node:worker_threads');
const fs = require('node:fs/promises');
const { promisify } = require('node:util');
const compress = promisify(require('node:zlib').gzip);
parentPort.on('message', async ({ target, temporary, record }) => {
  try {
    await fs.writeFile(temporary, await compress(JSON.stringify(record)));
    await fs.rename(temporary, target);
    parentPort.postMessage({ ok: true });
  } catch {
    parentPort.postMessage({ ok: false });
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
});
`;

/** Coalesce events per run; only one immutable snapshot is in flight across all runs. */
export function createRunDetailWriter(
  root: string,
  onSaved: (record: RunDetail) => void,
  onError: (id: string) => void,
  beforeWrite?: (record: RunDetail) => Promise<void>,
) {
  const queued = new Map<string, { record: RunDetail; version: number }>();
  let worker: Worker | undefined;
  let pending: { resolve: () => void; reject: (error: Error) => void } | undefined;
  let work: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const persist = (record: RunDetail) => {
    if (!worker) {
      const current = new Worker(archiveWriterWorker, { eval: true });
      worker = current;
      current.on('message', ({ ok }: { ok: boolean }) => {
        if (worker !== current) return;
        const request = pending;
        pending = undefined;
        if (ok) request?.resolve();
        else request?.reject(new Error('Archive write failed'));
      });
      const failed = () => {
        if (worker !== current) return;
        worker = undefined;
        pending?.reject(new Error('Archive writer stopped'));
        pending = undefined;
      };
      current.on('error', () => {});
      current.on('exit', failed);
    }
    const target = path.join(root, record.id + '.json.gz');
    const temporary = target + '.write-' + randomUUID() + '.tmp';
    return new Promise<void>((resolve, reject) => {
      pending = { resolve, reject };
      worker!.postMessage({ target, temporary, record });
    }).finally(async () => {
      await fs.promises.rm(temporary, { force: true });
    });
  };
  const drain = async () => {
    while (queued.size) {
      const [id, state] = queued.entries().next().value!;
      const { record, version } = state;
      let saved = false;
      try {
        await beforeWrite?.(record);
        if (state.version !== version) continue;
        await persist(record);
        saved = true;
      } catch {
        onError(id);
      }
      // An event added while compression was running replaces the pending snapshot.
      if (state.version === version) {
        queued.delete(id);
        if (saved) onSaved(record);
      } else {
        queued.delete(id);
        queued.set(id, state);
      }
      await yieldTurn();
    }
  };
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!work)
      work = drain().finally(() => {
        work = undefined;
        if (queued.size && !stopped) void flush();
      });
    return work;
  };
  return {
    save(record: RunDetail) {
      if (stopped) return;
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(record.id)) throw new Error('运行 ID 无效');
      const state = queued.get(record.id);
      if (state) {
        state.record = record;
        state.version++;
      } else queued.set(record.id, { record, version: 1 });
      if (!work && !timer) {
        timer = setTimeout(() => {
          void flush();
        }, 100);
        timer.unref?.();
      }
    },
    flush,
    async stop() {
      stopped = true;
      do {
        await flush();
      } while (queued.size);
      await worker?.terminate();
    },
  };
}

export function runInspector(dataDir: string) {
  return definePlugin({
    id: 'run-inspector',
    name: '运行详情与调试记录',
    client: { entry: 'builtin:run-inspector' },
    requires: [configService.id, httpService.id],
    setup(ctx) {
      const config = ctx.use(configService),
        root = path.join(dataDir, 'run-details');
      fs.mkdirSync(root, { recursive: true });
      const attachments = createTraceAttachments(root);
      const cache = new Map<string, RunDetail>();
      const file = (id: string) => {
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('运行 ID 无效');
        return path.join(root, id + '.json.gz');
      };
      const sanitize = (id: string, value: unknown) =>
        measureSyncOperation(
          (type, data) => ctx.host.publish(type, data),
          ctx.id,
          'trace.sanitize',
          () => redactKnownSecrets(value, config.get(), (text) => attachments.capture(id, text)),
        );
      const load = (id: string) => {
        if (cache.has(id)) {
          const record = cache.get(id)!;
          return record.expiresAt > Date.now() ? record : undefined;
        }
        if (!fs.existsSync(file(id))) return undefined;
        const record = JSON.parse(
          gunzipSync(fs.readFileSync(file(id)), { maxOutputLength: 256 * 1024 * 1024 }).toString('utf8'),
        ) as RunDetail;
        if (record.expiresAt <= Date.now()) return undefined;
        if (record.status === 'running') {
          record.status = 'interrupted';
          record.endedAt = Date.now();
          cache.set(id, record);
          save(record);
        }
        return record;
      };
      const save = (record: RunDetail) => {
        cleanup.invalidate(record.id);
        writer.save(record);
      };
      const cleanup = createRunDetailCleanup(
        root,
        (id) => cache.has(id),
        (id) => {
          ctx.log('运行详情文件无法读取：' + id);
        },
      );
      const writer = createRunDetailWriter(
        root,
        (record) => {
          cleanup.invalidate(record.id);
          if (record.status !== 'running' && cache.get(record.id) === record) cache.delete(record.id);
          if (record.status !== 'running') attachments.release(record.id);
        },
        (id) => {
          ctx.log('运行详情持久化失败：' + id);
          ctx.host.publish('run.detail-error', { id, message: '详情持久化失败，请检查磁盘状态' });
        },
        (record) => attachments.flush(record.id),
      );
      ctx.provide(traceService, {
        start: (id, chatKey) => {
          if (!config.get().debug.enabled) return;
          const record: RunDetail = {
            version: 1,
            id,
            chatKey,
            startedAt: Date.now(),
            status: 'running',
            expiresAt: Date.now() + config.get().debug.retentionDays * 86400000,
            events: [],
          };
          cache.set(id, record);
          save(record);
        },
        record: (id, kind, title, data, details = {}) =>
          measureSyncOperation(
            (type, data) => ctx.host.publish(type, data),
            ctx.id,
            'trace.record.' + kind,
            () => {
              const record = cache.get(id);
              if (!record || record.status !== 'running') return '';
              const event = {
                ...details,
                id: randomUUID(),
                sequence: record.events.length + 1,
                kind,
                title,
                at: Date.now(),
                data: sanitize(id, data),
              };
              record.events.push(event);
              save(record);
              ctx.host.publish('run.detail', { id, sequence: event.sequence, kind });
              return event.id;
            },
          ),
        end: (id, status) => {
          const record = cache.get(id);
          if (record && record.status === 'running') {
            record.status = status;
            record.endedAt = Date.now();
            save(record);
          }
        },
        get: load,
      });
      void cleanup.run();
      const timer = setInterval(() => {
        void cleanup.run();
      }, 60000);
      timer.unref?.();
      ctx.effect(async () => {
        clearInterval(timer);
        await cleanup.stop();
        for (const record of cache.values()) {
          if (record.status === 'running') {
            record.status = 'interrupted';
            record.endedAt = Date.now();
          }
          save(record);
        }
        await writer.stop();
        await attachments.stop();
        cache.clear();
      });
      const api = new Hono();
      api.get('/api/run-details/:id/attachments/:digest', async (c) => {
        try {
          const id = c.req.param('id'),
            digest = c.req.param('digest'),
            record = load(id);
          if (!record) return c.json({ error: { message: '运行详情或附件已过期' } }, 404);
          const contains = (value: unknown): boolean => {
            if (isTraceAttachment(value))
              return value.digest === digest && value.url === `/api/run-details/${id}/attachments/${digest}`;
            if (!value || typeof value !== 'object') return false;
            return Object.values(value).some(contains);
          };
          if (!record.events.some((event) => contains(event.data)))
            return c.json({ error: { message: '附件不属于此运行' } }, 404);
          await attachments.flush(id);
          const file = attachments.file(id, digest);
          let start = 0,
            end = file.bytes - 1;
          const range = c.req.header('Range');
          if (range) {
            const match = /^bytes=(\d+)-(\d*)$/.exec(range);
            if (!match) return c.body(null, 416);
            start = Number(match[1]);
            end = match[2] ? Math.min(Number(match[2]), end) : end;
            if (
              !Number.isSafeInteger(start) ||
              !Number.isSafeInteger(end) ||
              start > end ||
              start >= file.bytes
            )
              return c.body(null, 416);
            c.header('Content-Range', `bytes ${start}-${end}/${file.bytes}`);
          }
          c.header('Content-Type', 'text/plain; charset=utf-8');
          c.header('X-Content-Type-Options', 'nosniff');
          c.header('Content-Disposition', `attachment; filename="${digest}.txt"`);
          c.header('Accept-Ranges', 'bytes');
          c.header('Content-Length', String(end - start + 1));
          return c.body(
            Readable.toWeb(fs.createReadStream(file.path, { start, end })) as ReadableStream<Uint8Array>,
            range ? 206 : 200,
          );
        } catch {
          return c.json({ error: { message: '运行附件不可读取' } }, 404);
        }
      });
      api.get('/api/run-details/:id', (c) => {
        try {
          const record = load(c.req.param('id'));
          if (!record) return c.json({ error: { message: '该运行未记录完整详情，或详情已过保留期' } }, 404);
          const after = Number(c.req.query('after') ?? 0);
          return c.json({ ...record, events: record.events.filter((e) => e.sequence > after) });
        } catch {
          return c.json({ error: { message: '运行详情不可读取' } }, 400);
        }
      });
      ctx.effect(ctx.use(httpService).register('/api/run-details', (request) => api.fetch(request)));
    },
  });
}
