import type { MemoryRecord, ScratchpadNote } from '@qq-harness/contracts';

/** Full documents/history belong to the management API; model tools retrieve bounded pages. */
export function memoryToolView(
  item: MemoryRecord | ScratchpadNote,
  offset = 0,
  limit = 1200,
  sourceOffset?: number,
) {
  const record = 'scope' in item;
  const text = item.text.slice(offset, offset + limit);
  return {
    id: item.id,
    revision: item.revision,
    tier: record ? item.tier : 'scratchpad',
    ...(record
      ? {
          scope: item.scope,
          personId: item.personId,
          key: item.key,
          title: item.document?.title,
          confidence: item.confidence,
        }
      : {}),
    text,
    expiresAt: item.expiresAt,
    offset,
    textLength: item.text.length,
    truncated: offset + text.length < item.text.length,
    ...(offset + text.length < item.text.length ? { nextOffset: offset + text.length } : {}),
    ...(sourceOffset === undefined
      ? {}
      : {
          sourceOffset,
          sourceCount: record ? item.sources.length : item.sourceIds.length,
          ...(record
            ? { sources: item.sources.slice(sourceOffset, sourceOffset + 10) }
            : { sourceIds: item.sourceIds.slice(sourceOffset, sourceOffset + 10) }),
        }),
  };
}
