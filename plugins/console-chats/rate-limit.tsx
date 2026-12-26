import { useEffect, useMemo, useState } from 'react';
import type { ChatRateLimitSnapshot } from '@qq-harness/contracts';
import './rate-limit.css';

/** One monotonic clock is shared by the whole directory. The browser's wall
 * clock may differ from the server, so elapsed time starts at receipt. */
export function useSnapshotAge(updatedAt: number, countdown = true) {
  const receivedAt = useMemo(() => performance.now(), [updatedAt]);
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const visibility = () => {
      clearTimeout(timer);
      if (document.hidden || !updatedAt) return;
      const current = performance.now();
      const untilStale = 15000 - (current - receivedAt);
      if (countdown || untilStale <= 0) setNow(current);
      if (untilStale > 0) timer = setTimeout(visibility, countdown ? Math.min(1000, untilStale) : untilStale);
    };
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [receivedAt, countdown, updatedAt]);
  return Math.max(0, now - receivedAt);
}

function duration(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return `${days ? `${days}天 ` : ''}${days || hours ? `${hours}小时 ` : ''}${minutes}分${rest}秒`;
}

function pressure(snapshot: ChatRateLimitSnapshot) {
  if (!snapshot.enabled) return { label: '未启用', tone: 'muted' };
  if (snapshot.limited) return { label: '已限流', tone: 'limited' };
  if (snapshot.used / snapshot.maxMessages >= 0.8) return { label: '压力偏高', tone: 'warning' };
  return { label: '正常', tone: 'normal' };
}

interface PressureProps {
  snapshot: ChatRateLimitSnapshot | null | undefined;
  ageMs: number;
  stale: boolean;
}

function recovery(snapshot: ChatRateLimitSnapshot, ageMs: number) {
  const wait = (snapshot.retryAt ?? 0) - snapshot.sampledAt - ageMs;
  return wait > 0 ? `${duration(wait)}后可发送` : '正在确认恢复额度…';
}

export function RateLimitSummary({ snapshot, ageMs, stale }: PressureProps) {
  if (!snapshot) return <small className="chat-pressure-summary muted">状态不可用</small>;
  const state = pressure(snapshot);
  return (
    <small className={`chat-pressure-summary pressure-${stale ? 'warning' : state.tone}`}>
      {stale ? '数据已过期' : snapshot.enabled ? state.label : '限流未启用'}
      {snapshot.enabled && (
        <>
          {` · ${snapshot.used}/${snapshot.maxMessages}（${Math.round((snapshot.used / snapshot.maxMessages) * 100)}%）`}
          {` · 积压 ${snapshot.backlog.pendingMessages}/${snapshot.backlog.maxPendingMessages}`}
          {snapshot.limited && !stale && <span>{recovery(snapshot, ageMs)}</span>}
        </>
      )}
    </small>
  );
}

export function RateLimitPanel({
  snapshot,
  ageMs,
  stale,
  aggregate,
  loading,
}: PressureProps & { aggregate: boolean; loading: boolean }) {
  if (aggregate || !snapshot || !snapshot.enabled)
    return (
      <section className="chat-pressure compact" aria-label="会话限流状态">
        <strong>会话流量</strong>
        <span className="muted">
          {aggregate
            ? '选择具体会话查看限流状态'
            : loading
              ? '加载状态…'
              : !snapshot
                ? '状态不可用'
                : stale
                  ? '数据已过期 · 上次状态：未启用'
                  : '限流未启用'}
        </span>
      </section>
    );
  const state = pressure(snapshot);
  const percent = Math.round((snapshot.used / snapshot.maxMessages) * 100);
  const backlog = snapshot.backlog;
  const backlogRatio = backlog.pendingMessages / backlog.maxPendingMessages;
  return (
    <section className="chat-pressure" aria-label="会话限流状态">
      <div className="chat-pressure-heading">
        <strong>会话流量</strong>
        <span className={`chat-pressure-badge pressure-${stale ? 'warning' : state.tone}`}>
          {stale ? '数据已过期' : state.label}
        </span>
        <small className="muted">{snapshot.windowMinutes} 分钟滚动窗口</small>
      </div>
      <div className="chat-pressure-grid">
        <div className={`chat-pressure-metric pressure-${state.tone}`}>
          <span>发送额度</span>
          <strong>
            {snapshot.used} / {snapshot.maxMessages} 条 <small>（{percent}%）</small>
          </strong>
          <progress
            aria-label="发送额度使用率"
            max={snapshot.maxMessages}
            value={Math.min(snapshot.used, snapshot.maxMessages)}
          />
          <small className="muted">剩余 {snapshot.remaining} 条</small>
        </div>
        <div className="chat-pressure-metric">
          <span>额度恢复</span>
          <strong>
            {stale ? '等待服务端确认' : snapshot.limited ? recovery(snapshot, ageMs) : '可发送'}
          </strong>
          <small className="muted">
            {snapshot.limited && snapshot.retryAt !== null
              ? `下一次可发送时间：${new Date(snapshot.retryAt).toLocaleString()}`
              : '当前发送额度充足'}
          </small>
        </div>
        <div
          className={`chat-pressure-metric pressure-${backlogRatio >= 1 ? 'limited' : backlogRatio >= 0.8 ? 'warning' : 'normal'}`}
        >
          <span>限流积压</span>
          <strong>
            {backlog.pendingMessages} / {backlog.maxPendingMessages} 条
          </strong>
          <progress
            aria-label="限流积压占用率"
            max={backlog.maxPendingMessages}
            value={Math.min(backlog.pendingMessages, backlog.maxPendingMessages)}
          />
          <small className="muted">
            {backlog.pendingMessages && backlog.oldestMessageAt !== null
              ? `最早消息已等待 ${duration(snapshot.sampledAt + ageMs - backlog.oldestMessageAt)}`
              : '无积压'}
          </small>
        </div>
      </div>
      {(snapshot.limited || backlog.pendingMessages > 0 || stale) && (
        <p className="chat-pressure-note muted">
          {stale
            ? '刷新失败或数据已过期，以上为上次观测值，恢复状态待服务端确认。'
            : '额度恢复后自动尝试处理积压，实际处理仍需等待运行槽位、后续额度及触发检查。'}
          {backlogRatio >= 1 && ' 积压已达容量，新消息进入时最早消息将按策略转为已读历史。'}
        </p>
      )}
    </section>
  );
}
