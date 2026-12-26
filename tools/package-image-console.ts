import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hashes, ownedChild } from './release-files.js';

/** Only a new, isolated acceptance build may receive an installation. */
export function copyImageRuntime(root: string, candidate: string) {
  const build = ownedChild(path.join(root, 'var/builds'), candidate);
  const source = ownedChild(root, path.join(root, 'image-console'));
  const target = path.join(build, 'image-console');
  if (!fs.existsSync(path.join(build, 'server/main.mjs'))) throw Error('请先构建验收版本');
  fs.mkdirSync(target);
  for (const name of ['package.json', 'package-lock.json']) {
    const file = ownedChild(source, path.join(source, name));
    fs.copyFileSync(file, path.join(target, name), fs.constants.COPYFILE_EXCL);
  }
  // The immutable service has prebuilt pages and production dependencies only.
  const manifest = path.join(target, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  if (typeof pkg.scripts?.start !== 'string') throw Error('图片服务缺少启动脚本');
  pkg.scripts = { start: pkg.scripts.start };
  fs.writeFileSync(manifest, JSON.stringify(pkg, null, 2) + '\n');
  // Do not include the workstation's environment, credentials, database, tests or dependencies.
  for (const name of ['src', 'public', 'dist/client']) {
    const folder = ownedChild(source, path.join(source, name));
    for (const { file } of hashes(folder)) {
      if (!/\.(?:js|css|html)$/.test(file)) continue;
      if (
        name === 'dist/client' &&
        !/^(?:(?:index|generate|balance|settings)\.html|(?:app|navigation|generate|balance|settings|shared-[A-Z0-9]{8})\.js)$/.test(
          file,
        )
      )
        continue;
      const destination = path.join(target, name, file);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(path.join(folder, file), destination, fs.constants.COPYFILE_EXCL);
    }
  }
  return target;
}

export function packageImageConsole(root: string, candidate: string) {
  const cwd = copyImageRuntime(root, candidate);
  const options = { cwd, windowsHide: true, stdio: 'inherit' as const };
  const args = [
    'ci',
    '--omit=dev',
    '--ignore-scripts',
    '--no-bin-links',
    '--prefer-offline',
    '--no-audit',
    '--no-fund',
  ];
  if (process.platform === 'win32') {
    const cli =
      process.env.npm_execpath ||
      path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    execFileSync(process.execPath, [cli, ...args], options);
  } else execFileSync('npm', args, options);
  // Resolve native modules in the packaged service before Playwright starts.
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "await import('./src/server.js'); await import('sharp'); await import('undici');",
    ],
    options,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (!process.env.HARNESS_BUILD_DIR) throw Error('请通过版本验收工具生成图片服务构建');
  packageImageConsole(fileURLToPath(new URL('../', import.meta.url)), process.env.HARNESS_BUILD_DIR);
}
