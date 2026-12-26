export type TraceKind =
  | 'trigger'
  | 'context'
  | 'model.request'
  | 'model.response'
  | 'model.retry'
  | 'tool.call'
  | 'tool.result'
  | 'outbound'
  | 'finish'
  | 'error';
export interface RunTraceEvent {
  id: string;
  sequence: number;
  kind: TraceKind;
  title: string;
  at: number;
  durationMs?: number;
  parentId?: string;
  status?: 'running' | 'completed' | 'failed' | 'cancelled';
  data?: unknown;
}
export interface RunDetail {
  version: 1;
  id: string;
  chatKey: string;
  startedAt: number;
  endedAt?: number;
  status: string;
  expiresAt: number;
  events: RunTraceEvent[];
  error?: string;
}

export interface TraceAttachment {
  type: 'trace-attachment';
  digest: string;
  url: string;
  mime: string;
  characters: number;
  bytes: number;
}
export function isTraceAttachment(value: unknown): value is TraceAttachment {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<TraceAttachment>;
  return item.type === 'trace-attachment' && typeof item.digest === 'string' &&
    /^[a-f0-9]{64}$/.test(item.digest) && typeof item.url === 'string' &&
    /^\/api\/run-details\/[a-zA-Z0-9_-]{1,100}\/attachments\/[a-f0-9]{64}$/.test(item.url) &&
    item.url.endsWith('/' + item.digest) && typeof item.mime === 'string' &&
    typeof item.bytes === 'number' && typeof item.characters === 'number';
}
