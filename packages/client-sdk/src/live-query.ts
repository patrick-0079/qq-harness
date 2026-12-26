import type { QueryClient } from '@tanstack/react-query';

/** Plugins opt into exact event subscriptions through query meta, without shell business knowledge. */
export interface LiveQueryMeta extends Record<string, unknown> {
  events?: readonly string[];
  eventScope?: Record<string, string>;
}

export function createQueryEventInvalidator(client: QueryClient) {
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let legacyTimer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    const hashes = new Set(pending);
    pending.clear();
    void client.invalidateQueries(
      { type: 'active', predicate: (query) => hashes.has(query.queryHash) },
      { cancelRefetch: false },
    );
  };
  return {
    event(type: string, payload?: unknown) {
      if (['heartbeat', 'log', 'run.trace'].includes(type)) return;
      const scope = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
      for (const query of client.getQueryCache().getAll()) {
        if (!query.isActive()) continue;
        const meta = query.meta as LiveQueryMeta | undefined;
        if (
          type === 'hello' ||
          (meta?.events?.includes(type) &&
            Object.entries(meta.eventScope ?? {}).every(
              ([key, value]) => scope[key] === undefined || scope[key] === value,
            ))
        ) {
          pending.add(query.queryHash);
        }
      }
      if (pending.size && !timer) timer = setTimeout(flush, 250);
      // Existing plugins without event metadata retain bounded eventual refresh during migration.
      // Explicit empty subscriptions (e.g. immutable revisions) never join this fallback.
      if (type !== 'hello' && !legacyTimer)
        legacyTimer = setTimeout(() => {
          legacyTimer = undefined;
          void client.invalidateQueries(
            { type: 'active', predicate: (query) => query.meta?.events === undefined },
            { cancelRefetch: false },
          );
        }, 5000);
    },
    dispose() {
      clearTimeout(timer);
      clearTimeout(legacyTimer);
      pending.clear();
    },
  };
}
