import { build } from 'esbuild';
import { mkdir, readdir, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';

const root = fileURLToPath(new URL('../', import.meta.url));
const pages = {
  app: 'Image Console · 图片生成任务管理',
  generate: '生图工作台 · Image Console',
  settings: '运行设置 · Image Console',
  balance: '渠道余额 · Image Console',
};
const names = Object.keys(pages);
const common = { absWorkingDir: root, bundle: true, format: 'esm', jsx: 'automatic', logLevel: 'warning' };

export async function buildClient() {
  const outdir = path.join(root, 'dist/client');
  await mkdir(outdir, { recursive: true });
  const entries = Object.fromEntries(names.map((name) => [name, 'page:' + name]));
  const browser = await build({
    ...common,
    entryPoints: { ...entries, navigation: 'client/navigation.tsx' },
    platform: 'browser',
    target: 'es2022',
    splitting: true,
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
    outdir,
    chunkNames: 'shared-[hash]',
    write: false,
    metafile: true,
    plugins: [
      {
        name: 'image-console-pages',
        setup(builder) {
          builder.onResolve({ filter: /^page:/ }, ({ path }) => ({ path: path.slice(5), namespace: 'page' }));
          builder.onLoad({ filter: /.*/, namespace: 'page' }, ({ path }) => ({
            resolveDir: root,
            loader: 'tsx',
            contents: `import {hydrateRoot} from 'react-dom/client';
import Page from './client/${path}.tsx';
hydrateRoot(document.getElementById('root'), <Page />);`,
          }));
        },
      },
    ],
  });
  // Render the same empty screens at build time. Never contact a service or read local settings here.
  const shell = path.join(root, 'dist', '.prerender-' + process.pid + '.mjs');
  await build({
    ...common,
    platform: 'node',
    packages: 'external',
    outfile: shell,
    stdin: {
      resolveDir: root,
      contents: names.map((name) => `export {default as ${name}} from './client/${name}.tsx';`).join('\n'),
    },
  });
  try {
    const components = await import(pathToFileURL(shell).href + '?' + Date.now());
    const assets = new Map(browser.outputFiles.map((file) => [path.basename(file.path), file.contents]));
    const outputs = new Map(
      Object.entries(browser.metafile.outputs).map(([file, info]) => [path.basename(file), info]),
    );
    for (const [name, title] of Object.entries(pages)) {
      // Start fetching the shared runtime with the HTML. Never preload a different workspace.
      const preload = outputs
        .get(name + '.js')
        .imports.filter((item) => item.kind === 'import-statement' && !item.external)
        .map((item) => `<link rel="modulepreload" href="/${path.basename(item.path)}">`)
        .join('\n');
      const html = renderToString(createElement(components[name]));
      const extra =
        name === 'balance' || name === 'generate' ? `<link rel="stylesheet" href="/${name}.css">` : '';
      assets.set(
        (name === 'app' ? 'index' : name) + '.html',
        `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light"><title>${title}</title>
<link rel="stylesheet" href="/style.css">${extra}
${preload}
<script type="module" src="/${name}.js"></script>
</head><body><div id="root">${html}</div></body></html>`,
      );
    }
    for (const [name, data] of assets) await writeFile(path.join(outdir, name), data);
    for (const file of await readdir(outdir)) {
      if (/^shared-[A-Z0-9]{8}\.js$/.test(file) && !assets.has(file)) await unlink(path.join(outdir, file));
    }
    console.log('已生成 Image Console React 页面', names.length, '个');
  } finally {
    await unlink(shell);
  }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url)
  await buildClient();
