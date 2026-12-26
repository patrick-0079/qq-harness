import type { StoredMessage } from '@qq-harness/contracts';
import { memoryEvidenceText } from '@qq-harness/domain';

/** Only the actual wake-up message can authorize automatic personal recall. */
export function mentionTrigger(
  focus: StoredMessage | undefined,
  input: { chatKey: string; proactive?: boolean; wake?: unknown },
) {
  if (
    !focus ||
    !input.chatKey.startsWith('group:') ||
    focus.chatKey !== input.chatKey ||
    input.proactive ||
    input.wake ||
    focus.self ||
    !focus.atMe ||
    focus.metadata?.poke
  )
    return;
  const selfId = String(focus.metadata?.selfId ?? '');
  const segments = focus.metadata?.segments;
  if (
    !/^\d+$/.test(selfId) ||
    !Array.isArray(segments) ||
    !segments.some((segment: unknown) => {
      if (!segment || typeof segment !== 'object') return false;
      const value = segment as { type?: string; data?: { qq?: unknown } };
      return value.type === 'at' && String(value.data?.qq) === selfId;
    })
  )
    return;
  return { senderId: focus.senderId, localId: focus.localId, text: memoryEvidenceText(focus).slice(0, 1000) };
}
