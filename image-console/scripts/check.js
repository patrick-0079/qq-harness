import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
for (const dir of ['src', 'public', 'test', 'scripts']) {
  for (const name of readdirSync(join(root, dir)).filter(name => name.endsWith('.js'))) {
    const result = spawnSync(process.execPath, ['--check', join(root, dir, name)], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status || 1);
  }
}
console.log('JavaScript 语法检查通过');
