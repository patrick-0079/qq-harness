import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const root = fileURLToPath(new URL('../', import.meta.url)),
  directory = path.resolve(root, 'image-console');
if (!fs.existsSync(path.join(directory, 'src/server.js'))) throw Error('缺少仓库内的 image-console 工程');
for (const args of [['scripts/check.js'], ['scripts/build-client.mjs'], ['--test']]) {
  const result = spawnSync(process.execPath, args, { cwd: directory, stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const consumerTests = spawnSync(
  process.execPath,
  [
    '--test',
    ...fs
      .readdirSync(path.join(root, 'tools/tests'))
      .filter((name) => name.endsWith('.test.mjs'))
      .map((name) => path.join(root, 'tools/tests', name)),
  ],
  { cwd: root, stdio: 'inherit', windowsHide: true },
);
if (consumerTests.status !== 0) process.exit(consumerTests.status ?? 1);
