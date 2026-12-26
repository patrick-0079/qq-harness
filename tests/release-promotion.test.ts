import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { writeJsonAtomic } from '@qq-harness/files';
import { promoteRelease, restoreRelease, checkCandidate } from '../tools/promote-release.js';
import { hashes, sourceFingerprint, requiredChecks, sha } from '../tools/release-files.js';
import { acquireDataLock } from '../apps/server/src/lock.js';
import { copyImageRuntime } from '../tools/package-image-console.js';
import { consolePaths } from '../plugins/image-generation/src/console.js';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    const full = fs.realpathSync(root);
    if (
      path.dirname(full) !== fs.realpathSync(os.tmpdir()) ||
      !path.basename(full).startsWith('harness-release-')
    )
      throw new Error('清理越界');
    fs.rmSync(full, { recursive: true, force: true });
  }
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-release-'));
  roots.push(root);
  const data = path.join(root, 'var/production'),
    candidate = path.join(root, 'var/builds/candidate');
  fs.mkdirSync(data, { recursive: true });
  for (const [file, text] of Object.entries({
    'server/main.mjs': 'export const fixture=true;',
    'console/index.html': '<p>已验收</p>',
    'image-console/src/server.js': 'export const fixture=true;',
    'image-console/dist/client/generate.html': 'fixture',
    'image-console/dist/client/settings.html': 'fixture',
    'image-console/dist/client/balance.html': 'fixture',
    'image-console/dist/client/app.js': 'fixture',
    'image-console/dist/client/generate.js': 'fixture',
    'image-console/dist/client/settings.js': 'fixture',
    'image-console/dist/client/balance.js': 'fixture',
    'image-console/dist/client/navigation.js': 'fixture',
    'image-console/dist/client/index.html': '<p>Image Console</p>',
    'image-console/package.json': '{}',
    'image-console/package-lock.json': '{}',
    'image-console/node_modules/sharp/package.json': '{}',
    'image-console/node_modules/undici/package.json': '{}',
  })) {
    const target = path.join(candidate, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  const bytes = JSON.stringify({
    port: 3310,
    concurrency: 2,
    token: '',
    snowlumaDirectory: path.join(root, 'external-snow'),
    custom: '保留字段',
  });
  fs.writeFileSync(path.join(data, 'launch.json'), bytes);
  const seal = () =>
    writeJsonAtomic(path.join(candidate, 'verification.json'), {
      version: 1,
      status: 'passed',
      checks: Object.fromEntries(requiredChecks.map((name) => [name, { exitCode: 0 }])),
      files: hashes(candidate, ['verification.json']),
      sourceSha: sourceFingerprint(root),
    });
  seal();
  return { root, data, candidate, bytes, seal };
}
test('代码与扩展目录原子切换并一起回滚；已改动的扩展在只读预览阶段拒绝', () => {
  const f = fixture(),
    extensions = path.join(f.root, 'var/extension-releases/accepted');
  fs.mkdirSync(extensions, { recursive: true });
  fs.writeFileSync(path.join(extensions, 'entry.mjs'), 'fixture');
  writeJsonAtomic(path.join(extensions, 'installed-catalog.json'), {
    version: 1,
    codeHashes: [{ file: 'entry.mjs', sha256: sha('fixture') }],
  });
  expect(promoteRelease(f.root, f.candidate, false, extensions)).toMatchObject({
    applied: false,
    extensionDirectory: extensions,
  });
  const changed = promoteRelease(f.root, f.candidate, true, extensions) as { backup: string };
  expect(JSON.parse(fs.readFileSync(path.join(f.data, 'launch.json'), 'utf8')).extensionDirectory).toBe(
    extensions,
  );
  restoreRelease(f.root, changed.backup, true);
  expect(fs.readFileSync(path.join(f.data, 'launch.json'), 'utf8')).toBe(f.bytes);
  fs.writeFileSync(path.join(extensions, 'entry.mjs'), 'modified');
  expect(() => promoteRelease(f.root, f.candidate, false, extensions)).toThrow('扩展代码');
});
test('正式版本切换先预览，锁定停机数据、保留启动配置，回滚恢复字节，不改构建目录', () => {
  const f = fixture();
  expect(promoteRelease(f.root, f.candidate)).toMatchObject({ applied: false });
  expect(fs.existsSync(path.join(f.root, 'var/releases'))).toBe(false);
  const unlock = acquireDataLock(f.data);
  try {
    expect(() => promoteRelease(f.root, f.candidate, true)).toThrow('已有');
  } finally {
    unlock();
  }
  const applied = promoteRelease(f.root, f.candidate, true) as {
    applied: true;
    release: string;
    backup: string;
  };
  expect(applied.applied).toBe(true);
  expect(fs.readFileSync(path.join(applied.release, 'server/main.mjs'), 'utf8')).toContain('fixture');
  expect(
    fs.readFileSync(path.join(applied.release, 'image-console/dist/client/index.html'), 'utf8'),
  ).toContain('Image Console');
  expect(JSON.parse(fs.readFileSync(path.join(f.data, 'launch.json'), 'utf8'))).toMatchObject({
    token: '',
    custom: '保留字段',
    releaseDirectory: applied.release,
  });
  expect(restoreRelease(f.root, applied.backup)).toMatchObject({ restored: false });
  restoreRelease(f.root, applied.backup, true);
  expect(fs.readFileSync(path.join(f.data, 'launch.json'), 'utf8')).toBe(f.bytes);
  expect(fs.existsSync(f.candidate)).toBe(true);
});

test('图片服务仅复制运行文件，拒绝覆盖已有目录或向发布目录写入', () => {
  const f = fixture(),
    source = path.join(f.root, 'image-console');
  for (const file of [
    'src/server.js',
    'dist/client/app.js',
    'dist/client/shared-J3NF2ZZ3.js',
    'dist/client/index.html',
    'dist/client/unrelated.js',
    'client/source.tsx',
    'public/style.css',
    'package.json',
    'package-lock.json',
    'src/.env',
    '.env',
    'data/config.json',
    'node_modules/pkg/index.js',
    'test/smoke.js',
  ]) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(
      path.join(source, file),
      file === 'package.json'
        ? JSON.stringify({
            scripts: {
              start: 'node src/server.js',
              prestart: 'npm run build',
              build: 'node scripts/build-client.mjs',
            },
          })
        : file,
    );
  }
  const target = path.join(f.root, 'var/builds/new');
  fs.mkdirSync(path.join(target, 'server'), { recursive: true });
  fs.writeFileSync(path.join(target, 'server/main.mjs'), '');
  const packed = copyImageRuntime(f.root, target);
  expect(JSON.parse(fs.readFileSync(path.join(packed, 'package.json'), 'utf8')).scripts).toEqual({
    start: 'node src/server.js',
  });
  expect(hashes(packed).map((row) => row.file)).toEqual([
    'dist/client/app.js',
    'dist/client/index.html',
    'dist/client/shared-J3NF2ZZ3.js',
    'package-lock.json',
    'package.json',
    'public/style.css',
    'src/server.js',
  ]);
  expect(() => copyImageRuntime(f.root, target)).toThrow();
  expect(() => copyImageRuntime(f.root, path.join(f.root, 'var/releases/fake'))).toThrow('目录');
});

test('图片服务随验收版本选择代码，数据、外部服务和演示目录保持隔离', () => {
  const f = fixture(),
    packaged = path.join(f.candidate, 'image-console');
  const config = { directory: '', dataDirectory: '', port: 3328, autoStart: true };
  const options = { releaseDirectory: f.candidate };
  const dataDirectory = path.join(f.root, 'image-console/data');
  expect(consolePaths(f.root, f.data, config, options)).toEqual({ directory: packaged, dataDirectory });
  expect(consolePaths(f.root, f.data, config, { releaseDirectory: path.join(f.root, 'old') })).toEqual({
    directory: path.join(f.root, 'image-console'),
    dataDirectory,
  });
  expect(
    consolePaths(f.root, f.data, { ...config, directory: 'standalone', dataDirectory: 'persist' }, options),
  ).toEqual({
    directory: path.join(f.root, 'standalone'),
    dataDirectory: path.join(f.root, 'standalone/persist'),
  });
  expect(consolePaths(f.root, f.data, { ...config, dataDirectory: f.data }, options).dataDirectory).toBe(
    f.data,
  );
  expect(consolePaths(f.root, f.data, config, { ...options, demo: true }).dataDirectory).toBe(
    path.join(f.data, 'image-generation/mock-console'),
  );
});

test('验收后图片代码被修改或重新封存的候选缺少图片依赖，都不能上线', () => {
  const f = fixture();
  fs.appendFileSync(path.join(f.candidate, 'image-console/src/server.js'), 'changed');
  expect(() => checkCandidate(f.root, f.candidate)).toThrow('构建文件');
  fs.unlinkSync(path.join(f.candidate, 'image-console/node_modules/sharp/package.json'));
  f.seal();
  expect(() => checkCandidate(f.root, f.candidate)).toThrow('缺少运行文件');
});
test('拒绝未验收、构建变动、源码变动和外部版本；回滚不覆盖切换后修改的配置', () => {
  const f = fixture(),
    verification = path.join(f.candidate, 'verification.json'),
    original = fs.readFileSync(verification, 'utf8');
  fs.writeFileSync(verification, JSON.stringify({ version: 1, status: 'pending' }));
  expect(() => checkCandidate(f.root, f.candidate)).toThrow('验收');
  fs.writeFileSync(verification, original);
  fs.writeFileSync(path.join(f.candidate, 'console/index.html'), '已改动');
  expect(() => checkCandidate(f.root, f.candidate)).toThrow('构建文件');
  f.seal();
  fs.mkdirSync(path.join(f.root, 'apps'));
  fs.writeFileSync(path.join(f.root, 'apps/a.ts'), '变更');
  expect(() => checkCandidate(f.root, f.candidate)).toThrow('源码');
  f.seal();
  expect(() => checkCandidate(f.root, f.root)).toThrow('目录');
  const applied = promoteRelease(f.root, f.candidate, true) as { backup: string };
  const file = path.join(f.data, 'launch.json'),
    launch = JSON.parse(fs.readFileSync(file, 'utf8'));
  writeJsonAtomic(file, { ...launch, port: 3320 });
  expect(() => restoreRelease(f.root, applied.backup, true)).toThrow('已修改');
});
