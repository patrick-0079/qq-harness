import type { RuntimeSlowOperation } from '@qq-harness/contracts';

/** Synchronous spans only; labels are code constants, never arguments or returned data. */
export function measureSyncOperation<T>(
  publish: (type: string, payload: RuntimeSlowOperation) => void,
  pluginId: string,
  operation: string,
  callback: () => T,
): T {
  const start = performance.now();
  try {
    return callback();
  } finally {
    const durationMs = performance.now() - start;
    if (durationMs >= 100) {
      try {
        publish('runtime.slow-operation', { at: Date.now(), pluginId, operation, durationMs });
      } catch {
        // A diagnostic observer cannot change transaction or policy behavior.
      }
    }
  }
}

/** Repository and storage ports are synchronous; preserve their receiver and thrown errors. */
export function instrumentSyncOperations<T extends object>(
  target: T,
  pluginId: string,
  prefix: string,
  publish: (type: string, payload: RuntimeSlowOperation) => void,
): T {
  for (const [name, method] of Object.entries(target)) {
    if (typeof method !== 'function') continue;
    Reflect.set(target, name, function (this: T, ...args: unknown[]) {
      return measureSyncOperation(publish, pluginId, `${prefix}.${name}`, () =>
        Reflect.apply(method, this, args),
      );
    });
  }
  return target;
}
