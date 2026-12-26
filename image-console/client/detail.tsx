import { memo, useState } from 'react';
import { api, messageOf, useFeed } from './api.js';
import { Dialog } from './dialog.js';
import {
  archiveNames,
  date,
  duration,
  eventNames,
  imageUrl,
  providerNames,
  stateNames,
  type Detail,
  type TaskEvent,
} from './tasks.js';

const callbackNames: Record<string, string> = {
  waiting: '等待任务结束',
  sending: '发送中',
  delivered: '已送达',
  retrying: '等待重试',
  failed: '失败',
};
const Json = memo(function Json({ value }: { value: unknown }) {
  return <pre className="detail-json">{JSON.stringify(value, null, 2)}</pre>;
});
const Trace = memo(function Trace({ event }: { event: TaskEvent }) {
  const [open, setOpen] = useState(false);
  return (
    <details data-event-id={event.id} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <time>{date(event.time)}</time>
        <span>{eventNames[event.kind] || event.kind}</span>
        <span className="event-path">{event.path || event.message || ''}</span>
        {event.durationMs != null && (
          <span className="event-ms">
            {event.durationMs}ms{event.httpStatus ? ' · HTTP ' + event.httpStatus : ''}
          </span>
        )}
      </summary>
      {open && <Json value={event} />}
    </details>
  );
});

function Outputs({ task }: { task: Detail }) {
  return (
    <section className="detail-section">
      <h3>生成输出 · {archiveNames[task.archiveStatus ?? ''] || '暂无本地文件'}</h3>
      {!!task.images?.length && (
        <div className="output-grid">
          {task.images.map((image, i) => {
            const url = imageUrl(image.imageUrl);
            return (
              url && (
                <a key={url} href={url} target="_blank" rel="noopener noreferrer">
                  <img
                    src={url}
                    alt="生成图片"
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                  />
                  <span>图片 {i + 1} · 打开原图 ↗</span>
                </a>
              )
            );
          })}
        </div>
      )}
      {!!task.videos?.length && (
        <div className="output-grid">
          {task.videos.map((video) => {
            const url = imageUrl(video.videoUrl);
            return url && <video key={url} controls preload="metadata" src={url} />;
          })}
        </div>
      )}
      <p className="output-note">
        图片保存于数据目录的 picture，视频保存于 vide。完整云端返回值保留在输出记录中。
      </p>
      {!!task.archiveErrors?.length && <Json value={task.archiveErrors} />}
      {!!task.files?.length && <Json value={task.files} />}
    </section>
  );
}

export function DetailDialog({
  id,
  close,
  changed,
  notify,
}: {
  id: string;
  close: () => void;
  changed: () => void;
  notify: (message: string) => void;
}) {
  const path = '/api/tasks/' + encodeURIComponent(id);
  const { data: task, error, refresh } = useFeed<Detail>(path, 8000, true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [remote, setRemote] = useState('');
  const action = async (name: string, message: string, body: unknown = {}) => {
    if (busy) return;
    setBusy(true);
    setStatus('');
    try {
      await api(path + '/' + name, { body });
      changed();
      if (name === 'retry') {
        close();
        notify(message);
      } else {
        setStatus(message);
        refresh();
      }
    } catch (reason) {
      setStatus(messageOf(reason));
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(task?.remoteId || id);
      setStatus('已复制');
    } catch {
      setStatus('复制失败，可在详情中选择 UUID 复制');
    }
  };
  return (
    <Dialog
      id="detail"
      title={task?.title || '任务详情'}
      caption="TASK OBSERVABILITY"
      close={close}
      busy={busy}
    >
      <div id="detail-body" className="dialog-body">
        {error && (
          <div className="notice" role="alert">
            {error}{' '}
            <button className="text-button" onClick={refresh}>
              重新获取
            </button>
          </div>
        )}
        {!task && !error && <div role="status">加载中…</div>}
        {task && (
          <>
            <div>
              <span className={'status-badge status-' + task.status}>
                {stateNames[task.status] || task.status}
              </span>
              <div className="detail-id">
                本地 ID：{task.id}
                <br />
                标签：{task.tags?.join(' · ') || '无'}
                <br />
                云端 UUID：{task.remoteId || '尚未获得'}
                <br />
                创建：{date(task.createdAt, true)} · 开始：{date(task.startedAt, true)} · 结束：
                {date(task.finishedAt, true)}
                <br />
                任务超时截止：{task.deadlineAt == null ? '开始执行后计算' : date(task.deadlineAt, true)}
              </div>
            </div>
            <dl className="detail-summary">
              <div>
                <dt>排队耗时</dt>
                <dd>{duration(task.timing.queueMs)}</dd>
              </div>
              <div>
                <dt>生成耗时</dt>
                <dd>{task.startedAt == null ? '—' : duration(task.timing.runMs)}</dd>
              </div>
              <div>
                <dt>总耗时</dt>
                <dd>{duration(task.timing.totalMs)}</dd>
              </div>
              <div>
                <dt>云端进度 / 积分</dt>
                <dd>
                  {Math.round(task.progress * 100)}% / {task.output?.pointsCost ?? '—'}
                </dd>
              </div>
            </dl>
            {(task.failureReason || task.lastError) && (
              <div className="notice">{task.failureReason || task.lastError}</div>
            )}
            {task.providerError?.requestId && (
              <p className="detail-id">供应商请求 ID：{task.providerError.requestId}</p>
            )}
            {task.status === 'unknown' && (
              <section className="detail-section">
                <h3>核对云端任务</h3>
                <p className="reconcile-help">
                  {task.input.provider === 'openai'
                    ? '请核对 OpenAI 账号请求记录。同步图片接口不能通过请求 ID 查询。确认任务已结束后才可释放并发占位，窗口额度仍按原记账保留。'
                    : '请在 Liblib 核对提交结果。填写已有 UUID 可以恢复监控，只有确认云端未接单或任务已结束后才可释放占位。'}
                </p>
                <form
                  id="reconcile-form"
                  className="reconcile-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void action('reconcile', '已恢复云端任务监控', { remoteId: remote.trim() });
                  }}
                >
                  {task.input.provider !== 'openai' && (
                    <>
                      <input
                        id="reconcile-id"
                        placeholder="填入云端 generateUuid"
                        value={remote}
                        onChange={(e) => setRemote(e.target.value)}
                        required
                        pattern="(?:[A-Za-z0-9_]|-){1,160}"
                      />
                      <button className="secondary" type="submit" disabled={busy}>
                        恢复监控
                      </button>
                    </>
                  )}
                  <button
                    className="text-button danger"
                    type="button"
                    id="resolve-unknown"
                    disabled={busy}
                    onClick={() => {
                      if (
                        confirm(
                          '请确认你已在供应商处核对，此任务未被接单或已经结束。释放占位后会继续调度队列。',
                        )
                      )
                        void action('reconcile', '已释放本地占位', { confirmRemoteFinished: true });
                    }}
                  >
                    已核对，释放占位
                  </button>
                </form>
              </section>
            )}
            <Outputs task={task} />
            {task.callback && (
              <section className="detail-section">
                <h3>完成回调 · {callbackNames[task.callback.status] || '等待发送'}</h3>
                <Json value={{ ...task.callback, payload: undefined }} />
              </section>
            )}
            <section className="detail-section">
              <h3>输入参数 · {task.input.submitPath}</h3>
              <Json value={task.input.body} />
            </section>
            <section className="detail-section">
              <h3>输出记录 · 查询 {task.pollCount} 次</h3>
              <Json value={task.output} />
            </section>
            <section className="detail-section">
              <h3>事件与请求追踪 · 最近 200 条</h3>
              <div className="timeline">
                {[...task.events].reverse().map((event) => (
                  <Trace event={event} key={event.id} />
                ))}
              </div>
            </section>
          </>
        )}
      </div>
      <div className="dialog-footer" id="detail-actions">
        <span role="status">
          {status ||
            (task
              ? '状态：' + (providerNames[task.providerStatus ?? 0] || stateNames[task.status] || task.status)
              : '')}
        </span>
        {task && (
          <div className="detail-actions-group">
            <a className="secondary" href={path + '/export'} download>
              导出 JSON
            </a>
            <button className="secondary" id="copy-task-id" onClick={copy}>
              复制 UUID
            </button>
            {['partial', 'failed'].includes(task.archiveStatus ?? '') && (
              <button
                className="secondary"
                data-archive={id}
                disabled={busy}
                onClick={() => void action('archive', '已重新安排本地保存')}
              >
                重试保存
              </button>
            )}
            {task.callback?.status === 'failed' && (
              <button
                className="secondary"
                data-callback-retry={id}
                disabled={busy}
                onClick={() => void action('callback/retry', '已重新安排完成回调')}
              >
                重试回调
              </button>
            )}
            {task.status === 'queued' && (
              <button
                className="secondary"
                data-cancel={id}
                disabled={busy}
                onClick={() => void action('cancel', '已取消排队')}
              >
                取消排队
              </button>
            )}
            {!task.archived && ['succeeded', 'failed', 'cancelled'].includes(task.status) && (
              <button
                className="primary"
                data-retry={id}
                disabled={busy}
                onClick={() => {
                  if (confirm('创建新的生成任务将再次产生供应商费用，是否继续？'))
                    void action('retry', '已创建新任务并排队，原任务记录已保留');
                }}
              >
                {task.status === 'succeeded' ? '再次生成' : '重新排队'}
              </button>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
