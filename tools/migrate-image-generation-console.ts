import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireDataLock } from '../apps/server/src/lock.js';
import { loadLaunch } from '../scripts/live-config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2),
  get = (name: string) => args.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);
const apply = args.includes('--apply');
if (apply && !args.includes('--offline')) throw Error('迁移须先停止 QQ Harness，再指定 --apply --offline');
const dataDir = path.resolve(get('--harness-data-dir') ?? loadLaunch(root).dataDir);
const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
const directory = path.resolve(
  root,
  get('--console-directory') || cfg.imageGeneration?.console?.directory || 'image-console',
);
const consoleDataDir = path.resolve(
  directory,
  get('--console-data-dir') || cfg.imageGeneration?.console?.dataDirectory || 'data',
);
const migration = await import('./liblib-legacy-migration.mjs');
let unlock: (() => void) | undefined;
try {
  if (apply) unlock = acquireDataLock(dataDir);
  const result = await migration.migrateQqHarness({
    harnessDataDir: dataDir,
    consoleDataDir,
    apply,
    backupDirectory: path.join(
      root,
      'var/backups',
      'image-console-migration-' + new Date().toISOString().replaceAll(':', '-'),
    ),
  });
  console.log(JSON.stringify(result, null, 2));
} finally {
  unlock?.();
}
