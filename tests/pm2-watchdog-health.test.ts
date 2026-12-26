import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { sampleHealth, updateHealth } from '../scripts/pm2-watchdog-health.mjs';

const app = {
  name: 'qq-harness',
  cwd: process.cwd(),
  script: path.join(process.cwd(), 'scripts', 'start-live.mjs'),
};
const routes = {
  '/api/health': { ok: true },
  '/api/status': { adapter: { kind: 'onebot', connected: true }, paused: false },
  '/api/snowluma/status': { phase: 'running', webuiReady: true },
  '/api/qq-portable/status': { phase: 'running' },
  '/get_login_info': { status: 'ok', retcode: 0, data: { user_id: 1 } },
};

function fixture(overrides: Record<string, unknown> = {}) {
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    const route = new URL(String(url)).pathname;
    const response = { ...routes, ...overrides }[route];
    if (response instanceof Error) throw response;
    return response instanceof Response ? response : Response.json(response);
  });
  const pm2Entry = {
    name: app.name,
    pm2_env: { pm_exec_path: app.script, pm_cwd: app.cwd, status: 'online' },
  };
  return {
    pm2Entry,
    options: {
      app,
      listPm2: vi.fn(async () => [pm2Entry]),
      readLaunch: () => ({ baseUrl: 'http://127.0.0.1:26501', token: 'test-token' }),
      readOneBotConfig: () => ({ httpUrl: 'http://localhost:26502', httpAccessToken: 'test-account-token' }),
      fetcher,
    },
  };
}

describe('Windows PM2 watchdog health probes', () => {
  it('distinguishes PM2, HTTP, QQ, SnowLuma, OneBot WebSocket and the local account response', async () => {
    const { options } = fixture();
    expect(await sampleHealth(options)).toEqual({
      pm2: 'online',
      http: 'ready',
      onebot: 'connected',
      account: 'account-ready',
      snowluma: 'running',
      qq: 'running',
    });
    expect(options.fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toMatchObject([
      [
        new URL('http://localhost:26502/get_login_info'),
        {
          body: '{}',
          redirect: 'error',
          headers: { authorization: 'Bearer test-account-token' },
        },
      ],
    ]);
  });

  it('keeps healthy HTTP distinct from a disconnected OneBot or an unavailable account', async () => {
    const { options } = fixture({
      '/api/status': { adapter: { kind: 'onebot', connected: false }, paused: false },
    });
    expect(await sampleHealth(options)).toMatchObject({ http: 'ready', onebot: 'disconnected' });
    expect(options.fetcher).toHaveBeenCalledTimes(4);
    const staleAccount = fixture({ '/get_login_info': { status: 'ok', retcode: 0, data: { user_id: '' } } });
    expect(await sampleHealth(staleAccount.options)).toMatchObject({
      onebot: 'connected',
      account: 'account-unavailable',
    });
    const external = fixture();
    const result = await sampleHealth({
      ...external.options,
      readOneBotConfig: () => ({ httpUrl: 'https://remote.invalid' }),
    });
    expect(result.account).toBe('non-local');
    expect(external.options.fetcher).toHaveBeenCalledTimes(4);
  });

  it('does not contact endpoints for stopped, unowned or unreachable PM2 instances', async () => {
    const { options, pm2Entry } = fixture();
    pm2Entry.pm2_env.status = 'stopped';
    expect(await sampleHealth(options)).toEqual({ pm2: 'stopped' });
    pm2Entry.pm2_env.pm_cwd = path.dirname(app.cwd);
    expect(await sampleHealth(options)).toEqual({ pm2: 'ownership-mismatch' });
    options.listPm2.mockRejectedValueOnce(new Error('missing'));
    expect(await sampleHealth(options)).toEqual({ pm2: 'rpc-unavailable' });
    expect(options.fetcher).not.toHaveBeenCalled();
  });

  it('distinguishes authentication failures and leaves manually paused components alone', async () => {
    const rejected = fixture({ '/api/health': new Response(null, { status: 401 }) });
    expect(await sampleHealth(rejected.options)).toEqual({ pm2: 'online', http: 'auth-error' });
    expect(rejected.options.fetcher).toHaveBeenCalledTimes(1);
    const paused = fixture({ '/api/qq-portable/status': { phase: 'ready', recovery: { suspended: true } } });
    expect(await sampleHealth(paused.options)).toMatchObject({ onebot: 'paused', qq: 'paused' });
    expect(paused.options.fetcher).toHaveBeenCalledTimes(4);
  });

  it('confirms repeated failures, skips gaps and reports recovery only once', () => {
    const baseline = updateHealth({}, { pm2: 'online', http: 'ready', onebot: 'connected' }, 0);
    const unhealthy = { pm2: 'online', http: 'ready', onebot: 'disconnected' };
    const transient = updateHealth(baseline.health, unhealthy, 120000);
    expect(transient.changes).toEqual([]);
    const skipped = updateHealth(transient.health, { pm2: 'stopped' }, 240000);
    const afterSkip = updateHealth(skipped.health, unhealthy, 360000);
    expect(afterSkip.changes).toEqual(['pm2 stopped -> online']);
    const afterGap = updateHealth(afterSkip.health, unhealthy, 720000);
    expect(afterGap.changes).toEqual([]);
    const failed = updateHealth(afterGap.health, unhealthy, 840000);
    expect(failed.changes).toEqual(['onebot connected -> disconnected']);
    expect(updateHealth(failed.health, unhealthy, 960000).changes).toEqual([]);
    const recovered = updateHealth(failed.health, { ...unhealthy, onebot: 'connected' }, 960000);
    expect(recovered.changes).toEqual(['onebot disconnected -> connected']);
    expect(updateHealth(recovered.health, { ...unhealthy, onebot: 'connected' }, 1080000).changes).toEqual(
      [],
    );
  });
});
