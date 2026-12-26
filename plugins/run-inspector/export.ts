import { isTraceAttachment } from '@qq-harness/contracts';

/** Rehydrate only for an explicit export; normal polling keeps binary bodies out of JSON. */
export async function hydrateTraceAttachments(value: unknown, read: (url: string) => Promise<string>): Promise<unknown> {
  const loaded = new Map<string, Promise<string>>();
  const visit = async (item: unknown): Promise<unknown> => {
    if (isTraceAttachment(item)) {
      if (!loaded.has(item.url)) loaded.set(item.url, read(item.url));
      return loaded.get(item.url)!;
    }
    if (Array.isArray(item)) return Promise.all(item.map(visit));
    if (!item || typeof item !== 'object') return item;
    return Object.fromEntries(await Promise.all(Object.entries(item).map(async ([key, v]) => [key, await visit(v)])));
  };
  return visit(value);
}
