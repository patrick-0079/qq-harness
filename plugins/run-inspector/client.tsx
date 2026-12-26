import { Action } from '@qq-harness/client-sdk';
import { RunDetails } from './details.js';
import { useLayoutEffect, useRef, useState } from 'react';
import './client.css';
import { useQuery } from '@tanstack/react-query';
import { defineClientPlugin, useHost, type SlotProps } from '@qq-harness/client-sdk';
import {
  runStatusLabel,
  type Archive,
  type PageResult,
  type RunDto,
  type ConversationQueueDto,
} from '@qq-harness/contracts';
function RecordBrowser({ context }: SlotProps) {
  const host = useHost(),
    key = String(context.chatKey),
    [page, setPage] = useState(1),
    [query, setQuery] = useState(''),
    [status, setStatus] = useState(''),
    [from, setFrom] = useState(''),
    [to, setTo] = useState(''),
    [selected, setSelected] = useState<Archive>(),
    [detailId, setDetailId] = useState(''),
    [error, setError] = useState('');
  const workspace = useRef<HTMLDivElement>(null),
    listPosition = useRef(0),
    lastOpened = useRef(''),
    previousDetail = useRef('');
  const openDetail = (id: string, archive?: Archive) => {
    listPosition.current = workspace.current?.closest('.tab-content')?.scrollTop ?? 0;
    lastOpened.current = id;
    setSelected(archive);
    setDetailId(id);
  };
  useLayoutEffect(() => {
    if (previousDetail.current === detailId) return;
    previousDetail.current = detailId;
    // The conversation tab owns scrolling. Keep its position when replacing
    // the list with a detail, without introducing another scrolling pane.
    const root = workspace.current;
    const scrollHost = root?.closest('.tab-content');
    if (scrollHost) scrollHost.scrollTop = detailId ? 0 : listPosition.current;
    const focusTarget = detailId
      ? root?.querySelector<HTMLButtonElement>('[data-return-to-runs]')
      : Array.from(root?.querySelectorAll<HTMLButtonElement>('[data-run-id]') ?? []).find(
          (button) => button.dataset.runId === lastOpened.current,
        );
    focusTarget?.focus({ preventScroll: true });
  }, [detailId]);
  const search = new URLSearchParams({
    chat: key,
    page: String(page),
    pageSize: '30',
    query,
    status,
    ...(from ? { from: String(new Date(from).getTime()) } : {}),
    ...(to ? { to: String(new Date(to).getTime() + 86400000 - 1) } : {}),
  });
  const {
    data,
    error: loadError,
    isPending,
  } = useQuery({
    queryKey: ['run-inspector', 'archives', key, search.toString()],
    queryFn: ({ signal }) =>
      host.api.request<PageResult<Archive>>(`/api/archives?${search}`, {
        signal,
      }),
  });
  const { data: runs = [] } = useQuery({
    queryKey: ['run-inspector', 'active-runs', key],
    queryFn: ({ signal }) => host.api.request<RunDto[]>('/api/runs', { signal }),
  });
  const keys = new Set(Array.isArray(context.scopeKeys) ? context.scopeKeys.map(String) : [key]);
  const { data: queue } = useQuery({
    queryKey: ['run-inspector', 'queue', key],
    queryFn: ({ signal }) =>
      host.api.request<{ items: ConversationQueueDto[] }>('/api/conversation/queue', { signal }),
  });
  const interrupted = (queue?.items ?? [])
    .filter((e) => keys.has(e.chatKey) && ['interrupted', 'cancelled'].includes(e.status))
    .slice(-20)
    .reverse();
  const live = runs.filter((r) => keys.has(r.partitionKey) && ['queued', 'running'].includes(r.status));
  const cancel = (id: string) =>
    void host.api
      .request(`/api/runs/${id}/cancel`, { method: 'POST' })
      .then(() => host.queries.invalidateQueries())
      .catch((e) => setError(e.message));
  const retry = (archiveId: string) =>
    void host.api
      .request(`/api/archives/${encodeURIComponent(archiveId)}/retry`, {
        method: 'POST',
      })
      .then(() => host.queries.invalidateQueries())
      .catch((e) => setError(e.message));
  return (
    <div className="records-browser" ref={workspace}>
      {(error || loadError) && (
        <p className="error" role="alert">
          {error || loadError?.message}
        </p>
      )}
      {detailId ? (
        <>
          <div className="records-navigation">
            <Action
              type="button"
              aria-label="返回运行列表"
              data-return-to-runs
              onClick={() => setDetailId('')}
            >
              ← 返回运行列表
            </Action>
            {live.some((run) => run.id === detailId) && (
              <Action type="button" onClick={() => cancel(detailId)}>
                取消任务
              </Action>
            )}
          </div>
          <RunDetails
            key={detailId}
            embedded
            fallback={data?.items.find((archive) => archive.id === detailId) ?? selected}
            id={detailId}
            close={() => setDetailId('')}
          />
        </>
      ) : (
        <>
          {live.length > 0 && (
            <section className="records-live" aria-label="当前任务">
              <h3>当前任务</h3>
              {live.map((run) => (
                <div className="records-live-item" key={run.id}>
                  <span>
                    {run.mode} <span className="pill">{runStatusLabel(run.status)}</span>
                  </span>
                  <small className="muted">{run.partitionKey}</small>
                  <div className="row">
                    <Action type="button" data-run-id={run.id} onClick={() => openDetail(run.id)}>
                      查看详情
                    </Action>
                    <Action type="button" onClick={() => cancel(run.id)}>
                      取消任务
                    </Action>
                  </div>
                </div>
              ))}
            </section>
          )}
          {interrupted.length > 0 && (
            <details className="records-interrupted">
              <summary>队列与中断记录（{interrupted.length}）</summary>
              <p className="muted">
                已执行的任务在重启后不会自动重放。请先核对发送与运行记录，再使用会话的手动重试。
              </p>
              <table>
                <thead>
                  <tr>
                    <th>提交时间</th>
                    <th>状态</th>
                    <th>原因</th>
                  </tr>
                </thead>
                <tbody>
                  {interrupted.map((entry) => (
                    <tr key={entry.id}>
                      <td>{new Date(entry.createdAt).toLocaleString()}</td>
                      <td>{entry.status === 'interrupted' ? '已中断' : '已取消'}</td>
                      <td>{entry.reason ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
          <div className="records-filters">
            <input
              aria-label="搜索运行记录"
              value={query}
              placeholder="搜索运行内容或原因"
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
            />
            <select
              aria-label="运行状态筛选"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPage(1);
              }}
            >
              <option value="">全部结果</option>
              {['completed', 'failed', 'cancelled', 'silent', 'unverified', 'exhausted'].map((s) => (
                <option key={s} value={s}>
                  {runStatusLabel(s)}
                </option>
              ))}
            </select>
            <details className="run-date-filter">
              <summary>日期范围{from || to ? ' · 已筛选' : ''}</summary>
              <div className="records-date-fields">
                <label>
                  开始日期
                  <input
                    aria-label="运行开始日期"
                    type="date"
                    value={from}
                    onChange={(e) => {
                      setFrom(e.target.value);
                      setPage(1);
                    }}
                  />
                </label>
                <label>
                  结束日期
                  <input
                    aria-label="运行结束日期"
                    type="date"
                    value={to}
                    onChange={(e) => {
                      setTo(e.target.value);
                      setPage(1);
                    }}
                  />
                </label>
                <Action
                  type="button"
                  onClick={() => {
                    setFrom('');
                    setTo('');
                    setPage(1);
                  }}
                >
                  清除日期
                </Action>
              </div>
            </details>
          </div>
          <section className="records-list" aria-label="对话运行列表">
            {data?.items.map((a) => (
              <div className="records-list-item" key={a.id}>
                <Action
                  className="run-select"
                  type="button"
                  data-run-id={a.id}
                  aria-label={'查看记录 ' + a.id}
                  onClick={() => openDetail(a.id, a)}
                >
                  <span className="records-row-main">
                    <time dateTime={new Date(a.startedAt).toISOString()}>
                      {new Date(a.startedAt).toLocaleString()}
                    </time>
                    <span className="pill">{runStatusLabel(a.status)}</span>
                    <span className="records-metrics">
                      {Math.round((a.endedAt - a.startedAt) / 1000)} 秒 · 发送 {a.sent}
                    </span>
                    <span className="records-open">查看 →</span>
                  </span>
                  {a.reason && (
                    <span className="records-reason" title={a.reason}>
                      {a.reason}
                    </span>
                  )}
                </Action>
                {a.status === 'failed' && a.sent === 0 && (!a.mode || a.mode === 'agent.basic') && (
                  <Action onClick={() => retry(a.id)}>重试</Action>
                )}
              </div>
            ))}
          </section>
          {!data?.items.length && !loadError && (
            <p className="empty">{isPending ? '正在读取运行记录…' : '尚无符合条件的运行记录'}</p>
          )}
          <div className="pagination">
            <span>共 {data?.total ?? 0} 条</span>
            <Action disabled={isPending || page === 1} onClick={() => setPage(page - 1)}>
              上一页
            </Action>
            <span>{page}</span>
            <Action disabled={isPending || page * 30 >= (data?.total ?? 0)} onClick={() => setPage(page + 1)}>
              下一页
            </Action>
          </div>
        </>
      )}
    </div>
  );
}
function Records(props: SlotProps) {
  return <RecordBrowser {...props} />;
}
function Cancel({ context }: SlotProps) {
  const host = useHost(),
    [pending, setPending] = useState(false);
  if (!context.runId) return null;
  return (
    <Action
      className="danger"
      disabled={pending}
      onClick={() => {
        setPending(true);
        void host.api
          .request(`/api/runs/${String(context.runId)}/cancel`, {
            method: 'POST',
          })
          .catch((e) => (context.onError as (message: string) => void)?.(e.message))
          .finally(() => setPending(false));
      }}
    >
      终止运行
    </Action>
  );
}
export default defineClientPlugin({
  id: 'run-inspector',
  requires: ['console-chats'],
  setup(ctx) {
    ctx.slot('conversation.detail.tabs', {
      id: 'runs',
      title: '运行记录',
      order: 0,
      component: Records,
    });
    ctx.slot('conversation.detail.header-actions', {
      id: 'cancel',
      component: Cancel,
    });
  },
});
