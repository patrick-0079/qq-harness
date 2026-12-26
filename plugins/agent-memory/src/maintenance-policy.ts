import { createHash } from 'node:crypto';
import type { MemoryRecord, MemoryRequest, StoredMessage } from '@qq-harness/contracts';

export const maintenanceLimits = {
  candidates: 12,
  context: 18,
  shortContext: 6,
  callsPerRound: 8,
  callsPerTask: 24,
  inspections: 8,
  inspectionCharacters: 24000,
  modelAttempts: 8,
  outputTokens: 8192,
  shortOutputTokens: 2048,
  shortTruncationRetryTokens: 4096,
  documentOutputTokens: 4096,
  finishOutputTokens: 1536,
  finishSummary: 240,
  finishClarification: 400,
  evidence: 48,
  text: 1600,
  prompt: 48000,
  history: 160,
  historyBytes: 240000,
};
export type CandidateDisposition = 'keep' | 'merge' | 'discard' | 'defer' | 'conflict';
export type MemorySourceIssue =
  | 'source_unavailable'
  | 'scope_mismatch'
  | 'person_source'
  | 'person_membership'
  | 'missing_evidence'
  | 'evidence_requirement'
  | 'media_content';
/** A rejected proposal is still a failure; automatic maintenance must not pay to finish it repeatedly. */
export class MemorySourceError extends Error {
  constructor(
    readonly issue: MemorySourceIssue,
    message: string,
  ) {
    super(message);
    this.name = 'MemorySourceError';
  }
}
export interface CandidateReview {
  chatKey: string;
  tier: string;
  id: string;
  revision: number;
  action: CandidateDisposition;
  at: number;
  retryAt?: number;
}
export const reviewKey = (chatKey: string, tier: string, record: Pick<MemoryRecord, 'id' | 'revision'>) =>
  `${chatKey}:${tier}:${record.id}:${record.revision}`;
export const sameSubject = (
  a: Pick<MemoryRecord, 'scope' | 'personId'>,
  b: Pick<MemoryRecord, 'scope' | 'personId'>,
) => a.scope === b.scope && a.personId === b.personId;
export const normalizedFact = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/[\s\p{P}]+/gu, '')
    .toLowerCase();
/** Only discard unambiguous noise. Statements, numbers and mixed sentences still reach the model. */
export const isMemoryNoise = (text: string) => {
  const value = normalizedFact(text);
  return !value || /^(哈+|呵+|嗯+|哦+|啊+|好+|ok|收到|谢谢|早安|晚安|测试|test)+$/iu.test(value);
};
export const factFingerprint = (text: string) =>
  createHash('sha256').update(normalizedFact(text)).digest('hex');
export function candidateDue(review: CandidateReview | undefined, now = Date.now()) {
  return !review || (review.action === 'defer' && (review.retryAt ?? 0) <= now);
}
export function compactTaskHistory(tasks: MemoryRequest[]) {
  const active = tasks.filter((t) => t.status === 'queued' || t.status === 'running');
  const recent: MemoryRequest[] = [];
  let bytes = 2; // JSON array brackets; each subsequent item also contributes a comma.
  for (const original of tasks.filter((t) => t.status !== 'queued' && t.status !== 'running').reverse()) {
    const task = {
      ...original,
      // Retryable tasks must retain the exact request; only completed work is summarized.
      instruction:
        original.status === 'completed' ? original.instruction.slice(0, 800) : original.instruction,
      summary: original.summary?.slice(0, 800),
      error: original.error?.slice(0, 800),
      changes: original.changes
        .slice(0, 24)
        .map((c) => ({ ...c, before: c.before?.slice(0, 200), after: c.after?.slice(0, 200) })),
    };
    const size = Buffer.byteLength(JSON.stringify(task), 'utf8') + (recent.length ? 1 : 0);
    if (recent.length >= maintenanceLimits.history || bytes + size > maintenanceLimits.historyBytes) break;
    recent.push(task);
    bytes += size;
  }
  return [...recent.reverse(), ...active];
}
export function memoryPreview(record: MemoryRecord, length = maintenanceLimits.text) {
  return {
    id: record.id,
    revision: record.revision,
    scope: record.scope,
    personId: record.personId,
    key: record.key,
    tier: record.tier,
    title: record.document?.title,
    text: record.text.slice(0, length),
    truncated: record.text.length > length,
    confidence: record.confidence,
    importance: record.importance,
    expiresAt: record.expiresAt,
    sourceCount: record.sources.length,
  };
}
/** Confidence reflects evidence diversity; repeated model summaries do not count as new evidence. */
export function assessEvidence(input: {
  text: string;
  tier: string;
  importance: number;
  direct: StoredMessage[];
  inherited: MemoryRecord[];
  explicit: boolean;
  manualNote: boolean;
}): { confidence: number; error?: string; sourceIssue?: MemorySourceIssue } {
  if (isMemoryNoise(input.text)) return { confidence: 0, error: '寒暄、复读、占位和无信息内容不能成为记忆' };
  if (/data:[^\s;,]+;base64,|\[CQ:|\[(?:图片|表情|语音|视频|文件)\]/i.test(input.text))
    return {
      confidence: 0,
      error: '记忆只接受原始用户纯文本，不能包含媒体占位或编码内容',
      sourceIssue: 'media_content',
    };
  const unique = [...new Map(input.direct.map((m) => [`${m.id}:${m.senderId}`, m])).values()];
  const trusted = input.manualNote || input.inherited.some((r) => r.origin === 'admin' && !r.sensitive);
  if (!input.explicit && !unique.length && !trusted)
    return { confidence: 0, error: '缺少可核验的原始用户纯文本证据', sourceIssue: 'missing_evidence' };
  if (!input.explicit && input.importance < 0.35) return { confidence: 0, error: '低价值临时闲聊不进入记忆' };
  if (!input.explicit && !trusted && input.tier !== 'short' && unique.length < 2)
    return {
      confidence: 0,
      error: '中长期记忆需要至少两条独立原始文本证据，单次表达请保留短期或defer',
      sourceIssue: 'evidence_requirement',
    };
  if (!input.explicit && !trusted && input.tier === 'long') {
    const times = unique.map((m) => m.timestamp);
    if (input.importance < 0.65 || Math.max(...times) - Math.min(...times) < 86400000)
      return {
        confidence: 0,
        error: '长期记忆需要跨日重复支持且重要度至少0.65，不能机械升级',
        sourceIssue: 'evidence_requirement',
      };
  }
  return { confidence: input.explicit ? 0.9 : trusted ? 0.85 : Math.min(0.9, 0.55 + unique.length * 0.1) };
}
