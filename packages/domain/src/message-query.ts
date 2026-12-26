import type { StorageService } from './index.js';
import type { StoredMessage } from '@qq-harness/contracts';

/** Source IDs and local IDs share the tool surface. Preserve the oldest-match rule. */
export function findStoredMessage(
  storage: Pick<StorageService, 'messages' | 'message' | 'messageBySourceId'>,
  chatKey: string,
  id: string,
  sourceOnly = false,
): StoredMessage | undefined {
  if (!storage.messageBySourceId || (!sourceOnly && !storage.message))
    return storage.messages(chatKey).find((m) => m.id === id || (!sourceOnly && String(m.localId) === id));
  const source = storage.messageBySourceId(chatKey, id);
  const localId = Number(id);
  const local =
    !sourceOnly && Number.isSafeInteger(localId) && localId > 0 && String(localId) === id
      ? storage.message!(chatKey, localId)
      : undefined;
  return source && local ? (source.localId < local.localId ? source : local) : (source ?? local);
}

/** Read text pages, yielding between them so large offsets never block the server in one scan. */
export async function visibleMessagePage(
  storage: Pick<StorageService, 'messages' | 'historyTextMessages'>,
  chatKey: string,
  allowed: (message: StoredMessage) => boolean,
  limit: number,
  offset = 0,
  signal?: AbortSignal,
): Promise<StoredMessage[]> {
  if (!storage.historyTextMessages) {
    const rows = storage.messages(chatKey).filter(allowed);
    return rows.slice(Math.max(0, rows.length - offset - limit), Math.max(0, rows.length - offset));
  }
  let beforeId: number | undefined,
    skipped = 0;
  const selected: StoredMessage[] = [];
  for (;;) {
    signal?.throwIfAborted();
    const page = storage.historyTextMessages(chatKey, { beforeId, limit: 128, includeUnread: true });
    if (!page.length) break;
    for (let i = page.length - 1; i >= 0; i--) {
      const row = page[i]!;
      if (!allowed(row)) continue;
      if (skipped++ < offset) continue;
      selected.push(row);
      if (selected.length === limit) return selected.reverse();
    }
    const next = page[0]!.localId;
    if (page.length < 128 || (beforeId !== undefined && next >= beforeId)) break;
    beforeId = next;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  return selected.reverse();
}
