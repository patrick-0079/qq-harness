import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createTraceAttachments } from '../plugins/run-inspector/src/attachments.js';
import { acquireDataLock } from '../apps/server/src/lock.js';
import { loadLaunch } from '../scripts/live-config.mjs';

/** Offline additive compaction: retain every original string in run-owned attachments. */
export async function compactRunDetails(dataDir: string, apply = false) {
  const root = path.join(dataDir, 'run-details');
  const report = { scanned: 0, compacted: 0, failed: 0, beforeBytes: 0, afterBytes: 0, failures: [] as string[] };
  if (!fs.existsSync(root)) return report;
  const unlock = apply ? acquireDataLock(dataDir) : () => {};
  const attachments = createTraceAttachments(root);
  try {
    for (const name of fs.readdirSync(root).filter(n => /^[a-zA-Z0-9_-]{1,100}\.json\.gz$/.test(n))) {
      const id = name.slice(0, -8), file = path.join(root, name), before = fs.lstatSync(file);
      if (!before.isFile() || before.isSymbolicLink()) continue;
      report.scanned++; report.beforeBytes += before.size;
      if (!apply) { report.afterBytes += before.size; continue; }
      let temporary: string | undefined;
      try {
        const record = JSON.parse(gunzipSync(fs.readFileSync(file), { maxOutputLength: 256 * 1024 * 1024 }).toString('utf8'));
        if (record.id !== id || record.version !== 1) throw Error('运行详情格式错误');
        if (record.status === 'running') { report.afterBytes += before.size; continue; }
        let changed = false;
        const compact = JSON.parse(JSON.stringify(record, (_key, value) => {
          if (typeof value !== 'string') return value;
          const captured = attachments.capture(id, value);
          if (captured !== value) changed = true;
          return captured;
        }));
        if (!changed) { report.afterBytes += before.size; continue; }
        await attachments.flush(id);
        const current = fs.statSync(file);
        if (current.size !== before.size || current.mtimeMs !== before.mtimeMs || current.ctimeMs !== before.ctimeMs)
          throw Error('运行详情在压缩期间发生变化');
        temporary = file + '.compact-' + randomUUID() + '.tmp';
        fs.writeFileSync(temporary, gzipSync(JSON.stringify(compact)));
        fs.renameSync(temporary, file);
        report.compacted++; report.afterBytes += fs.statSync(file).size;
      } catch {
        report.failed++; report.failures.push(id); report.afterBytes += before.size;
      } finally {
        if (temporary) fs.rmSync(temporary, { force: true });
        attachments.release(id);
      }
      if (before.size > 8 * 1024 * 1024) (globalThis as { gc?: () => void }).gc?.();
    }
    return report;
  } finally { await attachments.stop(); unlock(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2), root = fileURLToPath(new URL('../', import.meta.url));
  if (args.includes('--apply') && !args.includes('--offline')) throw Error('须先停机，使用 --apply --offline');
  const selected = args.find(a => a.startsWith('--data-dir='))?.slice(11) ?? loadLaunch(root).dataDir;
  const report = await compactRunDetails(path.resolve(selected), args.includes('--apply'));
  console.log(JSON.stringify(report));
  if (report.failed) process.exitCode = 1;
}
