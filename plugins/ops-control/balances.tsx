import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useHost, Action } from '@qq-harness/client-sdk';
import {
  balanceWindowLabels,
  formatQuotaResetCountdown,
  type BalanceChannel,
  type BalanceResponse,
} from '@qq-harness/contracts';
import './balances.css';

const names: Record<BalanceChannel, string> = {
  commandcode: 'Command Code',
  'opencode-go': 'OpenCode Go',
  deepseek: 'DeepSeek',
  glm: 'GLM',
  mimo: 'MiMo',
};
const statuses = {
  ok: '查询成功',
  unconfigured: '',
  timeout: '查询超时',
  unauthorized: '认证失败',
  failed: '查询失败',
};

export function ChannelBalances() {
  const host = useHost();
  const channels = useQuery({
    queryKey: ['operations', 'balance-channels'],
    queryFn: ({ signal }) =>
      host.api.request<{ channels: BalanceChannel[] }>('/api/operations/balance-channels', { signal }),
    meta: { events: ['config.changed'] },
  });
  const available = channels.data?.channels ?? [];
  const [selected, setSelected] = useState<BalanceChannel | 'all'>('all');
  const channel = selected === 'all' || available.includes(selected) ? selected : 'all';
  const [result, setResult] = useState<BalanceResponse>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const [clock, setClock] = useState<{ serverNow: number; receivedAt: number }>();
  useEffect(() => {
    if (!clock) return;
    const update = () => setNow(clock.serverNow + performance.now() - clock.receivedAt);
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [clock]);
  const query = async () => {
    setPending(true);
    setError('');
    try {
      const response = await host.api.request<BalanceResponse>('/api/operations/balances', {
        method: 'POST',
        body: JSON.stringify({ channel }),
      });
      setResult(response);
      setClock({ serverNow: response.serverNow ?? Date.now(), receivedAt: performance.now() });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  };
  const visible =
    result?.items.filter((item) => item.status !== 'unconfigured' && available.includes(item.channel)) ?? [];
  return (
    <section className="channel-balances" aria-label="渠道余额与配额">
      <div className="row">
        <h3>渠道余额与配额</h3>
        <label>
          余额查询渠道
          <select
            value={channel}
            disabled={pending || !available.length}
            onChange={(e) => setSelected(e.target.value as BalanceChannel | 'all')}
          >
            <option value="all">全部已配置渠道</option>
            {available.map((id) => (
              <option key={id} value={id}>
                {names[id]}
              </option>
            ))}
          </select>
        </label>
        <Action disabled={pending || !available.length} onClick={() => void query()}>
          {pending ? '查询中…' : channel === 'all' ? '查询已配置渠道' : '查询所选渠道'}
        </Action>
      </div>
      {channels.isPending ? (
        <p role="status">正在加载渠道…</p>
      ) : channels.error ? (
        <p role="alert">
          {channels.error.message}
          <Action onClick={() => void channels.refetch()}>重试加载渠道</Action>
        </p>
      ) : !available.length ? (
        <p className="muted">尚未配置渠道凭据</p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
      <div className="balance-cards">
        {visible.map((item) => (
          <article className="balance-card" key={item.channel} aria-label={`${names[item.channel]} 余额结果`}>
            <strong>{names[item.channel]}</strong>
            {item.status === 'ok' && item.windows ? (
              <table className="balance-windows">
                <thead>
                  <tr>
                    <th>周期</th>
                    <th>剩余</th>
                    <th>重置</th>
                  </tr>
                </thead>
                <tbody>
                  {item.windows.map((window) => (
                    <tr key={window.period}>
                      <td>{balanceWindowLabels[window.period]}</td>
                      <td>
                        <strong>
                          {window.remainingPercent === null
                            ? '未知'
                            : `${window.remainingPercent.toFixed(1)}%`}
                        </strong>
                      </td>
                      <td>
                        {window.resetAt === null ? (
                          '未知'
                        ) : (
                          <time
                            dateTime={new Date(window.resetAt).toISOString()}
                            title={new Date(window.resetAt).toLocaleString()}
                          >
                            {formatQuotaResetCountdown(window.resetAt, now)}
                          </time>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <>
                <p>{statuses[item.status]}</p>
                {item.lines.map((line, index) => (
                  <p key={index}>{line}</p>
                ))}
              </>
            )}
            {item.channel === 'commandcode' && item.status !== 'ok' ? (
              <a href="https://commandcode.ai/studio" target="_blank" rel="noreferrer">
                Command Code Studio
              </a>
            ) : null}
          </article>
        ))}
      </div>
    </section>
  );
}
