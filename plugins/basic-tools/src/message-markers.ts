import type { MessageSegment, StorageService } from '@qq-harness/domain';
import { findStoredMessage } from '@qq-harness/domain';

const stripControlNoise = (text: string) =>
  text
    .replace(/⟦[^⟧]*(?:⟧|$)/gu, '')
    .replace(/⟧/gu, '')
    .replace(/〖\s*(?:(?:reply|replay|at)\s*[:：]|@)[^〗]*(?:〗|$)/giu, '')
    .replace(/⦿\s*(?:(?:reply|replay|at)\s*[:：]|@)[^⦿]*(?:⦿|$)/giu, '');

/** A textual QQ mention is a fallback for models that ignore the marker syntax.
 * Never interpret addresses, links or code as requests to notify someone. */
function appendText(segments: MessageSegment[], text: string, group: boolean) {
  if (!text) return;
  if (/[<#\p{Ps}\p{So}\p{Sm}]\s*(?:reply|replay|at)\s*[:：;；=]/iu.test(text))
    throw Error('检测到未识别的控制标记，请改用 ⟦reply:消息ID⟧ 或 ⟦at:QQ号⟧ 后重试');
  if (!group) {
    segments.push({ type: 'text', data: { text } });
    return;
  }
  const protectedRanges = [
    ...text.matchAll(
      /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|(`+)[^\n]*?(?:\2|$)|(?:https?:\/\/|www\.)[^\s]+|[\w.!#$%&'*+/=?^`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/giu,
    ),
  ].map((match) => ({ start: match.index!, end: match.index! + match[0].length }));
  let cursor = 0;
  for (const match of text.matchAll(
    /(?<![A-Za-z0-9_@＠./:=?&#%+\-])[@＠]([1-9]\d{4,19})(?![A-Za-z0-9_]|\.[A-Za-z0-9])/gu,
  )) {
    const start = match.index!;
    if (protectedRanges.some((range) => start >= range.start && start < range.end)) continue;
    if (start > cursor) segments.push({ type: 'text', data: { text: text.slice(cursor, start) } });
    segments.push({ type: 'at', data: { qq: match[1]! } });
    cursor = start + match[0].length;
  }
  if (cursor < text.length) segments.push({ type: 'text', data: { text: text.slice(cursor) } });
}

/** Accept observed delimiter variants, but reject unrecognised control-like
 * syntax instead of delivering internal metadata as ordinary text. */
export function messageMarkers(input: string, chatKey: string, storage: Pick<StorageService, 'messages' | 'message' | 'messageBySourceId'>) {
  const segments: MessageSegment[] = [];
  let cursor = 0,
    replySeen = false;
  for (const match of input.matchAll(
    /⟦([^⟦⟧]*)⟧|〖(\s*(?:(?:reply|replay|at)\s*[:：]|@)[^〖〗]*)〗|⦿(\s*(?:(?:reply|replay|at)\s*[:：]|@)[^⦿]*)⦿/giu,
  )) {
    const before = stripControlNoise(input.slice(cursor, match.index));
    appendText(segments, before, chatKey.startsWith('group:'));
    cursor = match.index! + match[0].length;
    const marker = (match[1] ?? match[2] ?? match[3])!.trim();
    const command = /^(reply|replay|at)\s*(?:[:：]\s*)+([\s\S]*)$/iu.exec(marker);
    const name = command?.[1]?.toLowerCase();
    if (name === 'reply' || name === 'replay') {
      if (replySeen) continue;
      replySeen = true;
      const id = command![2]!.trim();
      const quoted = findStoredMessage(storage, chatKey, id);
      if (!quoted) throw Error('引用消息不属于当前会话');
      segments.unshift({ type: 'reply', data: { id: quoted.id } });
    } else if (name === 'at' || marker.startsWith('@')) {
      const qq = (name === 'at' ? command![2]! : marker.slice(1)).trim();
      if (!chatKey.startsWith('group:')) throw Error('私聊不能 @ 群成员');
      if (!/^[1-9]\d{0,19}$/.test(qq)) throw Error('@ 标记需要有效 QQ 号');
      segments.push({ type: 'at', data: { qq } });
    }
    // Unknown reserved markers are removed as well; they are never sent as text.
  }
  const tail = stripControlNoise(input.slice(cursor));
  appendText(segments, tail, chatKey.startsWith('group:'));
  const text = segments
    .filter((s) => s.type === 'text')
    .map((s) => String(s.data.text))
    .join('');
  if (!text.trim() && !segments.some((s) => s.type === 'at')) throw Error('移除控制标记后消息为空');
  return { text: text || '[提及成员]', segments, targeted: segments.some((s) => s.type !== 'text') };
}
