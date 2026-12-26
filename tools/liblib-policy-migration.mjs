import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Store, lockDirectory } from '../image-console/src/store.js';
import { defaults } from '../image-console/src/config.js';
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const atomic = (file, value) => {
  const temp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2));
  fs.renameSync(temp, file);
};

/** Offline consumer-owned migration: Console itself never reads QQ configuration. */
export function migrateConsoleOwnership({ harnessDataDir, consoleDataDir, backupDirectory, apply = false }) {
  const file = path.join(harnessDataDir, 'config.json'),
    cfg = read(file);
  const inspect = new DatabaseSync(path.join(consoleDataDir, 'liblib.sqlite'), { readOnly: true });
  let legacy;
  try {
    const row = inspect.prepare("SELECT value FROM metadata WHERE key='qqharness'").get();
    legacy = row ? JSON.parse(row.value) : null;
  } finally {
    inspect.close();
  }
  const report = {
    applied: false,
    needed: Boolean(legacy) || (cfg.imageGeneration?.policyVersion ?? 0) < 2,
    migratedTasks: 0,
    overrides: Object.keys(legacy?.chatQuotas ?? {}).length,
  };
  if (!apply || !report.needed) return report;
  if (read(path.join(harnessDataDir, 'harness.lock')).pid !== process.pid)
    throw Error('须由持有 QQ 数据锁的离线工具调用');
  if (
    !backupDirectory ||
    path.resolve(backupDirectory).startsWith(path.resolve(consoleDataDir) + path.sep) ||
    path.resolve(backupDirectory) === path.resolve(consoleDataDir)
  )
    throw Error('备份必须位于独立目录');
  const unlock = lockDirectory(consoleDataDir);
  let store;
  try {
    fs.mkdirSync(backupDirectory, { recursive: true });
    fs.copyFileSync(file, path.join(backupDirectory, 'harness-config.json'));
    fs.cpSync(consoleDataDir, path.join(backupDirectory, 'console'), {
      recursive: true,
      dereference: false,
      filter: (source) => {
        if (fs.lstatSync(source).isSymbolicLink()) throw Error('备份不跟随符号链接');
        return path.basename(source) !== 'console.lock';
      },
    });
    store = new Store(consoleDataDir, defaults);
    const previous = cfg.imageGeneration ?? {};
    cfg.imageGeneration = { ...previous, policyVersion: 2 };
    if (legacy) {
      for (const key of ['enabled', 'quota', 'chatQuota', 'agentPrompts'])
        if (Object.hasOwn(legacy, key)) cfg.imageGeneration[key] = legacy[key];
      for (const [key, value] of Object.entries(legacy.chatQuotas ?? {})) {
        const profile = cfg.profiles[key] ?? structuredClone(cfg.defaults);
        profile.imageGeneration = { ...profile.imageGeneration, quota: value };
        cfg.profiles[key] = profile;
      }
    }
    // Keep supplier credentials exclusively in Console, including on older host configurations.
    for (const key of [
      'accessKey',
      'secretKey',
      'aspect',
      'textModel',
      'imageModel',
      'promptInjection',
      'timeoutMs',
      'concurrency',
    ])
      delete cfg.imageGeneration[key];
    store.transaction(() => {
      if (!store.getMeta('generation') && legacy) {
        const policy = Object.fromEntries(
          ['textModel', 'imageModel', 'promptInjection']
            .filter((key) => Object.hasOwn(legacy, key))
            .map((key) => [key, legacy[key]]),
        );
        store.setMeta('generation', policy);
      }
      for (const task of store.tasks(undefined, { includeArchived: true })) {
        if (task.origin?.clientId !== 'qqharness') continue;
        const scope = task.origin.scope ?? task.origin.chatKey,
          instanceId = task.origin.instanceId;
        task.origin.scope = scope;
        task.origin.correlationId ??= task.origin.runId ?? '';
        delete task.origin.chatKey;
        delete task.origin.runId;
        task.tags = [...new Set([...(task.tags ?? []), 'qqharness', scope])];
        const global = cfg.imageGeneration.quota,
          local = cfg.profiles[scope]?.imageGeneration?.quota ?? cfg.imageGeneration.chatQuota;
        task.integration.limits = [
          ...(global ? [{ key: 'qqharness:' + instanceId, label: '全局', ...global }] : []),
          ...(local ? [{ key: 'qqharness:' + instanceId + ':' + scope, label: '会话', ...local }] : []),
        ];
        store.saveTask(task);
        report.migratedTasks++;
      }
      store.db
        .prepare(
          "DELETE FROM metadata WHERE key IN ('qqharness','qqharnessConfigured','qqharnessHosts','qqharnessMigration')",
        )
        .run();
      store.db.exec('DROP INDEX IF EXISTS tasks_origin_request');
      // If a disk write fails, the transaction retains all old metadata for a safe retry.
      atomic(file, cfg);
    });
    report.applied = true;
    return report;
  } finally {
    store?.close();
    unlock();
  }
}
