import { useEffect, useRef, useState } from 'react';
import type { ModelConnectionTestResult, PublicProvider } from '@qq-harness/contracts';
import { Action } from './ui.js';
import { useHost } from './index.js';

export interface ModelChoice {
  providerId: string;
  model: string;
}

/** Select references only; credentials stay in the server's channel catalog. */
export function ModelPicker({
  providers,
  value,
  onChange,
  providerLabel = '模型渠道',
  modelLabel = '主模型',
  defaultProviderId = '',
  defaultProviderLabel = '全局默认渠道',
  defaultModel = '',
}: {
  providers: PublicProvider[];
  value: ModelChoice;
  onChange: (value: ModelChoice) => void;
  providerLabel?: string;
  modelLabel?: string;
  defaultProviderId?: string;
  defaultProviderLabel?: string;
  defaultModel?: string;
}) {
  const provider = providers.find((p) => p.id === (value.providerId || defaultProviderId));
  const models = [...new Set(provider?.models.filter(Boolean) ?? [])];
  return (
    <>
      <label>
        {providerLabel}
        <select
          aria-label={providerLabel}
          value={value.providerId}
          onChange={(e) => {
            const providerId = e.target.value;
            const next = providers.find((p) => p.id === providerId);
            onChange({
              providerId,
              model: providerId
                ? next?.models.includes(value.model)
                  ? value.model
                  : (next?.models[0] ?? '')
                : '',
            });
          }}
        >
          <option value="">{defaultProviderLabel}</option>
          {value.providerId && !providers.some((p) => p.id === value.providerId) ? (
            <option value={value.providerId}>渠道已移除：{value.providerId}</option>
          ) : null}
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {modelLabel}
        {models.length ? (
          <select
            aria-label={modelLabel}
            value={value.model}
            onChange={(e) => onChange({ ...value, model: e.target.value })}
          >
            <option value="" disabled={Boolean(value.providerId)}>
              {!value.providerId && defaultModel ? `使用默认模型（${defaultModel}）` : '请选择模型'}
            </option>
            {value.model && !models.includes(value.model) ? (
              <option value={value.model}>{value.model}（当前配置）</option>
            ) : null}
            {models.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        ) : (
          <input
            aria-label={modelLabel}
            value={value.model}
            placeholder={defaultModel ? `留空使用 ${defaultModel}` : '渠道尚无模型列表，可输入模型 ID'}
            onChange={(e) => onChange({ ...value, model: e.target.value })}
          />
        )}
      </label>
    </>
  );
}

export function ModelConnectionTest({
  value,
  label = '测试连通性',
  useManual = false,
  disabled = false,
}: {
  value: ModelChoice;
  label?: string;
  useManual?: boolean;
  disabled?: boolean;
}) {
  const host = useHost();
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<ModelConnectionTestResult>();
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    setResult(undefined);
    setError('');
    setPending(false);
    return () => controller.current?.abort();
  }, [value.providerId, value.model, useManual]);
  return (
    <div className="form-stack">
      <div className="row">
        <Action
          type="button"
          disabled={pending || disabled}
          onClick={async () => {
            const current = new AbortController();
            controller.current = current;
            setPending(true);
            setResult(undefined);
            setError('');
            try {
              const response = await host.api.request<ModelConnectionTestResult>('/api/models/test', {
                method: 'POST',
                body: JSON.stringify({ providerId: value.providerId, model: value.model, useManual }),
                signal: current.signal,
              });
              if (!current.signal.aborted) setResult(response);
            } catch (e) {
              if (!current.signal.aborted) setError(e instanceof Error ? e.message : String(e));
            } finally {
              if (!current.signal.aborted) setPending(false);
            }
          }}
        >
          {pending ? '正在测试…' : label}
        </Action>
        <small>发送简短文字检查回复，无需先保存。</small>
      </div>
      {result ? (
        <div role="status">
          <p>
            连通成功 · {result.model} · {result.elapsedMs} ms
          </p>
          <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{result.reply}</p>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
