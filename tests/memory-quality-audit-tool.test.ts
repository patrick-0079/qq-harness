import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { openSqliteStorage } from '../plugins/storage-sqlite/src/index.js';

test('离线质量隔离保留正文修订，报告可恢复，修订冲突拒绝覆盖', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-audit-cli-'));
  const root = fileURLToPath(new URL('../', import.meta.url));
  const output = path.join(dir, 'audit.json');
  let store = openSqliteStorage(path.join(dir, 'harness.sqlite'));
  const id = crypto.randomUUID();
  const initial = { id, scope: 'chat' as const, tier: 'long' as const, chatKey: 'group:1', personId: null,
    key: 'unknown-source', text: '需要重新核验的历史结论', visibility: 'chat_only' as const, sensitive: false,
    confidence: 0.8, importance: 0.5, pinned: false, sources: [], origin: 'migration' as const,
    status: 'active' as const, revision: 1, createdAt: 1, updatedAt: 1, lastConfirmedAt: 1, expiresAt: null };
  store.memory.saveRecord(initial, 0);
  store.close();
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'tools/audit-memory-quality.ts',
    `--data=${dir}`, `--out=${output}`, ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
  expect(run().status).toBe(0);
  const preview = JSON.parse(fs.readFileSync(output, 'utf8'));
  expect(preview.findings[0].reasons).toContain('missing-provenance');
  expect(fs.readFileSync(output, 'utf8')).not.toContain(initial.text);
  expect(run('--apply').status).not.toBe(0);
  expect(run('--apply', '--offline').status).toBe(0);
  const restoreReport = path.join(dir, 'quarantine.json');
  fs.copyFileSync(output, restoreReport);
  const firstBackup = JSON.parse(fs.readFileSync(output, 'utf8')).backup;
  const original = fs.readFileSync(firstBackup, 'utf8');
  expect(JSON.parse(original).records[0].revision).toBe(1);
  store = openSqliteStorage(path.join(dir, 'harness.sqlite'));
  expect(store.memory.record(id)?.qualityReview?.status).toBe('quarantined');
  expect(store.memory.record(id)?.text).toBe(initial.text);
  expect(store.memory.history(id)).toHaveLength(2);
  store.close();
  expect(run(`--restore=${restoreReport}`, '--offline').status).toBe(0);
  const secondBackup = JSON.parse(fs.readFileSync(output, 'utf8')).backup;
  expect(secondBackup).not.toBe(firstBackup);
  expect(JSON.parse(fs.readFileSync(secondBackup, 'utf8')).records[0].revision).toBe(2);
  expect(fs.readFileSync(firstBackup, 'utf8')).toBe(original);
  store = openSqliteStorage(path.join(dir, 'harness.sqlite'));
  expect(store.memory.record(id)?.qualityReview?.status).toBe('approved');
  expect(store.memory.history(id)).toHaveLength(3);
  store.close();
  expect(run(`--restore=${restoreReport}`, '--offline').status).not.toBe(0);
  expect(fs.readdirSync(dir).filter((name) => name.endsWith('.backup.json'))).toHaveLength(2);
  // Only this freshly created fixture directory is removed.
  const resolved = fs.realpathSync(dir);
  if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !path.basename(resolved).startsWith('memory-audit-cli-'))
    throw Error('测试目录越界');
  fs.rmSync(resolved, { recursive: true, force: true });
});
