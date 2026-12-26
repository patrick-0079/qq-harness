import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { TraceAttachment } from '@qq-harness/contracts';

const validId = /^[a-zA-Z0-9_-]{1,100}$/;
export function attachmentDirectory(root: string, id: string, create = false): string {
  if (!validId.test(id)) throw Error('运行 ID 无效');
  if (fs.lstatSync(root).isSymbolicLink()) throw Error('附件目录不能使用符号链接');
  const base = path.join(root, 'attachments'), target = path.join(base, id);
  for (const folder of [base, target]) {
    if (fs.existsSync(folder)) {
      const stat = fs.lstatSync(folder);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('附件目录不可读取');
    } else if (create) fs.mkdirSync(folder, { mode: 0o700 });
  }
  return target;
}

/** Detach the expired generation synchronously before an async recursive removal. */
export function retireAttachments(root: string, id: string): string | undefined {
  const folder = attachmentDirectory(root, id);
  if (!fs.existsSync(folder)) return;
  const retired = path.join(root, 'attachments', 'retired-' + randomUUID());
  fs.renameSync(folder, retired);
  return retired;
}

interface PendingAttachment { value: string; error?: boolean }
interface RunAttachments {
  known: Set<string>;
  pending: Map<string, PendingAttachment>;
  tail: Promise<void>;
}

/** Original strings are stored once. Neither trace snapshots nor workers carry their bodies. */
export function createTraceAttachments(root: string) {
  const runs = new Map<string, RunAttachments>();
  let tail = Promise.resolve();
  const schedule = (id: string, digest: string, state: RunAttachments, item: PendingAttachment) => {
    item.error = false;
    const task = tail.then(async () => {
      const directory = attachmentDirectory(root, id, true);
      const target = path.join(directory, digest + '.txt'), temporary = target + '.' + randomUUID() + '.tmp';
      try {
        await fs.promises.writeFile(temporary, item.value, { encoding: 'utf8', mode: 0o600 });
        await fs.promises.rename(temporary, target);
        state.pending.delete(digest);
      } finally { await fs.promises.rm(temporary, { force: true }); }
    }).catch(() => { item.error = true; });
    tail = task;
    state.tail = task;
  };
  return {
    capture(id: string, value: string): string | TraceAttachment {
      const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,/i.exec(value);
      const media = Boolean(match || value.startsWith('base64://'));
      if (value.length < (media ? 16384 : 262144)) return value;
      if (!validId.test(id)) throw Error('运行 ID 无效');
      const digest = createHash('sha256').update(value).digest('hex');
      let state = runs.get(id);
      if (!state) { state = { known: new Set(), pending: new Map(), tail: Promise.resolve() }; runs.set(id, state); }
      if (!state.known.has(digest)) {
        const directory = attachmentDirectory(root, id, true), target = path.join(directory, digest + '.txt');
        state.known.add(digest);
        if (fs.existsSync(target)) {
          if (fs.lstatSync(target).isSymbolicLink() || !fs.statSync(target).isFile()) throw Error('附件文件不可读取');
        } else {
          const item = { value };
          state.pending.set(digest, item);
          schedule(id, digest, state, item);
        }
      }
      return { type: 'trace-attachment', digest, url: `/api/run-details/${id}/attachments/${digest}`,
        mime: match?.[1]?.toLowerCase() ?? (media ? 'application/octet-stream' : 'text/plain'),
        characters: value.length, bytes: Buffer.byteLength(value, 'utf8') };
    },
    async flush(id: string) {
      const state = runs.get(id);
      if (!state) return;
      // Retry a transient write failure once; failure keeps the original string for a later flush.
      for (const [digest, item] of state.pending) if (item.error) schedule(id, digest, state, item);
      for (;;) {
        const pending = state.tail;
        await pending;
        if (pending === state.tail) break;
      }
      if ([...state.pending.values()].some(item => item.error)) throw Error('运行附件持久化失败');
    },
    release(id: string) { runs.delete(id); },
    async stop() { await tail; runs.clear(); },
    file(id: string, digest: string) {
      if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('附件标识无效');
      const target = path.join(attachmentDirectory(root, id), digest + '.txt');
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) throw Error('附件文件不可读取');
      return { path: target, bytes: stat.size };
    },
  };
}
