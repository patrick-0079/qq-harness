import type { MemoryRecord, StoredMessage, ScratchpadNote } from '@qq-harness/contracts';
import { memoryEvidenceText } from '@qq-harness/domain';

/** Conservative structural audit; uncertain facts are quarantined for review, never erased. */
export function memoryQualityReasons(
  record: MemoryRecord,
  message: (chatKey: string, localId: number) => StoredMessage | undefined,
  note?: (id: string, revision: number) => ScratchpadNote | undefined,
): string[] {
  if (record.status !== 'active' || record.document?.role === 'persona' || record.origin === 'admin') return [];
  const reasons: string[] = [];
  if (/(?:data:[^\s,]+;base64,|base64:\/\/)[A-Za-z0-9+/=]{80,}/u.test(record.text)) reasons.push('embedded-media');
  if (record.confidence < 0.5) reasons.push('low-confidence');
  if (!record.sources.length) reasons.push('missing-provenance');
  else if (!record.sources.some(source => {
    if (source.noteId) {
      if (!note) return true;
      const entry = note(source.noteId, source.noteRevision!);
      if (!entry || entry.chatKey !== source.chatKey) return false;
      if (entry.authoredBy === 'user') return true;
      return entry.sourceIds.some(id => {
        const original = message(entry.chatKey, id);
        return !!original && !!memoryEvidenceText(original);
      });
    }
    const entry = source.localId ? message(source.chatKey, source.localId) : undefined;
    return !!entry && entry.senderId === source.senderId && !!memoryEvidenceText(entry);
  })) reasons.push('no-authored-text-source');
  if (/^(?:[\s\p{P}\p{S}]|哈|呵|嗯|啊|哦|好|收到|谢谢|测试|test|ok)+$/iu.test(record.text)) reasons.push('low-information');
  return reasons;
}
