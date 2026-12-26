import type { StorageService } from './index.js';

/** Missing IDs on an indexed store must not trigger a full-history fallback. */
export function findStoredArchive(storage: Pick<StorageService, 'archiveById' | 'archives'>, id: string) {
  return storage.archiveById ? storage.archiveById(id) : storage.archives().find((a) => a.id === id);
}
