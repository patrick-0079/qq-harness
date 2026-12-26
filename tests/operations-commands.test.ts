import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import {
  adapterService,
  configService,
  conversationService,
  modelService,
  systemControlService,
} from '@qq-harness/domain';
import { createApplication } from '../apps/server/src/app.js';

const network = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock('@qq-harness/files', async (original) => ({ ...(await original<object>()), publicFetch: network }));
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  network.mockReset();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
async function fixture(credentials = {}, extraConfig: Record<string, unknown> = {}) {
  const app = await createApplication({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ops-commands-')),
    v2Managers: false,
    extensionHotReload: false,
    allowedChats: ['private:11111'],
    initialConfig: {
      acceptAllSessions: false,
      send: { minIntervalMs: 0, dedupeMs: 0, perMinute: 100, perHour: 1000 },
      ...extraConfig,
      operations: { privateEnabled: true, allowedIds: ['11111'], ...credentials },
    },
  });
  cleanup.push(app.stop);
  const sent = app.runtime.use(adapterService).sent!,
    control = app.runtime.use(systemControlService);
  const model = vi.spyOn(app.runtime.use(modelService), 'complete');
  const command = async (text: string) => {
    const before = sent.length;
    await app.runtime.use(conversationService).ingest({
      id: randomUUID(),
      chatKey: 'private:11111',
      senderId: '11111',
      senderName: '测试',
      text,
      atMe: false,
      timestamp: Date.now(),
    });
    expect(sent).toHaveLength(before + 1);
    expect(model).not.toHaveBeenCalled();
    return sent.at(-1)!.text;
  };
  return { ...app, sent, control, command };
}

test('全部只读运维命令、大小写、帮助和错误参数均走运维回执，不调用模型', async () => {
  const f = await fixture();
  for (const [input, expected] of [
    ['/ctrl 状态', '系统：在线'],
    ['/CTRL STATUS', 'OneBot：'],
    ['/ctrl 诊断', '失败插件：无'],
    ['/ctrl 系统', 'CPU：'],
    ['/ctrl SYSTEM', '后端内存：'],
    ['/ctrl 用量', '今日：'],
    ['/ctrl USAGE', '近七天：'],
    ['/ctrl 余额', '尚未配置渠道凭据'],
    ['/ctrl BALANCE GO', '尚未配置渠道凭据'],
    ['/ctrl 余额 全部', '尚未配置渠道凭据'],
    ['/ctrl 余额 智谱', '尚未配置渠道凭据'],
    ['/ctrl 余额 小米', '尚未配置渠道凭据'],
    ['/ctrl 余额 deepseek', '尚未配置渠道凭据'],
    ['/ctrl 余额 commandcode', '尚未配置渠道凭据'],
    ['/ctrl BALANCE COMMONDCODE', '尚未配置渠道凭据'],
    ['/ctrl 余额 command-code', '尚未配置渠道凭据'],
    ['/ctrl 余额 cc', '尚未配置渠道凭据'],
    ['/ctrl 余额 invalid', '未知渠道'],
    ['/ctrl', '运维指令：'],
    ['／ctrl 帮助', '运维指令：'],
    ['/ctrl help', '运维指令：'],
    ['/ctrl 未知命令', '运维指令：'],
    ['/ctrl 上线 多余参数', '运维指令：'],
    ['/ctrl 余额 go extra', '运维指令：'],
  ])
    expect(await f.command(input!)).toContain(expected);
  expect(network).not.toHaveBeenCalled();
  expect(f.control.get().state).toBe('online');
});

function commandCodeResponse(input: RequestInfo | URL) {
  const url = new URL(String(input));
  if (url.pathname === '/alpha/whoami') return Response.json({ org: { id: 'fixture-org' } });
  if (url.pathname === '/alpha/billing/credits')
    return Response.json({
      credits: { monthlyCredits: 60, purchasedCredits: 2, freeCredits: 0 },
      windowLimits: { fiveHour: { used: 0.5, cap: 14 }, weekly: { used: 0.5, cap: 35 } },
    });
  return Response.json({ data: null });
}

test('Command Code 复用受信模型渠道凭据，API和私聊别名共享缓存且不把密钥复制到运维配置', async () => {
  network.mockImplementation(async (input) => commandCodeResponse(input));
  const token = 'fixture-shared-command-code-secret';
  const f = await fixture(
    {},
    {
      providers: [
        {
          id: 'commondcode',
          name: 'Command Code',
          baseUrl: 'https://api.commandcode.ai/v1',
          apiKey: token,
        },
      ],
    },
  );
  const response = await f.app.request('/api/operations/balances', {
    method: 'POST',
    body: JSON.stringify({ channel: 'commandcode' }),
  });
  expect(response.status).toBe(200);
  const available = await (await f.app.request('/api/operations/balance-channels')).json();
  expect(available).toEqual({ channels: ['commandcode'] });
  expect(JSON.stringify(available)).not.toContain(token);
  const body = await response.json();
  expect(body.items).toEqual([expect.objectContaining({ channel: 'commandcode', status: 'ok' })]);
  expect(body.items[0].lines).toEqual(['5 小时：剩余 96.4%', '周：剩余 98.6%', '月：未知']);
  expect(JSON.stringify(body)).not.toContain(token);
  const callCount = network.mock.calls.length;
  expect(callCount).toBeGreaterThanOrEqual(2);
  for (const [url, init] of network.mock.calls) {
    expect(new URL(String(url)).origin).toBe('https://api.commandcode.ai');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`);
  }
  const receipt = await f.command('/ctrl 余额 commondcode');
  expect(receipt).toContain('commandcode（ok）');
  expect(receipt).toContain('5 小时：剩余 96.4% · 重置 未知\n周：剩余 98.6% · 重置 未知\n月：未知 · 重置 未知');
  expect(receipt).not.toMatch(/USD|credits|tokens/);
  expect(await f.command('/ctrl balance COMMANDCODE')).toContain('commandcode（ok）');
  expect(network).toHaveBeenCalledTimes(callCount);
  expect(f.runtime.use(configService).get().operations.commandCodeKey).toBe('');
  for (const endpoint of ['/api/config', '/api/operations/settings', '/api/operations/logs'])
    expect(await (await f.app.request(endpoint)).text()).not.toContain(token);
});

test('显式 Command Code 凭据优先且更改后不沿用旧账户缓存，接口错误不会泄露任何凭据', async () => {
  network.mockImplementation(async (input) => commandCodeResponse(input));
  const fallback = 'fixture-provider-command-code-secret',
    explicit = 'fixture-explicit-command-code-secret';
  const f = await fixture(
    { commandCodeKey: explicit },
    {
      providers: [
        {
          id: 'commandcode',
          name: 'Command Code',
          baseUrl: 'https://api.commandcode.ai/v1',
          apiKey: fallback,
        },
      ],
    },
  );
  expect(await f.command('/ctrl 余额 commandcode')).toContain('commandcode（ok）');
  expect(
    network.mock.calls.every(
      ([, init]) => new Headers(init?.headers).get('authorization') === `Bearer ${explicit}`,
    ),
  ).toBe(true);
  f.runtime.use(configService).patch({ operations: { commandCodeKey: '' } });
  const previous = network.mock.calls.length;
  expect(await f.command('/ctrl 余额 commondcode')).toContain('commandcode（ok）');
  expect(
    network.mock.calls
      .slice(previous)
      .every(([, init]) => new Headers(init?.headers).get('authorization') === `Bearer ${fallback}`),
  ).toBe(true);
  expect(network.mock.calls.length).toBeGreaterThan(previous);
  f.runtime.use(configService).patch({ operations: { commandCodeKey: 'fixture-new-command-code-secret' } });
  network.mockImplementation(async () => {
    throw new TypeError(`${explicit} ${fallback} fixture-new-command-code-secret`);
  });
  const failure = await f.command('/ctrl 余额 commandcode');
  expect(failure).toContain('commandcode（failed）');
  expect(failure).not.toContain('fixture-');
  const logs = await (await f.app.request('/api/operations/logs')).text();
  expect(logs).not.toContain('fixture-');
  expect(f.control.logs().findLast((log) => log.source === 'private')).toMatchObject({ status: 'failed' });
});

test('所有上下线别名可以往返，离线期间各只读命令仍有回执', async () => {
  const f = await fixture();
  for (const [offline, online] of [
    ['下线 测试', '上线'],
    ['OFFLINE testing', 'ONLINE'],
    ['关闭', '恢复'],
  ]) {
    expect(await f.command('/ctrl ' + offline)).toContain('系统已下线');
    expect(f.control.get().state).toBe('offline');
    for (const [input, expected] of [
      ['状态', '系统：下线'],
      ['系统', 'CPU：'],
      ['诊断', '失败插件：无'],
      ['用量', '本地归档用量'],
      ['余额', '尚未配置渠道凭据'],
      ['帮助', '运维指令：'],
    ])
      expect(await f.command('/ctrl ' + input)).toContain(expected);
    expect(await f.command('/ctrl ' + online)).toContain('历史积压已跳过');
    expect(f.control.get().state).toBe('online');
  }
});

test('渠道失败不阻止其他渠道，并在私聊指令日志中记为失败', async () => {
  network.mockImplementation(async (input) =>
    String(input).includes('opencode')
      ? new Response('', { status: 401 })
      : Response.json({ balance_infos: [{ total_balance: '12.5', currency: 'CNY' }] }),
  );
  const f = await fixture({ opencodeGoKey: 'fixture-go', deepseekKey: 'fixture-deepseek' });
  const text = await f.command('/ctrl 余额');
  expect(text).toContain('opencode-go（unauthorized）');
  expect(text).toContain('deepseek（ok）');
  expect(text).toContain('12.5');
  expect(text).not.toContain('fixture-');
  expect(f.control.logs().findLast((log) => log.source === 'private')).toMatchObject({
    action: '余额',
    status: 'failed',
  });
  expect(await f.command('/ctrl 状态')).toContain('系统：在线');
});
