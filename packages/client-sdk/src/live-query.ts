import type { Query, QueryClient } from '@tanstack/react-query';

/** Plugins opt into exact event subscriptions through query meta, without shell business knowledge. */
export interface LiveQueryMeta extends Record<string, unknown> {
  events?: readonly string[];
  eventScope?: Record<string, string>;
}

export function createQueryEventInvalidator(client: QueryClient) {
  type Scope = Record<string, unknown>;
  const pending = new Map<string, Scope[]>();
  const trailing = new Set<Query>();
  const cache = client.getQueryCache();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let legacyTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  // A successful old response clears Query's invalidated flag. If it was already in flight
  // when a change arrived, queue exactly one fresh read after it settles instead of cancelling it.
  const unsubscribe = cache.subscribe(({ type, query }) => {
    if (!trailing.has(query)) return;
    if (type === 'removed') trailing.delete(query);
    if (type !== 'updated' || query.state.fetchStatus !== 'idle' || !trailing.delete(query)) return;
    queueMicrotask(() => {
      if (disposed || !query.isActive() || query.state.fetchStatus !== 'idle') return;
      void client.invalidateQueries({ predicate: (item) => item === query }, { cancelRefetch: false });
    });
  });
  const flush = () => {
    timer = undefined;
    const batch = new Map(pending);
    pending.clear();
    void client.invalidateQueries(
      {
        type: 'active',
        predicate: (query) => {
          const meta = query.meta as LiveQueryMeta | undefined;
          const matched =
            batch.has('hello') ||
            meta?.events?.some((type) => {
              const scopes = batch.get(type);
              return scopes?.some(
                (scope) =>
                  !meta.eventScope ||
                  Object.entries(meta.eventScope).every(
                    ([key, value]) => scope[key] === undefined || scope[key] === value,
                  ),
              );
            });
          if (!matched) return false;
          if (query.state.fetchStatus === 'fetching') {
            trailing.add(query);
            return false;
          }
          return true;
        },
      },
      { cancelRefetch: false },
    );
  };
  return {
    event(type: string, payload?: unknown) {
      if (disposed || ['heartbeat', 'log', 'run.trace'].includes(type)) return;
      const scopes = pending.get(type) ?? [];
      if (scopes.length < 100) {
        scopes.push(payload && typeof payload === 'object' ? (payload as Scope) : {});
      } else if (scopes.length === 100) scopes.push({}); // Overflow refreshes every scope for this type.
      pending.set(type, scopes);
      timer ??= setTimeout(flush, 250);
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
      disposed = true;
      unsubscribe();
      clearTimeout(timer);
      clearTimeout(legacyTimer);
      pending.clear();
      trailing.clear();
    },
  };
}
