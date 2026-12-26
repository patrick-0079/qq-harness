export interface EventStreamOptions {
  /** Refresh subscribers need event names and scopes only. Full streams remain the default. */
  compact?: boolean;
  onDisconnect?: () => void;
}

type Listener = (type: string, payload?: unknown) => void;
const maxFrame = 2 * 1024 * 1024;

function decode(event: string): unknown {
  const data = event
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
  try {
    const parsed: unknown = JSON.parse(data);
    return parsed && typeof parsed === 'object' && 'payload' in parsed ? parsed.payload : parsed;
  } catch {
    // Even a malformed payload can trigger a broad refresh.
    return undefined;
  }
}

async function readStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onEvent: Listener,
  activity: () => void,
) {
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder();
    let buffer = '';
    let endedWithCR = false;
    let greeted = false;
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done || signal.aborted) break;
      let decoded = decoder.decode(chunk.value, { stream: true });
      if (!decoded) continue;
      // CRLF can straddle network chunks, including the event terminator.
      if (endedWithCR && decoded.startsWith('\n')) decoded = decoded.slice(1);
      endedWithCR = decoded.endsWith('\r');
      buffer += decoded.replace(/\r\n?/g, '\n');
      let index: number;
      while (!signal.aborted && (index = buffer.indexOf('\n\n')) >= 0) {
        if (index > maxFrame) throw new Error('SSE 消息过大');
        const event = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const type = /^event:\s*(.+)$/m.exec(event)?.[1];
        if (!type) continue;
        activity();
        // Older servers may omit hello. Emit it once, preserving the real revision if present.
        if (!greeted) {
          greeted = true;
          onEvent('hello', type === 'hello' ? decode(event) : undefined);
        }
        if (!signal.aborted && type !== 'hello' && type !== 'heartbeat') onEvent(type, decode(event));
      }
      if (buffer.length > maxFrame) throw new Error('SSE 消息过大');
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function retryAfter(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      globalThis.removeEventListener?.('online', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
    globalThis.addEventListener?.('online', finish, { once: true });
  });
}

export async function streamEvents(
  token: () => string,
  onEvent: Listener,
  signal: AbortSignal,
  options: EventStreamOptions,
) {
  let delay = 500;
  while (!signal.aborted) {
    const timeout = new AbortController();
    const attempt = AbortSignal.any([signal, timeout.signal]);
    let timer = setTimeout(() => timeout.abort(), 15000);
    let deadline = Date.now() + 15000;
    const check = () => {
      if (Date.now() >= deadline) timeout.abort();
    };
    const activity = () => {
      // A silent connection can survive a sleep/wake cycle without EOF. Allow three missed heartbeats.
      delay = 500;
      deadline = Date.now() + 45000;
      clearTimeout(timer);
      timer = setTimeout(() => timeout.abort(), 45000);
    };
    globalThis.document?.addEventListener('visibilitychange', check);
    try {
      const value = token();
      const response = await fetch('/api/events', {
        signal: attempt,
        headers: {
          ...(value ? { Authorization: 'Bearer ' + value } : {}),
          ...(options.compact ? { 'X-Harness-Events': 'refresh' } : {}),
        },
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => {});
        throw new Error('SSE HTTP ' + response.status);
      }
      await readStream(response.body, attempt, onEvent, activity);
    } catch {
      // EOF, timeout and network failures have the same recovery path.
    } finally {
      clearTimeout(timer);
      globalThis.document?.removeEventListener('visibilitychange', check);
    }
    if (signal.aborted) return;
    options.onDisconnect?.();
    if (signal.aborted) return;
    await retryAfter(delay, signal);
    delay = Math.min(8000, delay * 2);
  }
}
