import { subscribe } from './events.js';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface Model {
  id: string;
  provider: string;
  name: string;
  text: boolean;
  image: boolean;
  qualities?: string[];
  outputFormats?: string[];
  complexities?: string[];
  markup?: boolean;
  pricingSource?: string;
  price: string;
}
export interface Defaults {
  textModel: string;
  imageModel: string;
  promptInjection: string;
  openaiQuality: string;
}
export interface Counts {
  counts: Record<string, number>;
}
export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface RequestOptions {
  body?: unknown;
  method?: 'POST' | 'PATCH';
  signal?: AbortSignal;
  timeout?: number;
}

export async function api<T>(
  url: string,
  { body, method, signal, timeout }: RequestOptions = {},
): Promise<T> {
  const deadline = AbortSignal.timeout(timeout ?? (body === undefined ? 15000 : 60000));
  const response = await fetch(url, {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    ...(body === undefined
      ? {}
      : {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          method: method ?? 'POST',
        }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error || '本地服务请求失败（' + response.status + '）');
  return data as T;
}

// Load static form options once. Live status updates must never reset unsaved edits.
export function useLoad<T>(loader: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void loader(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setData(value);
      },
      (reason) => {
        if (!controller.signal.aborted) setError(messageOf(reason));
      },
    );
    return () => controller.abort();
  }, [loader, attempt]);
  return { data, error, retry };
}

// Reuse unchanged JSON branches. Polling must not rebuild every row, image and open trace.
function share<T>(old: T | undefined, next: T): T {
  if (
    old === next ||
    old === null ||
    next === null ||
    typeof next !== 'object' ||
    typeof old !== 'object' ||
    Array.isArray(old) !== Array.isArray(next)
  )
    return next;
  const keys = Object.keys(next) as (keyof T)[];
  let same = Object.keys(old).length === keys.length;
  let copy: T | undefined;
  for (const key of keys) {
    const child = share(old[key], next[key]);
    if (child !== old[key]) same = false;
    if (child !== next[key]) {
      // State updaters can run more than once. Keep both inputs immutable.
      copy ??= (Array.isArray(next) ? next.slice() : { ...next }) as T;
      copy[key] = child;
    }
  }
  return same ? old : (copy ?? next);
}

interface Snapshot<T> {
  url: string;
  data?: T;
  error: string;
  pending: boolean;
}
export function useFeed<T>(url: string | null, intervalMs: number, live = false, timeout = 15000) {
  const [snapshot, setSnapshot] = useState<Snapshot<T>>();
  const [visible, setVisible] = useState(true);
  const [reconnecting, setReconnecting] = useState(false);
  const trigger = useRef<() => void>(() => {});
  const refresh = useCallback(() => trigger.current(), []);
  const change = useRef<() => void>(() => {});
  useEffect(() => {
    if (live) return subscribe({ changed: () => change.current(), connection: setReconnecting });
  }, [live]);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let busy = false,
      trailing = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;

    const schedule = () => {
      if (!controller.signal.aborted && !document.hidden && !timer) {
        timer = setTimeout(() => {
          timer = undefined;
          void read();
        }, 180);
      }
    };
    const read = async (queue = true) => {
      if (controller.signal.aborted || document.hidden) return;
      if (busy) {
        if (queue) trailing = true;
        return;
      }
      clearTimeout(timer);
      timer = undefined;
      busy = true;
      if (!live)
        setSnapshot((previous) => ({
          url,
          data: previous?.url === url ? previous.data : undefined,
          error: '',
          pending: true,
        }));
      try {
        const data = await api<T>(url, { signal: controller.signal, timeout });
        if (!controller.signal.aborted)
          setSnapshot((previous) => {
            const stable = share(previous?.url === url ? previous.data : undefined, data);
            return previous?.url === url && stable === previous.data && !previous.pending && !previous.error
              ? previous
              : { url, data: stable, error: '', pending: false };
          });
      } catch (error) {
        if (!controller.signal.aborted)
          setSnapshot((previous) => ({
            url,
            data: previous?.url === url ? previous.data : undefined,
            error: messageOf(error),
            pending: false,
          }));
      } finally {
        busy = false;
        if (trailing) {
          trailing = false;
          schedule();
        }
      }
    };
    const pause = () => {
      clearInterval(poll);
      clearTimeout(timer);
      timer = undefined;
    };
    const resume = () => {
      pause();
      setVisible(!document.hidden);
      if (document.hidden) return;

      void read();
      poll = setInterval(() => void read(false), intervalMs);
    };
    trigger.current = () => void read();
    change.current = schedule;
    resume();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pagehide', pause);
    return () => {
      controller.abort();
      pause();
      trigger.current = () => {};
      change.current = () => {};
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pagehide', pause);
    };
  }, [url, intervalMs, live, timeout]);
  const current = snapshot?.url === url ? snapshot : undefined;
  return {
    data: current?.data,
    previous: snapshot?.data,
    error: current?.error ?? '',
    pending: current?.pending ?? true,
    visible,
    reconnecting,
    refresh,
  };
}
