import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '@qq-harness/files';
import { acquireDataLock } from '../apps/server/src/lock.js';
import { createHash } from 'node:crypto';
import { modelRecoveryPlan } from './model-recovery-plan.js';

const option = (name: string) =>
  process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const root = fileURLToPath(new URL('../', import.meta.url));
const directory = path.resolve(option('data') ?? path.join(root, 'var/production'));
const providerId = option('provider'),
  model = option('model');
if (!providerId || !model) throw Error('需要已配置的 --provider=ID 和 --model=模型名称');
const apply = process.argv.includes('--apply');
if (apply && !process.argv.includes('--offline')) throw Error('请先停止后端再使用 --apply --offline');
const release = apply ? acquireDataLock(directory) : undefined;
try {
  const file = path.join(directory, 'config.json');
  const bytes = fs.readFileSync(file);
  const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
  if (option('expected-sha') && sha(bytes) !== option('expected-sha'))
    throw Error('配置自预览后已变化，请重新核对');
  const plan = modelRecoveryPlan(
    JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')),
    providerId,
    model,
    process.argv.includes('--replace-duplicates'),
  );
  let backup: string | undefined;
  if (apply) {
    backup = file + `.before-model-recovery-${Date.now()}`;
    if (sha(fs.readFileSync(file)) !== sha(bytes)) throw Error('配置在写入前已变化，拒绝覆盖');
    fs.writeFileSync(backup, bytes, { flag: 'wx' });
    writeJsonAtomic(file, plan.config);
  }
  console.log(JSON.stringify({ applied: apply, ...plan.summary, backup }));
} finally {
  release?.();
}
