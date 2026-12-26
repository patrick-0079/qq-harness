import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireDataLock } from '../apps/server/src/lock.js';
import { loadLaunch } from '../scripts/live-config.mjs';
import { renameImageConsole } from './image-console-rename.mjs';
const root = fileURLToPath(new URL('../', import.meta.url)),
  apply = process.argv.includes('--apply');
if (apply && !process.argv.includes('--offline'))
  throw Error('先停止后端及其托管 Console，再使用 --apply --offline');
const dataDir = loadLaunch(root).dataDir,
  unlock = apply ? acquireDataLock(dataDir) : undefined;
try {
  console.log(
    JSON.stringify(
      renameImageConsole({
        sourceRoot: path.resolve(root, '../liblib-console'),
        targetRoot: path.resolve(root, '../image-console'),
        harnessRoot: root,
        harnessDataDir: dataDir,
        backupDirectory: path.join(
          root,
          'var/backups',
          'liblib-console-rename-' + new Date().toISOString().replaceAll(':', '-'),
        ),
        apply,
      }),
      null,
      2,
    ),
  );
} finally {
  unlock?.();
}
