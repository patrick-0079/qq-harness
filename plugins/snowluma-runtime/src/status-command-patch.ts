import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const marker = '// qq-harness:status-command-handoff:v1';
const anchor = /handleStatusCommand\(event\)\s*\{\s*(?=const cfg = this\.ctx\.config\.statusCommand;)/g;
const handoff = `
    // #sl 交给 Harness，发送统一经过准入、全局开关与 outbound。
    if (matchesStatusCommand(event.message, "#sl")) {
      event.harness_snowluma_uptime_ms = Date.now() - this.startedAt;
      return false;
    }
`;

function entryPath(directory: string) {
  if (!path.isAbsolute(directory)) throw new Error('请先配置 SnowLuma 的绝对安装目录');
  const root = fs.realpathSync(directory);
  const entry = fs.realpathSync(path.join(root, 'index.mjs'));
  const relative = path.relative(root, entry);
  if (relative.startsWith('..') || path.isAbsolute(relative) || !fs.statSync(entry).isFile())
    throw new Error('SnowLuma 入口不能越出安装目录');
  return entry;
}

export function statusCommandPatched(directory: string): boolean {
  if (!directory) return false;
  try {
    const fd = fs.openSync(entryPath(directory), 'r');
    try {
      const header = Buffer.alloc(512);
      const length = fs.readSync(fd, header, 0, header.length, 0);
      return header.subarray(0, length).toString('utf8').includes(marker);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

// 仅在用户主动安装时改写。先精确校验已知入口并备份，未知版本拒绝猜测替换。
export function installStatusCommandPatch(directory: string): void {
  const entry = entryPath(directory);
  const source = fs.readFileSync(entry, 'utf8');
  if (source.includes(marker)) {
    if (!source.includes(handoff)) throw new Error('#sl 兼容补丁不完整，请恢复备份后重试');
    return;
  }
  if ([...source.matchAll(anchor)].length !== 1 || !source.includes('function matchesStatusCommand('))
    throw new Error('此 SnowLuma 版本不支持自动安装 #sl 兼容补丁，原文件未修改');
  const replaced = source.replace(anchor, (match) => match + handoff);
  const hashbang = /^(#![^\n]*\n)/.exec(replaced)?.[1] ?? '';
  const patched = hashbang + marker + '\n' + replaced.slice(hashbang.length);
  const digest = createHash('sha256').update(source).digest('hex');
  const backup = `${entry}.qq-harness-status-command.${digest}.bak`;
  if (!fs.existsSync(backup)) fs.copyFileSync(entry, backup, fs.constants.COPYFILE_EXCL);
  if (createHash('sha256').update(fs.readFileSync(backup)).digest('hex') !== digest)
    throw new Error('#sl 补丁备份校验失败，原文件未修改');
  const temporary = `${entry}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', fs.statSync(entry).mode);
    try {
      fs.writeFileSync(fd, patched, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, entry);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}
