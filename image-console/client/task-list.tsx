import { memo, useState } from 'react';
import { api, messageOf } from './api.js';
import {
  configured,
  date,
  duration,
  imageUrl,
  queueNote,
  stateNames,
  type QueueState,
  type Task,
} from './tasks.js';

function attention({ stats, settings }: QueueState) {
  const count = (stats.counts.unknown ?? 0) + (stats.counts.attention ?? 0);
  if (count) return count + ' 个任务需要关注。未确认云端结束前仍占用并发，请打开任务详情查看或核对。';
  if (stats.blockedQueued) return '队首任务正在等待原账号 API 密钥。请在运行设置中恢复原账号密钥。';
  if (stats.archiveFailures)
    return stats.archiveFailures + ' 个任务的本地文件保存失败。打开详情可重试保存，不会重新生成。';
  if (settings.paused) return '任务调度已暂停。正在云端执行的任务仍会持续监控。';
  return configured(settings)
    ? ''
    : '请在运行设置中配置 Liblib AK/SK 或 OpenAI API Key，配置后即可创建对应供应商任务。';
}

export function Metrics({ state }: { state?: QueueState }) {
  const stats = state?.stats;
  const settings = state?.settings;
  const note = state && attention(state);
  return (
    <>
      {note && (
        <div className="notice" id="attention-banner">
          {note}
        </div>
      )}
      <section className="metrics" aria-label="任务统计">
        <article className="metric">
          <div className="metric-label">
            运行占位 <span className="metric-symbol green">↗</span>
          </div>
          <div className="metric-value">
            <span id="active-count">{stats?.active ?? '—'}</span>
            <span className="metric-denominator">
              / <span id="concurrency-count">{settings?.maxConcurrency ?? '—'}</span>
            </span>
          </div>
          <div className="metric-foot" id="active-note">
            {stats && settings
              ? stats.active > settings.maxConcurrency
                ? '等待已有云端任务结束'
                : settings.maxConcurrency - stats.active + ' 个可用并发位'
              : '正在读取队列'}
          </div>
        </article>
        <article className="metric">
          <div className="metric-label">
            排队任务 <span className="metric-symbol amber">≋</span>
          </div>
          <div className="metric-value" id="queued-count">
            {stats?.counts.queued ?? '—'}
          </div>
          <div className="metric-foot" id="queue-note">
            {settings?.paused ? '调度已暂停 · 仍在监控云端任务' : '按进入顺序依次提交'}
          </div>
        </article>
        <article className="metric">
          <div className="metric-label">
            已完成 <span className="metric-symbol green">✓</span>
          </div>
          <div className="metric-value" id="success-count">
            {stats?.counts.succeeded ?? '—'}
          </div>
          <div className="metric-foot">生成成功的任务</div>
        </article>
        <article className="metric">
          <div className="metric-label">
            平均生成耗时 <span className="metric-symbol neutral">◷</span>
          </div>
          <div className="metric-value compact" id="average-time">
            {stats?.counts.succeeded ? duration(stats.averageRunMs) : '—'}
          </div>
          <div className="metric-foot">成功任务 · 不含本地排队</div>
        </article>
      </section>
    </>
  );
}

interface Actions {
  detail: (id: string) => void;
  notify: (message: string) => void;
  refresh: () => void;
}
const TaskRow = memo(function TaskRow({ task, detail, notify, refresh }: Actions & { task: Task }) {
  const [busy, setBusy] = useState(false);
  const show = () => detail(task.id);
  const cancel = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api('/api/tasks/' + encodeURIComponent(task.id) + '/cancel', { body: {} });
      notify('已取消排队');
      refresh();
    } catch (error) {
      notify(messageOf(error));
    } finally {
      setBusy(false);
    }
  };
  const failure = task.failureReason || (['failed', 'unknown'].includes(task.status) ? task.lastError : '');
  const missing = <span className="no-output">—</span>;
  const model = task.modelName || '未记录 / 无法识别';
  return (
    <tr>
      <td>
        <div className="task-identity">
          <span className="task-icon">▧</span>
          <div>
            <button className="task-title" data-detail={task.id} title={task.title} onClick={show}>
              {task.title}
            </button>
            <div className="task-meta">
              <span>{task.presetName}</span>
              {task.tags?.map((t, i) => (
                <span key={i}>{t}</span>
              ))}
            </div>
          </div>
        </div>
      </td>
      <td>
        <span className="task-model" title={model}>
          {model}
        </span>
      </td>
      <td>
        <span className={'status-badge status-' + task.status}>{stateNames[task.status] || task.status}</span>
        {['running', 'attention'].includes(task.status) && task.remoteId && (
          <progress className="task-progress" value={task.progress} max={1} aria-label="生成进度" />
        )}
        <div className="status-extra" title={task.lastError || ''}>
          {queueNote(task)}
        </div>
      </td>
      <td className="task-failure">
        {failure ? (
          <>
            <div className="failure-reason">{failure}</div>
            {task.errorCode && <div className="secondary-line failure-code">{task.errorCode}</div>}
          </>
        ) : (
          missing
        )}
      </td>
      <td>
        {task.provider === 'openai' ? (
          <>
            {task.costUSD == null ? (
              <span className="no-output">美元待确认</span>
            ) : (
              '约 USD ' + Number(task.costUSD).toFixed(6)
            )}
            {task.usage && (
              <div className="secondary-line">
                输入 {task.usage.input_tokens ?? '?'} / 输出 {task.usage.output_tokens ?? '?'} token
              </div>
            )}
          </>
        ) : task.pointsCost == null ? (
          <span className="no-output">待确认</span>
        ) : (
          task.pointsCost + ' 积分'
        )}
      </td>
      <td>
        <div className="timing-main">
          {duration(task.timing.queueMs)}
          <span>/</span>
          {task.startedAt == null ? '—' : duration(task.timing.runMs)}
        </div>
        <div className="secondary-line">总耗时 {duration(task.timing.totalMs)}</div>
      </td>
      <td>
        <div className="date-main">{date(task.createdAt)}</div>
        <div className="secondary-line">{task.id.slice(0, 8)}</div>
      </td>
      <td>
        <div className="thumbnails">
          {task.images?.length ? (
            task.images.slice(0, 3).map((image, i) => {
              const url = imageUrl(image.imageUrl);
              return (
                url && (
                  <a key={i} href={url} target="_blank" rel="noopener noreferrer">
                    <img
                      src={url}
                      className="thumbnail"
                      alt="生成图片"
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                    />
                  </a>
                )
              );
            })
          ) : task.videos?.length ? (
            <button className="text-button" data-detail={task.id} onClick={show}>
              ▷ {task.videos.length} 个本地视频
            </button>
          ) : (
            missing
          )}
        </div>
      </td>
      <td>
        <div className="row-actions">
          <button className="text-button" data-detail={task.id} onClick={show}>
            详情 ↗
          </button>
          {task.status === 'queued' && (
            <button className="text-button danger" data-cancel={task.id} disabled={busy} onClick={cancel}>
              取消
            </button>
          )}
        </div>
      </td>
    </tr>
  );
});

export const TaskList = memo(function TaskList({ tasks, ...actions }: Actions & { tasks?: Task[] }) {
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>任务 / 类型</th>
            <th>调用模型</th>
            <th>状态与进度</th>
            <th>失败原因</th>
            <th>积分 / 费用</th>
            <th>排队 / 生成耗时</th>
            <th>创建时间</th>
            <th>输出</th>
            <th className="align-right">操作</th>
          </tr>
        </thead>
        <tbody id="task-rows">
          {tasks?.map((task) => (
            <TaskRow task={task} key={task.id} {...actions} />
          ))}
        </tbody>
      </table>
    </div>
  );
});
