import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLaunch } from '../scripts/live-config.mjs';
import { acquireDataLock } from '../apps/server/src/lock.js';
import { migrateConsoleOwnership } from './liblib-policy-migration.mjs';
const root = fileURLToPath(new URL('../', import.meta.url)),
  args = process.argv.slice(2);
const get = (key: string) => args.find((v) => v.startsWith(key + '='))?.slice(key.length + 1);
const apply = args.includes('--apply');
if (apply && !args.includes('--offline')) throw Error('请先停机并指定 --apply --offline');
const harnessDataDir = path.resolve(get('--harness-data-dir') ?? loadLaunch(root).dataDir);
const cfg = JSON.parse(
  fs.readFileSync(path.join(harnessDataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''),
);
const consoleDir = path.resolve(root, cfg.imageGeneration?.console?.directory || 'image-console');
const consoleDataDir = path.resolve(consoleDir, cfg.imageGeneration?.console?.dataDirectory || 'data');
const unlock = apply ? acquireDataLock(harnessDataDir) : undefined;
try {
  console.log(
    JSON.stringify(
      migrateConsoleOwnership({
        harnessDataDir,
        consoleDataDir,
        apply,
        backupDirectory: path.join(
          root,
          'var/backups',
          'console-boundary-' + new Date().toISOString().replaceAll(':', '-'),
        ),
      }),
    ),
  );
} finally {
  unlock?.();
}
