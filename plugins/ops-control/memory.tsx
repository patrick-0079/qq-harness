import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Action, useHost } from '@qq-harness/client-sdk';
import { memoryMetricLabels, type MemoryHistory, type MemorySample } from '@qq-harness/contracts';

const mib = (bytes: number) => (bytes / 2 ** 20).toFixed(0);
const signed = (bytes: number | null) =>
  bytes === null ? '暂无对比' : `${bytes >= 0 ? '+' : ''}${mib(bytes)} MiB`;
function Trend({ samples }: { samples: MemorySample[] }) {
  if (samples.length < 2) return <p>积累两次采样后显示趋势。</p>;
  const max = Math.max(1, ...samples.flatMap((s) => [s.rss, s.heapUsed, s.external])) * 1.1;
  const start = samples[0]!.at,
    span = Math.max(1, samples.at(-1)!.at - start);
  const series = [
    ['rss', '#16865f', 'RSS'],
    ['heapUsed', '#377ccc', 'JS 堆'],
    ['external', '#be7b20', '外部内存'],
  ] as const;
  return (
    <figure style={{ margin: 0 }}>
      <svg
        role="img"
        aria-label="内存使用趋势"
        viewBox="0 0 720 180"
        style={{ width: '100%', maxHeight: 220 }}
      >
        <title>内存使用趋势，纵轴 MiB；进程或监控重载处分段</title>
        <text x="4" y="14" fill="currentColor" fontSize="11">
          {mib(max)} MiB
        </text>
        <line x1="55" y1="155" x2="710" y2="155" stroke="currentColor" opacity="0.2" />
        {series.map(([key, color]) => (
          <path
            key={key}
            stroke={color}
            strokeWidth="2"
            fill="none"
            d={samples
              .map(
                (s, i) =>
                  `${i === 0 || s.session !== samples[i - 1]!.session ? 'M' : 'L'}${(55 + (650 * (s.at - start)) / span).toFixed(1)},${(155 - (130 * s[key]) / max).toFixed(1)}`,
              )
              .join(' ')}
          />
        ))}
        <text x="55" y="177" fill="currentColor" fontSize="11">
          {new Date(start).toLocaleTimeString()}
        </text>
        <text x="710" y="177" textAnchor="end" fill="currentColor" fontSize="11">
          {new Date(start + span).toLocaleTimeString()}
        </text>
      </svg>
      <figcaption>
        {series.map(([, color, label]) => (
          <span key={label} style={{ color, marginRight: 20 }}>
            {label}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
export function MemoryPanel() {
  const host = useHost();
  const [hours, setHours] = useState(6),
    [notice, setNotice] = useState(''),
    [exporting, setExporting] = useState(false);
  const query = useQuery({
    queryKey: ['operations-memory', hours],
    queryFn: ({ signal }) =>
      host.api.request<MemoryHistory>(`/api/operations/memory?hours=${hours}`, { signal }),
    refetchInterval: 30000,
  });
  const download = async () => {
    setExporting(true);
    setNotice('');
    try {
      const report = await host.api.request<MemoryHistory>('/api/operations/memory/export?hours=72');
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `qq-harness-memory-${new Date().toISOString().replaceAll(':', '-')}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setNotice('内存排查记录已导出');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '导出失败');
    } finally {
      setExporting(false);
    }
  };
  const data = query.data,
    current = data?.current;
  return (
    <section aria-label="内存记录">
      <div className="row">
        <label>
          记录范围{' '}
          <select aria-label="内存记录范围" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
            {[1, 6, 24, 72].map((value) => (
              <option key={value} value={value}>
                近 {value} 小时
              </option>
            ))}
          </select>
        </label>
        <Action onClick={() => void query.refetch()}>刷新内存记录</Action>
        <Action disabled={exporting} onClick={() => void download()}>
          {exporting ? '正在导出…' : '导出72小时排查记录'}
        </Action>
      </div>
      {notice ? <p role="status">{notice}</p> : null}
      {query.isPending ? <p role="status">正在加载内存记录…</p> : null}
      {query.isError ? <p role="alert">内存记录加载失败：{query.error.message}</p> : null}
      {data ? (
        <>
          <p>
            监控{data.settings.enabled ? '已开启' : '已关闭'} · 每 {data.intervalSeconds} 秒记录 · 保留{' '}
            {data.retentionHours} 小时 · 当前范围 {data.sampleCount} 次采样
          </p>
          <p>
            QQ 报警{data.notificationsEnabled ? '已开启' : '未开启，请在设置中开启运维报警并填写接收人'}；连续{' '}
            {data.settings.consecutiveSamples} 次超限触发，冷却 {data.settings.cooldownMinutes} 分钟。 单次
            RSS 达到常规阈值的 {data.settings.rssPeakPercent ?? 125}% 或循环停顿达到{' '}
            {data.settings.eventLoopLimitMs ?? 5000} ms 时独立触发。
          </p>
          {data.writeError ? <p role="alert">{data.writeError}</p> : null}
          {current ? (
            <>
              <div className="metrics">
                {[
                  ['后端 RSS', `${mib(current.rss)} MiB`],
                  ['JS 堆', `${mib(current.heapUsed)} / ${mib(current.heapLimit)} MiB`],
                  ['外部内存 / Buffer', `${mib(current.external)} / ${mib(current.arrayBuffers)} MiB`],
                  ['区间 RSS 峰值', `${mib(data.stats.peakRss)} MiB`],
                ].map(([label, value]) => (
                  <article key={label}>
                    <span>{label}</span>
                    <strong style={{ fontSize: 20 }}>{value}</strong>
                  </article>
                ))}
              </div>
              <p>
                最近 {Math.round(data.stats.trendSeconds / 60)} 分钟（当前采集会话）：RSS{' '}
                {signed(data.stats.rssDelta)}，JS 堆 {signed(data.stats.heapDelta)}。
              </p>
              <p>
                PID {current.pid} · 运行 {Math.floor(current.uptimeSeconds / 60)} 分钟 · 事件循环 P99{' '}
                {current.eventLoopP99Ms.toFixed(1)} ms · 本次间隔 GC {current.gcCount} 次 /{' '}
                {current.gcMs.toFixed(1)} ms
              </p>
              <small>
                最新采样 {new Date(current.at).toLocaleString()}；最后写入{' '}
                {data.lastWriteAt ? new Date(data.lastWriteAt).toLocaleString() : '暂无'}。Buffer
                已包含在外部内存中。
              </small>
              <details>
                <summary>当前任务与本次间隔活动</summary>
                {current.modes.map((mode) => (
                  <p key={mode.mode}>
                    {mode.mode}：{mode.running} 运行，{mode.queued} 排队，{mode.completed} 结束，{mode.failed}{' '}
                    失败
                  </p>
                ))}
                {current.runs.map((run) => (
                  <p key={run.id}>
                    <code>{run.id}</code> · {run.mode} · {run.status} · {Math.floor(run.ageSeconds)} 秒
                  </p>
                ))}
                {!current.modes.length ? <p>暂无任务活动</p> : null}
              </details>
            </>
          ) : (
            <p>暂无采样记录</p>
          )}
          <Trend samples={data.samples} />
          <h3>最近采样</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  {['时间', 'RSS MiB', 'JS 堆 MiB', '外部 MiB', 'Buffer MiB', '运行/排队', '循环 P99 ms'].map(
                    (label) => (
                      <th key={label}>{label}</th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {data.samples
                  .slice(-12)
                  .reverse()
                  .map((sample, i) => (
                    <tr key={`${sample.at}-${i}`}>
                      <td>{new Date(sample.at).toLocaleTimeString()}</td>
                      <td>{mib(sample.rss)}</td>
                      <td>{mib(sample.heapUsed)}</td>
                      <td>{mib(sample.external)}</td>
                      <td>{mib(sample.arrayBuffers)}</td>
                      <td>
                        {sample.running}/{sample.queued}
                      </td>
                      <td>{sample.eventLoopP99Ms.toFixed(1)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <h3>内存事件</h3>
          {!data.incidents.length ? (
            <p>当前范围暂无内存超限事件</p>
          ) : (
            data.incidents.map((incident) => (
              <article key={incident.id}>
                <strong>
                  {incident.resolution
                    ? { recovered: '已恢复', restarted: '重启或重载后结束', disabled: '监控关闭' }[
                        incident.resolution
                      ]
                    : '持续超限'}
                </strong>
                <p>
                  {new Date(incident.startedAt).toLocaleString()} ·{' '}
                  {incident.metrics.map((metric) => memoryMetricLabels[metric]).join(' / ')} · RSS 峰值{' '}
                  {mib(incident.peak.rss)} MiB
                </p>
                <small>
                  记录 {incident.id} · {incident.before.length} 次触发前采样 ·{' '}
                  {incident.notificationQueued ? '已提交 QQ 报警' : '仅记录，未提交 QQ 报警'}
                </small>
              </article>
            ))
          )}
        </>
      ) : null}
    </section>
  );
}
