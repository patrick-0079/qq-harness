import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { lockDirectory } from '../image-console/src/store.js';

const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
function atomic(file, value) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}
export function renameImageConsole({
  sourceRoot,
  targetRoot,
  harnessRoot,
  harnessDataDir,
  backupDirectory,
  apply = false,
}) {
  [sourceRoot, targetRoot, harnessRoot, harnessDataDir, backupDirectory] = [
    sourceRoot,
    targetRoot,
    harnessRoot,
    harnessDataDir,
    backupDirectory,
  ].map((p) => path.resolve(p));
  const within = (root, target) => target.startsWith(root + path.sep);
  if (
    path.basename(sourceRoot) !== 'liblib-console' ||
    path.basename(targetRoot) !== 'image-console' ||
    path.dirname(sourceRoot) !== path.dirname(targetRoot) ||
    !within(path.join(harnessRoot, 'var', 'backups'), backupDirectory) ||
    !within(harnessRoot, harnessDataDir)
  )
    throw Error('迁移路径不在已核对的工作目录内');
  if (!fs.existsSync(path.join(targetRoot, 'src/server.js'))) throw Error('新 Image Console 工程尚未准备');
  if (!fs.existsSync(sourceRoot)) return { required: false, alreadyRenamed: true, target: targetRoot };
  if (fs.lstatSync(sourceRoot).isSymbolicLink() || fs.lstatSync(targetRoot).isSymbolicLink())
    throw Error('迁移目录不能是符号链接');
  const configFile = path.join(harnessDataDir, 'config.json'),
    config = read(configFile),
    cfg = config.imageGeneration.console;
  const originalDirectory = path.resolve(harnessRoot, cfg.directory || '../liblib-console');
  if (originalDirectory !== sourceRoot) throw Error('QQ 当前托管目录与待迁移目录不一致');
  const sourceData = path.resolve(sourceRoot, cfg.dataDirectory || 'data');
  if (!within(sourceRoot, sourceData)) throw Error('自定义数据目录在原工程外，请单独核对迁移范围');
  const relative = path.relative(sourceRoot, sourceData),
    targetData = path.join(targetRoot, relative);
  if (fs.existsSync(targetData) && fs.readdirSync(targetData).some((n) => n !== 'console.lock'))
    throw Error('新数据目录非空，拒绝覆盖');
  const summary = {
    required: true,
    source: sourceRoot,
    target: targetRoot,
    sourceData,
    targetData,
    backup: backupDirectory,
    applied: false,
  };
  if (!apply) return summary;
  if (fs.existsSync(backupDirectory)) throw Error('备份目录已经存在');
  let unlockSource = lockDirectory(sourceData),
    unlockTarget;
  try {
    unlockTarget = lockDirectory(targetData);
    const sourceDb = new DatabaseSync(path.join(sourceData, 'liblib.sqlite'), { readOnly: true });
    let rows;
    try {
      rows = sourceDb.prepare('SELECT id,data FROM tasks ORDER BY id').all();
      if (
        rows.some((r) =>
          ['queued', 'preparing', 'submitting', 'running', 'attention', 'unknown'].includes(
            JSON.parse(r.data).status,
          ),
        )
      )
        throw Error('队列尚未空闲，不能迁移');
    } finally {
      sourceDb.close();
    }
    fs.cpSync(sourceData, targetData, {
      recursive: true,
      filter: (file) => {
        if (fs.lstatSync(file).isSymbolicLink()) throw Error('数据目录不能包含符号链接');
        return path.basename(file) !== 'console.lock';
      },
    });
    const rebase = (value) =>
      typeof value === 'string' &&
      (value.toLowerCase() === sourceData.toLowerCase() ||
        value.toLowerCase().startsWith(sourceData.toLowerCase() + path.sep))
        ? targetData + value.slice(sourceData.length)
        : value;
    const output = (value) => {
      const copy = structuredClone(value);
      if (Array.isArray(copy.files)) copy.files = copy.files.map((f) => ({ ...f, path: rebase(f.path) }));
      for (const key of ['images', 'videos'])
        if (Array.isArray(copy[key]))
          copy[key] = copy[key].map((f) => ({
            ...f,
            ...(f.localPath ? { localPath: rebase(f.localPath) } : {}),
          }));
      return copy;
    };
    const db = new DatabaseSync(path.join(targetData, 'liblib.sqlite'));
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const row of rows) {
        const task = output(JSON.parse(row.data));
        db.prepare('UPDATE tasks SET data=? WHERE id=?').run(JSON.stringify(task), row.id);
      }
      db.exec('COMMIT');
      const migrated = db.prepare('SELECT id,data FROM tasks ORDER BY id').all();
      if (
        migrated.length !== rows.length ||
        migrated.some(
          (r, i) =>
            r.id !== rows[i].id || hash(JSON.parse(r.data)) !== hash(output(JSON.parse(rows[i].data))),
        )
      )
        throw Error('迁移后的任务内容校验失败');
      for (const row of migrated)
        for (const file of JSON.parse(row.data).files ?? []) {
          if (!file.relativePath || !['picture', 'vide'].includes(file.relativePath.split('/')[0]))
            throw Error('归档文件位置无效');
          const before = path.resolve(sourceData, file.relativePath),
            after = path.resolve(targetData, file.relativePath);
          if (!within(sourceData, before) || !within(targetData, after)) throw Error('归档文件越界');
          if (hash(fs.readFileSync(before)) !== hash(fs.readFileSync(after)))
            throw Error('图片或视频内容发生变化');
        }
    } finally {
      db.close();
    }
    const tasksDirectory = path.join(targetData, 'tasks');
    if (fs.existsSync(tasksDirectory))
      for (const id of fs.readdirSync(tasksDirectory))
        for (const name of ['request.json', 'result.json', 'openai-result.json']) {
          const file = path.join(tasksDirectory, id, name);
          if (fs.existsSync(file)) {
            const original = read(file),
              updated = output(original);
            if (hash(original) !== hash(updated)) atomic(file, updated);
          }
        }
    const next = structuredClone(config);
    if (cfg.directory)
      next.imageGeneration.console.directory = path.isAbsolute(cfg.directory)
        ? targetRoot
        : path.relative(harnessRoot, targetRoot);
    if (cfg.dataDirectory && path.isAbsolute(cfg.dataDirectory))
      next.imageGeneration.console.dataDirectory = targetData;
    // No policy, credential, task ID, provider UUID, quota or billing changes.
    if (hash(read(configFile)) !== hash(config)) throw Error('QQ 配置在迁移期间发生变化，拒绝覆盖');
    fs.mkdirSync(path.dirname(backupDirectory), { recursive: true });
    unlockSource();
    unlockSource = undefined;
    // Both resolved targets were checked against the workspace and backup root.
    fs.renameSync(sourceRoot, backupDirectory);
    atomic(configFile, next);
    const manifest = {
      ...summary,
      applied: true,
      tasks: rows.length,
      taskHash: hash(rows.map((r) => [r.id, hash(JSON.parse(r.data))])),
      configurationPreserved: true,
      archiveBytesPreserved: true,
    };
    atomic(path.join(targetData, 'rename-manifest.json'), manifest);
    return manifest;
  } finally {
    unlockTarget?.();
    unlockSource?.();
  }
}
