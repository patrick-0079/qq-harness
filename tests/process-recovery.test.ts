import { afterEach, expect, test, vi } from 'vitest';
import { ProcessRecovery, type ProcessRecoveryPolicy } from '@qq-harness/plugin-sdk';

afterEach(() => vi.useRealTimers());
function fixture(patch: Partial<ProcessRecoveryPolicy> = {}, saved?: unknown) {
  vi.useFakeTimers();
  const policy = {
    autoStart: true,
    autoRestart: true,
    maxConsecutiveFailures: 3,
    retryDelayMs: 1000,
    ...patch,
  };
  const persist = vi.fn(),
    changed = vi.fn(),
    stop = vi.fn(async () => {});
  const healthy = vi.fn(async () => true);
  const launch = vi.fn(async () => {
    recovery.attempting();
    recovery.started();
  });
  const recovery = new ProcessRecovery({
    policy: () => policy,
    enabled: () => true,
    launch,
    healthy,
    stop,
    saved,
    persist,
    changed,
    stableMs: 60000,
    readinessMs: 30000,
  });
  return { policy, recovery, launch, persist, stop, healthy };
}
test('连续短命进程消耗预算，超过上限停止，后端重建不会重置预算', async () => {
  const f = fixture();
  f.recovery.activate();
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 3; i++) {
    f.recovery.exited();
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(f.launch).toHaveBeenCalledTimes(3);
  expect(f.recovery.status()).toMatchObject({ consecutiveFailures: 3, exhausted: true, nextRetryAt: null });
  const saved = f.persist.mock.calls.at(-1)![0];
  f.recovery.dispose();
  const next = fixture({}, saved);
  next.recovery.activate();
  await vi.advanceTimersByTimeAsync(120000);
  expect(next.launch).not.toHaveBeenCalled();
  next.recovery.dispose();
});
test('启动失败按上限重试，关闭重试仍可首次自动启动', async () => {
  const f = fixture();
  f.launch.mockImplementation(async () => {
    throw new Error('fixture failed');
  });
  f.recovery.activate();
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.launch).toHaveBeenCalledTimes(3);
  expect(f.recovery.status().exhausted).toBe(true);
  f.recovery.dispose();
  const once = fixture({ autoRestart: false });
  once.launch.mockImplementation(async () => {
    throw new Error('fixture failed');
  });
  once.recovery.activate();
  await vi.advanceTimersByTimeAsync(10000);
  expect(once.launch).toHaveBeenCalledTimes(1);
  once.recovery.dispose();
});
test('稳定一分钟才清零，手动停止不会自动拉起，手动启动重置预算', async () => {
  const f = fixture();
  f.recovery.activate();
  await vi.advanceTimersByTimeAsync(0);
  f.recovery.exited();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.recovery.status().consecutiveFailures).toBe(1);
  await vi.advanceTimersByTimeAsync(60000);
  expect(f.recovery.status().consecutiveFailures).toBe(0);
  f.recovery.suspend();
  f.recovery.exited();
  await vi.advanceTimersByTimeAsync(120000);
  expect(f.launch).toHaveBeenCalledTimes(2);
  const paused = f.persist.mock.calls.at(-1)![0];
  f.recovery.dispose();
  const next = fixture({}, paused);
  next.recovery.activate();
  await vi.advanceTimersByTimeAsync(10000);
  expect(next.launch).not.toHaveBeenCalled();
  next.recovery.manualStart();
  next.recovery.attempting();
  next.recovery.started();
  expect(next.recovery.status()).toMatchObject({ suspended: false, consecutiveFailures: 0 });
  next.recovery.dispose();
});
test('取消重试与卸载清理计时器，启动中的提前退出不会重复计数', async () => {
  const f = fixture();
  f.recovery.manualStart();
  f.recovery.attempting();
  f.recovery.exited();
  expect(f.recovery.status().consecutiveFailures).toBe(0);
  f.recovery.failed();
  expect(f.recovery.status().consecutiveFailures).toBe(1);
  f.policy.autoStart = false;
  f.policy.autoRestart = false;
  f.recovery.configure();
  await vi.advanceTimersByTimeAsync(10000);
  expect(f.launch).not.toHaveBeenCalled();
  f.policy.autoStart = true;
  f.recovery.configure();
  f.recovery.dispose();
  await vi.advanceTimersByTimeAsync(120000);
  expect(f.launch).not.toHaveBeenCalled();
});
test('进程存活但启动服务未就绪时停止自有进程再重试，关闭自动恢复则不干预', async () => {
  const f = fixture();
  f.healthy.mockResolvedValue(false);
  f.recovery.activate();
  await vi.advanceTimersByTimeAsync(30000);
  expect(f.stop).toHaveBeenCalledTimes(1);
  expect(f.recovery.status().consecutiveFailures).toBe(1);
  f.recovery.dispose();
  const manual = fixture({ autoRestart: false });
  manual.healthy.mockResolvedValue(false);
  manual.recovery.activate();
  await vi.advanceTimersByTimeAsync(120000);
  expect(manual.stop).not.toHaveBeenCalled();
  manual.recovery.dispose();
});

test('旧进程的迟到健康检查不能停止后来启动的新进程', async () => {
  const f = fixture();
  let resolve!: (value: boolean) => void;
  f.healthy.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  f.recovery.activate();
  await vi.advanceTimersByTimeAsync(30000);
  f.recovery.exited();
  await vi.advanceTimersByTimeAsync(1000);
  resolve(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.launch).toHaveBeenCalledTimes(2);
  expect(f.stop).not.toHaveBeenCalled();
  expect(f.recovery.status().consecutiveFailures).toBe(1);
  f.recovery.dispose();
});
