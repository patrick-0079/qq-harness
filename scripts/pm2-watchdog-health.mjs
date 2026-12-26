import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadLaunch } from './live-config.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const timeout = 7000;
const maxSampleGap = 5 * 60 * 1000;
const normal = new Set([
  'online',
  'ready',
  'connected',
  'account-ready',
  'running',
  'external',
  'not-registered',
  'disabled',
  'stopped',
  'standby',
  'unconfigured',
  'paused',
  'non-local',
]);

// PM2's regular API can launch a new daemon after a failed connection. Use the same
// RPC transport directly so this probe can only read from a daemon that already exists.
function readPm2(pm2Module, pm2Home) {
  const { DAEMON_RPC_PORT } = require(path.join(pm2Module, 'paths.js'))(pm2Home);
  const socket = require(path.join(pm2Module, 'modules/pm2-axon')).socket('req');
  const rpc = new (require(path.join(pm2Module, 'modules/pm2-axon-rpc')).Client)(socket);
  socket.set('retry timeout', 0);
  return new Promise((resolve, reject) => {
    const done = (error, entries) => {
      clearTimeout(timer);
      socket.close();
      if (error || !Array.isArray(entries)) reject(new Error('PM2 RPC unavailable'));
      else resolve(entries);
    };
    const timer = setTimeout(() => done(true), timeout);
    socket.on('error', done);
    socket.once('connect', () => rpc.call('getMonitorData', {}, done));
    socket.connect(DAEMON_RPC_PORT);
  });
}

function pm2State(entries, app) {
  const matches = entries.filter((entry) => entry.name === app.name);
  if (matches.length === 0) return 'not-registered';
  if (matches.length !== 1) return 'ownership-mismatch';
  const env = matches[0].pm2_env;
  if (
    !env ||
    typeof env.pm_exec_path !== 'string' ||
    typeof env.pm_cwd !== 'string' ||
    path.relative(app.script, env.pm_exec_path) ||
    path.relative(app.cwd, env.pm_cwd)
  )
    return 'ownership-mismatch';
  if (env.autostart === false && env.status !== 'online') return 'disabled';
  if (['online', 'stopped', 'stopping', 'launching', 'errored', 'waiting restart'].includes(env.status))
    return env.status;
  return 'unknown-status';
}

async function request(fetcher, url, { token, method, body } = {}) {
  try {
    const response = await fetcher(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body,
    });
    if (response.status === 401 || response.status === 403) return { issue: 'auth-error' };
    if (response.status === 404) return { issue: 'not-found' };
    if (!response.ok) return { issue: 'http-error' };
    try {
      return { data: await response.json() };
    } catch {
      return { issue: 'invalid-response' };
    }
  } catch (error) {
    return { issue: error?.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

function componentState({ data, issue }, kind) {
  if (issue === 'not-found') return 'disabled';
  if (issue) return issue;
  if (data?.recovery?.suspended) return 'paused';
  if (data?.phase === 'ready' && kind === 'qq') return 'standby';
  if (['running', 'external'].includes(data?.phase) && kind === 'snowluma' && data.webuiReady !== true)
    return 'not-ready';
  if (
    ['running', 'external', 'starting', 'stopped', 'stopping', 'failed', 'unconfigured'].includes(data?.phase)
  )
    return data.phase;
  return 'invalid-response';
}

async function probeAccount(fetcher, readOneBotConfig) {
  let config, url;
  try {
    config = readOneBotConfig();
    url = new URL(config.httpUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      return 'configuration-error';
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return 'non-local';
    url.pathname = url.pathname.replace(/\/$/, '') + '/get_login_info';
  } catch {
    return 'configuration-error';
  }
  const result = await request(fetcher, url, {
    token: config.httpAccessToken || config.accessToken,
    method: 'POST',
    body: '{}',
  });
  if (result.issue) return result.issue;
  const id = result.data?.data?.user_id;
  if (
    result.data?.status === 'ok' &&
    result.data.retcode === 0 &&
    (typeof id === 'number' || typeof id === 'string') &&
    /^[1-9]\d*$/.test(String(id))
  )
    return 'account-ready';
  return 'account-unavailable';
}

export async function sampleHealth({ listPm2, app, readLaunch, readOneBotConfig, fetcher = fetch }) {
  let pm2;
  try {
    pm2 = pm2State(await listPm2(), app);
  } catch {
    return { pm2: 'rpc-unavailable' };
  }
  if (pm2 !== 'online') return { pm2 };

  let launch;
  try {
    launch = readLaunch();
  } catch {
    return { pm2, http: 'configuration-error' };
  }
  const control = (route) => request(fetcher, launch.baseUrl + route, { token: launch.token });
  const health = await control('/api/health');
  if (health.data?.ok !== true) return { pm2, http: health.issue ?? 'not-ready' };

  const [status, snowluma, qq] = await Promise.all([
    control('/api/status'),
    control('/api/snowluma/status'),
    control('/api/qq-portable/status'),
  ]);
  const result = {
    pm2,
    http: 'ready',
    snowluma: componentState(snowluma, 'snowluma'),
    qq: componentState(qq, 'qq'),
  };
  const adapter = status.data?.adapter;
  if (status.issue || typeof adapter?.kind !== 'string' || typeof adapter.connected !== 'boolean')
    return { ...result, onebot: status.issue ?? 'invalid-response' };
  if (status.data.paused || result.snowluma === 'paused' || result.qq === 'paused')
    return { ...result, onebot: 'paused' };
  if (adapter.kind === 'unavailable') return { ...result, onebot: 'unavailable' };
  if (adapter.kind !== 'onebot') return { ...result, onebot: 'disabled' };
  result.onebot = adapter.connected ? 'connected' : 'disconnected';
  if (adapter.connected) result.account = await probeAccount(fetcher, readOneBotConfig);
  return result;
}

// Confirm degradation on two consecutive samples. A skipped layer has no new evidence;
// preserve its last confirmed state while dropping any unconfirmed previous sample.
export function updateHealth(previous, observed, now) {
  const health = {};
  const changes = [];
  for (const [layer, entry] of Object.entries(previous)) {
    if (typeof entry?.confirmed === 'string') health[layer] = { confirmed: entry.confirmed };
  }
  for (const [layer, current] of Object.entries(observed)) {
    const old = previous[layer];
    let confirmed = health[layer]?.confirmed;
    const repeat = old?.sample === current && now >= old.at && now - old.at <= maxSampleGap;
    if (confirmed !== current && (repeat || normal.has(current))) {
      changes.push(`${layer} ${confirmed ? `${confirmed} -> ` : ''}${current}`);
      confirmed = current;
    }
    health[layer] = { confirmed, sample: current, at: now };
  }
  return { health, changes };
}

function record(pm2Home, observed, now = Date.now()) {
  const state = path.join(pm2Home, 'watchdog-health.json');
  let previous = {};
  try {
    const saved = JSON.parse(fs.readFileSync(state, 'utf8'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) previous = saved;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  const { health, changes } = updateHealth(previous, observed, now);
  if (changes.length > 0) {
    const log = path.join(pm2Home, 'watchdog.log');
    if ((fs.statSync(log, { throwIfNoEntry: false })?.size ?? 0) >= 1024 * 1024)
      fs.renameSync(log, `${log}.previous`);
    fs.appendFileSync(log, `${new Date(now).toISOString()} PM2 watchdog health: ${changes.join(', ')}\r\n`);
  }
  const temporary = `${state}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(health) + '\n');
    fs.renameSync(temporary, state);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function main() {
  const [pm2Module, pm2Home, option] = process.argv.slice(2);
  if (!pm2Module || !pm2Home || (option !== undefined && option !== '--print'))
    throw new Error('Expected PM2 paths and an optional --print flag');
  const app = {
    name: 'qq-harness',
    cwd: root,
    script: fileURLToPath(new URL('./start-live.mjs', import.meta.url)),
  };
  let launch;
  const readLaunch = () => (launch ??= loadLaunch(root));
  const observed = await sampleHealth({
    listPm2: () => readPm2(pm2Module, pm2Home),
    app,
    readLaunch,
    readOneBotConfig: () =>
      JSON.parse(
        fs.readFileSync(path.join(readLaunch().dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''),
      ).onebot,
  });
  if (option === '--print') console.log(JSON.stringify(observed));
  else record(pm2Home, observed);
}

if (process.argv[1] && !path.relative(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch(() => {
    console.error('PM2 watchdog health probe failed.');
    process.exitCode = 1;
  });
}
