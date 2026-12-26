// Run with node --import tsx tools/benchmark-console.mjs <var/builds/name> [iterations].
// Cold browser contexts against an already running demo process. Never open the caller's data directory.
import { fileURLToPath } from 'node:url';
import { ownedChild } from './release-files.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from '@playwright/test';
import { openSqliteStorage } from '../plugins/storage-sqlite/src/index.ts';
const root = fileURLToPath(new URL('../', import.meta.url));
const builds = path.resolve(root, 'var/builds');
const release = ownedChild(builds, path.resolve(root, process.argv[2] ?? ''));
assert.ok(
  path.dirname(release) === builds &&
    fs.existsSync(ownedChild(release, path.join(release, 'server/main.mjs'))),
  '请传入 var/builds 下构建好的候选目录',
);
const iterations = Number(process.argv[3] ?? 5);
assert.ok(Number.isInteger(iterations) && iterations > 0 && iterations <= 50, '重复次数应为 1 至 50');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qqh-perf-'));
const data = path.join(directory, 'data'),
  dbPath = path.join(data, 'harness.sqlite');
const port = 3347;
let server, browser;
const runs = 3000;
try {
  const { close } = openSqliteStorage(dbPath);
  close();
  const db = new DatabaseSync(dbPath);
  try {
    const insert = db.prepare(
      'INSERT INTO runs(id,chat_key,started_at,ended_at,status,payload) VALUES(?,?,?,?,?,?)',
    );
    const add = db.prepare(
      'INSERT INTO messages(chat_key,source_id,self,read,timestamp,payload) VALUES(?,?,0,1,?,?)',
    );
    db.exec('BEGIN');
    const body = 'x'.repeat(8192);
    for (let i = 0; i < runs; i++) {
      const id = 'case-' + i,
        chatKey = 'group:' + (10001 + (i % 300)),
        startedAt = 1700000000000 + i,
        endedAt = startedAt + 1;
      insert.run(
        id,
        chatKey,
        startedAt,
        endedAt,
        'completed',
        JSON.stringify({
          id,
          chatKey,
          startedAt,
          endedAt,
          status: 'completed',
          sent: 1,
          trace: [{ type: 'mock', text: body, timestamp: startedAt }],
          usage: { input: 25, output: 5 },
        }),
      );
      if (i < 300)
        add.run(
          chatKey,
          id,
          startedAt,
          JSON.stringify({
            chatKey,
            id,
            senderId: '10002',
            senderName: 'sample',
            text: '—',
            timestamp: startedAt,
            atMe: false,
          }),
        );
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('HARNESS_')));
  Object.assign(env, {
    HARNESS_DATA_DIR: data,
    HARNESS_RELEASE_DIR: release,
    HARNESS_V2_EXTENSION_ROOT: path.join(directory, 'extensions'),
  });
  server = fork(path.join(release, 'server/main.mjs'), ['--demo', '--port=' + port], {
    env,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    execArgv: [],
  });
  await Promise.race([
    once(server, 'message'),
    once(server, 'exit').then(([code]) => {
      throw Error('test server stopped ' + code);
    }),
    delay(30000, undefined, { ref: false }).then(() => {
      throw Error('startup timeout');
    }),
  ]);
  const base = 'http://127.0.0.1:' + port;
  const st = await fetch(base + '/api/status').then((r) => r.json());
  assert.ok(st.demo);

  const channel =
    process.env.HARNESS_BROWSER ??
    (fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe') ? 'msedge' : 'chromium');
  browser = await chromium.launch({ channel, headless: true });
  console.log(JSON.stringify({ channel, version: browser.version(), iterations, runs, chatCount: 300 }));
  for (const [view, url, ready] of [
    ['overview', '/', '.page tbody tr'],
    ['chats', '/chats?chat=group%3A10001&tab=messages', '.directory-row'],
  ]) {
    const samples = [];
    for (let i = 0; i < iterations; i++) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
      const logs = [];
      page.on('pageerror', (e) => logs.push(e.message.slice(0, 100)));
      await page.addInitScript((selector) => {
        performance.setResourceTimingBufferSize(5000);
        const times = { maxTask: 0, disconnected: false };
        window.sample = times;
        const perf = new PerformanceObserver((entries) => {
          for (const e of entries.getEntries()) times.maxTask = Math.max(times.maxTask, e.duration);
        });
        perf.observe({ type: 'longtask', buffered: true });
        new MutationObserver(() => {
          if (document.querySelector('.metrics .metric-word')?.textContent === '未连接')
            times.disconnected = true;
          if (times.ready === undefined && document.querySelector(selector))
            times.ready = Math.round(performance.now());
        }).observe(document, { childList: true, subtree: true, characterData: true });
      }, ready);
      await page.goto(base + url, { waitUntil: 'commit' });
      await page.waitForSelector(ready, { timeout: 24000 });
      // Include initial background queries, excluding the long-lived stream and browser cache effects.
      await page.waitForTimeout(1200);
      const result = await page.evaluate(() => {
        const res = performance
          .getEntriesByType('resource')
          .filter((e) => new URL(e.name).origin === location.origin);
        const api = res.filter((e) => e.name.includes('/api/'));
        const scripts = res.filter((e) => e.name.endsWith('.js'));
        const bytes = (entries) => entries.reduce((n, e) => n + e.decodedBodySize, 0);
        return {
          ...window.sample,
          apiCalls: api.length,
          apiBytes: bytes(api),
          jsBytes: bytes(scripts),
          scripts: scripts.length,
          plugins: api.filter((e) => e.name.endsWith('/api/plugins')).length,
          allHistory: api.filter((e) => e.name.endsWith('/api/archives')).length,
          rowCalls: api.filter((e) => e.name.includes('/api/ui/contributions?page=chatmanage')).length,
          rows: document.querySelectorAll('.directory-row').length,
        };
      });
      assert.deepEqual(logs, []);
      assert.ok(result.ready > 0);
      if (view === 'chats') assert.equal(result.rows, 300);
      samples.push(result);
      await page.close();
    }
    const median = (key) => {
      const list = samples.map((r) => r[key]).sort((x, y) => x - y);
      const middle = Math.floor(list.length / 2);
      return list.length % 2 ? list[middle] : (list[middle] + list[middle - 1]) / 2;
    };
    const keys = Object.keys(samples[0]).filter((key) => typeof samples[0][key] === 'number');
    console.log(
      JSON.stringify({
        view,
        p50: Object.fromEntries(keys.map((k) => [k, median(k)])),
        flashes: samples.filter((r) => r.disconnected).length,
        readyMs: samples.map((r) => r.ready),
      }),
    );
  }
} finally {
  await browser?.close();
  if (server && server.exitCode === null && server.connected) {
    const exited = once(server, 'exit');
    server.send('shutdown');
    await Promise.race([exited, delay(15000, undefined, { ref: false })]);
  }
  if (server?.exitCode === null && server?.signalCode === null) {
    server.kill();
    await once(server, 'exit');
  }
  const tmp = fs.realpathSync(directory);
  assert.ok(path.dirname(tmp) === fs.realpathSync(os.tmpdir()) && path.basename(tmp).startsWith('qqh-perf-'));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
