import type { StoredMessage } from '@qq-harness/contracts';

/** Memory is grounded in authored text, never a media caption, OCR, reply expansion or bot output. */
export function memoryEvidenceText(message: Pick<StoredMessage, 'text' | 'metadata' | 'self'>): string {
  if (message.self || message.metadata?.poke) return '';
  const segments = message.metadata?.segments;
  const authoredSegments = Array.isArray(segments);
  let text = authoredSegments
    ? segments.flatMap((segment: unknown) => {
        if (!segment || typeof segment !== 'object') return [];
        const value = segment as { type?: string; data?: { text?: unknown } };
        return value.type === 'text' && typeof value.data?.text === 'string' ? [value.data.text] : [];
      }).join('')
    : message.text;
  if (!authoredSegments) text = text.replace(/\[CQ:[^\]]*\]/gu, '')
    .replace(/\[(?:图片|表情图片|表情|视频|语音|音频|文件|动画表情|合并转发聊天记录|引用消息(?: #[^\]]*)?)\]/gu, '');
  return text
    .replace(/(?:data:[^\s,]+;base64,|base64:\/\/)[A-Za-z0-9+/=]+/gu, '')
    .replace(/\s+/gu, ' ').trim();
}

export function memoryTextMessage(message: StoredMessage): StoredMessage {
  const text = memoryEvidenceText(message);
  return {
    id: message.id, chatKey: message.chatKey, senderId: message.senderId,
    senderName: message.senderName, timestamp: message.timestamp,
    atMe: message.atMe, localId: message.localId, self: message.self, read: message.read,
    text, metadata: { segments: text ? [{ type: 'text', data: { text } }] : [] },
  };
}
