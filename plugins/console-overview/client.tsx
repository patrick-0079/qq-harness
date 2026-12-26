import { useQuery } from '@tanstack/react-query';
import { defineClientPlugin, useHost, Slot, Action } from '@qq-harness/client-sdk';
import { runStatusLabel, type OverviewDto } from '@qq-harness/contracts';

function Overview() {
  const host = useHost();
  const { data, error, refetch, isFetching } = useQuery({
    queryKey: ['console-overview', 'summary'],
    queryFn: ({ signal }) => host.api.request<OverviewDto>('/api/overview', { signal }),
    meta: {
      events: [
        'adapter.changed',
        'plugins.changed',
        'archives.changed',
        'run.changed',
        'config.changed',
        'chat-names.changed',
      ],
    },
    staleTime: 1500,
    refetchOnWindowFocus: true,
    // Recover even if a status change was missed while the adapter or the browser was suspended.
    refetchInterval: (query) => (query.state.error ? 5000 : 30000),
    refetchIntervalInBackground: false,
  });
  const recent = data?.recent ?? [];
  return (
    <>
      {error && (
        <div role="alert" className="error">
          {data ? '连接状态待确认，显示上次数据' : '总览加载失败'}
          <Action disabled={isFetching} onClick={() => void refetch()}>
            重新获取
          </Action>
        </div>
      )}
      <div className="metrics">
        <article>
          <span>可用插件</span>
          <strong>{data?.activePlugins ?? '—'}</strong>
          <small>独立装配与生命周期</small>
        </article>
        <article>
          <span>正在处理</span>
          <strong>{data?.running ?? '—'}</strong>
          <small>同会话串行，跨会话并发</small>
        </article>
        <article>
          <span>已归档运行</span>
          <strong>{data?.archived ?? '—'}</strong>
          <small>可追踪的执行记录</small>
        </article>
        <article aria-live="polite" aria-atomic="true">
          <span>消息适配器</span>
          <strong className="metric-word">
            {error ? '待确认' : !data ? '连接中' : data.adapter.connected ? '已连接' : '未连接'}
          </strong>
          <small>{data?.adapter.kind ?? '等待就绪'}</small>
        </article>
      </div>
      <section className="panel">
        <div className="section-heading">
          <h2>最近运行</h2>
          <span className="muted">实时更新</span>
        </div>
        {!data ? (
          <div className="empty" aria-live="polite">
            {error ? '等待重试' : '加载最近运行…'}
          </div>
        ) : !recent.length ? (
          <div className="empty">还没有运行记录。在「会话」中发送一条演示消息。</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>会话</th>
                  <th>结果</th>
                  <th>实际发送</th>
                  <th>时间</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((archive) => (
                  <tr key={archive.id}>
                    <td>
                      <strong>{archive.displayName}</strong>
                      <br />
                      <small className="muted">{archive.chatKey}</small>
                    </td>
                    <td>
                      <span className={`pill ${archive.status === 'completed' ? 'positive' : ''}`}>
                        {runStatusLabel(archive.status)}
                      </span>
                    </td>
                    <td>{archive.sent} 条</td>
                    <td>{new Date(archive.startedAt).toLocaleTimeString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <Slot point="overview.summary.extra" />
    </>
  );
}
export default defineClientPlugin({
  id: 'console-overview',
  setup(ctx) {
    ctx.defineSlot('overview.summary.extra');
    ctx.page({
      id: 'overview',
      path: '/',
      title: '运行总览',
      icon: 'dashboard',
      order: 0,
      component: Overview,
    });
  },
});
