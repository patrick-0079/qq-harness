import type { Archive, ArchiveSummary } from '@qq-harness/contracts';
import type { StorageService } from './index.js';

/** Missing IDs on an indexed store must not trigger a full-history fallback. */
export function findStoredArchive(storage: Pick<StorageService, 'archiveById' | 'archives'>, id: string) {
  return storage.archiveById ? storage.archiveById(id) : storage.archives().find((a) => a.id === id);
}

/** List responses must not copy traces, attachments or per-model billing details. */
export function summarizeArchive({
  id,
  chatKey,
  startedAt,
  endedAt,
  status,
  sent,
  mode,
  reason,
  usage,
}: Archive): ArchiveSummary {
  return {
    id,
    chatKey,
    startedAt,
    endedAt,
    status,
    sent: sent ?? 0,
    mode,
    reason,
    usage: { input: usage?.input ?? 0, output: usage?.output ?? 0 },
  };
}
