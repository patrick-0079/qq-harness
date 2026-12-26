import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { PluginContext } from '@qq-harness/plugin-sdk';
import { ConsoleConnection } from '../plugins/image-generation/src/console.js';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));

class TestChild extends EventEmitter {
  readonly pid = 5000;
  readonly stderr = new EventEmitter();
  connected = true;
  send = vi.fn(() => this.exit());
  kill = vi.fn(() => {
    this.exit();
    return true;
  });
  exit() {
    this.connected = false;
    this.emit('exit', 0, null);
  }
}

const fetchHealth = vi.fn();
let directory: string;
let connection: ConsoleConnection;

beforeEach(() => {
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-image-recovery-'));
  fs.mkdirSync(path.join(directory, 'src'));
  fs.writeFileSync(path.join(directory, 'src/server.js'), '');
  const { signal } = new AbortController();
  const ctx = { signal, assertActive: () => signal.throwIfAborted() } as PluginContext;
  connection = new ConsoleConnection(
    ctx,
    directory,
    () => ({ directory, dataDirectory: directory, port: 3328, autoStart: true }),
    {},
  );
  spawn.mockReset();
  fetchHealth.mockReset().mockRejectedValue(new Error('unavailable'));
  vi.stubGlobal('fetch', fetchHealth);
});

afterEach(async () => {
  await connection.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  const target = fs.realpathSync(directory);
  if (
    path.dirname(target) !== fs.realpathSync(os.tmpdir()) ||
    !path.basename(target).startsWith('qq-image-recovery-')
  )
    throw Error('临时目录越界');
  fs.rmSync(target, { recursive: true, force: true });
});

function healthy() {
  fetchHealth.mockImplementation(async () =>
    Response.json({ ok: true, app: 'image-console', apiVersion: 3, directory }),
  );
}

test('managed startup coalesces requests and retries past three failures with a capped delay', async () => {
  const child = new TestChild();
  spawn.mockImplementation(() => {
    if (spawn.mock.calls.length <= 7) throw Error('startup failed');
    healthy();
    return child;
  });
  const firstStart = connection.start();
  expect(connection.start()).toBe(firstStart);
  await expect(firstStart).rejects.toThrow('startup failed');
  for (const [index, wait] of [2000, 4000, 8000, 16000, 32000, 60000, 60000].entries()) {
    await vi.advanceTimersByTimeAsync(wait - 1);
    await expect(connection.check()).rejects.toThrow();
    expect(spawn).toHaveBeenCalledTimes(index + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(spawn).toHaveBeenCalledTimes(index + 2);
  }
  expect(connection.status()).toMatchObject({ ready: true, pid: child.pid, owned: true });
});

test('a verified child survives temporary health loss and close cancels a pending restart', async () => {
  const child = new TestChild();
  spawn.mockImplementation(() => {
    healthy();
    return child;
  });
  await connection.start();
  fetchHealth.mockRejectedValue(new Error('unavailable'));
  await expect(connection.check()).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(60000);
  expect(connection.status()).toMatchObject({ ready: false, pid: child.pid, owned: true });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(child.send).not.toHaveBeenCalled();
  expect(child.kill).not.toHaveBeenCalled();

  healthy();
  await connection.check();
  expect(connection.status()).toMatchObject({ ready: true, pid: child.pid });
  fetchHealth.mockRejectedValue(new Error('unavailable'));
  child.exit();
  await connection.close();
  await vi.advanceTimersByTimeAsync(60000);
  expect(spawn).toHaveBeenCalledTimes(1);
});

test('a child that never becomes ready is stopped and replaced', async () => {
  const stalled = new TestChild();
  const replacement = new TestChild();
  let rejectHealth!: (error: Error) => void;
  spawn
    .mockImplementationOnce(() => {
      fetchHealth.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectHealth = reject;
          }),
      );
      return stalled;
    })
    .mockImplementationOnce(() => {
      healthy();
      return replacement;
    });
  const failedStartup = expect(connection.start()).rejects.toThrow('启动超时');
  await vi.advanceTimersByTimeAsync(0);
  expect(spawn).toHaveBeenCalledTimes(1);
  vi.setSystemTime(15000);
  rejectHealth(new Error('unavailable'));
  await vi.advanceTimersByTimeAsync(150);
  await failedStartup;
  expect(stalled.send).toHaveBeenCalledWith('shutdown');
  expect(stalled.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(connection.status()).toMatchObject({ ready: true, owned: true });
});
