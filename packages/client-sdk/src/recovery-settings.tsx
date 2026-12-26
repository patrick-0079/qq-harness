import type { ProcessRecoverySettings, ProcessRecoveryStatus } from '@qq-harness/contracts';
import { Toggle } from './ui.js';

export function RecoverySettings({
  value,
  status,
  onChange,
  autoStartLabel = '随后端自动启动',
}: {
  value: ProcessRecoverySettings;
  status?: ProcessRecoveryStatus;
  onChange(patch: Partial<ProcessRecoverySettings>): void;
  autoStartLabel?: string;
}) {
  return (
    <fieldset className="form-stack">
      <legend>自动恢复</legend>
      <label className="toggle-row">
        {autoStartLabel}
        <Toggle
          checked={value.autoStart ?? false}
          onChange={(e) => onChange({ autoStart: e.target.checked })}
        />
      </label>
      <label className="toggle-row">
        退出或启动失败后自动重试
        <Toggle
          checked={value.autoRestart ?? false}
          onChange={(e) => onChange({ autoRestart: e.target.checked })}
        />
      </label>
      <label>
        连续失败上限
        <input
          type="number"
          min={1}
          max={20}
          value={value.maxConsecutiveFailures ?? 3}
          onChange={(e) => onChange({ maxConsecutiveFailures: Number(e.target.value) })}
        />
      </label>
      <label>
        重试间隔（秒）
        <input
          type="number"
          min={1}
          max={300}
          value={(value.retryDelayMs ?? 5000) / 1000}
          onChange={(e) => onChange({ retryDelayMs: Number(e.target.value) * 1000 })}
        />
      </label>
      <p className="muted">
        首次失败计入上限，稳定运行一分钟后清零。手动停止会暂停自动恢复，点击启动可恢复并清零失败次数。账号登录仍需在
        QQ 窗口完成。
      </p>
      {status && (
        <p>
          连续失败：{status.consecutiveFailures} / {value.maxConsecutiveFailures ?? 3}
          {status.exhausted
            ? ' · 已达到上限，请检查设置后手动启动'
            : status.suspended
              ? ' · 已手动暂停'
              : status.nextRetryAt
                ? ' · 等待重试'
                : ''}
        </p>
      )}
    </fieldset>
  );
}
