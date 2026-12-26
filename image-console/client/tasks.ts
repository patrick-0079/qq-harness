import type { Counts } from './api.js';

export interface FileInfo {
  kind: string;
  url: string;
  contentType?: string;
  frames?: number;
  durationMs?: number;
}
export interface Task {
  id: string;
  title: string;
  tags?: string[];
  status: string;
  presetName: string;
  modelName?: string;
  provider: string;
  providerStatus?: number;
  quality?: string;
  remoteId?: string;
  createdAt: number;
  startedAt?: number;
  deadlineAt?: number;
  finishedAt?: number;
  progress: number;
  queuePosition?: number;
  failureReason?: string;
  lastError?: string;
  errorCode?: string;
  costUSD?: number | null;
  pointsCost?: number | null;
  usage?: { input_tokens?: number; output_tokens?: number };
  timing: { queueMs: number; runMs: number; totalMs: number };
  archiveStatus?: string;
  images?: { imageUrl: string }[];
  videos?: { videoUrl: string }[];
  files?: FileInfo[];
  previewUrl?: string;
}
export interface TaskEvent {
  id: number | string;
  kind: string;
  path?: string;
  message?: string;
  time: number;
  durationMs?: number;
  httpStatus?: number;
}
export interface Detail extends Task {
  input: { body: unknown; submitPath: string; provider?: string };
  providerError?: { requestId?: string };
  archiveErrors?: unknown[];
  archived?: boolean;
  pollCount: number;
  output?: { pointsCost?: number };
  events: TaskEvent[];
  callback?: { status: string; payload?: unknown };
}
export interface QueueSettings {
  hasAccessKey: boolean;
  hasSecretKey: boolean;
  hasOpenaiApiKey: boolean;
  maxConcurrency: number;
  paused: boolean;
  submitIntervalMs: number;
  pollIntervalMs: number;
}
export interface QueueState {
  stats: Counts & {
    total: number;
    active: number;
    averageRunMs: number;
    blockedQueued: number;
    archiveFailures: number;
  };
  settings: QueueSettings;
  tasks: Task[];
  total: number;
  offset: number;
}
export const configured = (s: QueueSettings) => (s.hasAccessKey && s.hasSecretKey) || s.hasOpenaiApiKey;
export const stateNames: Record<string, string> = {
  queued: '排队中',
  preparing: '准备参考图',
  submitting: '提交中',
  running: '生成中',
  attention: '需要关注',
  unknown: '结果待确认',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};
export const providerNames: Record<string, string> = {
  1: '云端排队',
  2: '执行中',
  3: '已生图',
  4: '审核中',
  5: '成功',
  6: '失败',
  7: '超时',
};
export const archiveNames: Record<string, string> = {
  pending: '等待本地保存',
  saving: '正在保存到本地',
  complete: '已保存到本地',
  partial: '部分文件保存失败',
  failed: '本地保存失败',
};
export const eventNames: Record<string, string> = {
  queued: '进入队列',
  submitting: '开始提交',
  submitted: '提交成功',
  request: 'API 请求',
  progress: '状态变化',
  succeeded: '生成完成',
  failed: '任务失败',
  cancelled: '取消排队',
  recovery: '重启恢复',
  'poll-error': '查询失败',
  unconfirmed: '提交待确认',
  reconciled: '人工核对',
  retry: '复制重试',
  'credentials-required': '需要原账号密钥',
  'internal-error': '本地异常',
  'archive-started': '开始保存文件',
  'asset-saved': '文件已保存',
  'archive-completed': '文件保存完成',
  'archive-error': '文件保存失败',
  'archive-retry': '重试文件保存',
  'archive-interrupted': '保存中断',
  'callback-sending': '发送完成回调',
  'callback-delivered': '完成回调已送达',
  'callback-error': '完成回调失败',
  'callback-retry': '重试完成回调',
};
export function duration(ms: number) {
  if (ms < 1000) return '< 1s';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
const shortDate = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
export function date(value?: number, full = false) {
  if (value == null) return '—';
  return full ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : shortDate.format(value);
}
export function imageUrl(value?: string) {
  if (!value) return '';
  try {
    const url = new URL(value, location.origin);
    if (
      url.protocol === 'https:' ||
      (url.origin === location.origin &&
        /^\/files\/(picture|vide)\/[a-f0-9-]{36}-\d+\.(png|jpe?g|webp|gif|avif|mp4|webm|mov)$/.test(
          url.pathname,
        ))
    )
      return url.href;
  } catch {}
  return '';
}
export function queueNote(task: Task) {
  if (task.status === 'queued' && task.lastError) return '等待原账号密钥';
  if (task.queuePosition) return `队列第 ${task.queuePosition} 位`;
  if (task.status === 'running')
    return `${providerNames[task.providerStatus ?? 0] || '等待云端状态'} · ${Math.round(task.progress * 100)}%`;
  if (task.status === 'submitting')
    return task.provider === 'openai' ? 'OpenAI 正在生成 · 等待最终结果' : '正在获取云端 UUID';
  if (task.status === 'unknown') return '保留并发占位 · 请核对';
  if (task.status === 'attention') return '持续查询 · 保留占位';
  if (task.archiveStatus) return archiveNames[task.archiveStatus];
  return '';
}
