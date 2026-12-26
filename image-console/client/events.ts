interface Listener {
  changed: () => void;
  connection: (reconnecting: boolean) => void;
}

// List, filters and an open detail panel share one stream for the lifetime of the tab.
const listeners = new Set<Listener>();
let stream: EventSource | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let silence: ReturnType<typeof setTimeout> | undefined;
let delay = 500;
let lost = false;

function close() {
  clearTimeout(retry);
  clearTimeout(silence);
  stream?.close();
  stream = undefined;
}
function disconnect() {
  close();
  if (!listeners.size || document.hidden) return;
  lost = true;
  for (const consumer of listeners) consumer.connection(true);
  retry = setTimeout(connect, delay);
  delay = Math.min(delay * 2, 8000);
}
function touch() {
  clearTimeout(silence);
  silence = setTimeout(disconnect, 60000);
}
function connect() {
  close();
  if (document.hidden || !listeners.size) return;
  const source = new EventSource('/api/events?subscribe=changes');
  stream = source;
  silence = setTimeout(disconnect, 15000);
  source.onopen = () => {
    if (stream !== source) return;
    touch();
    delay = 500;
    for (const consumer of listeners) {
      consumer.connection(false);
      if (lost) consumer.changed();
    }
    lost = false;
  };
  source.onerror = () => {
    if (stream === source) disconnect();
  };
  source.addEventListener('heartbeat', () => {
    if (stream === source) touch();
  });
  source.addEventListener('change', () => {
    if (stream !== source) return;
    touch();
    for (const consumer of listeners) consumer.changed();
  });
}

export function subscribe(listener: Listener) {
  listeners.add(listener);
  listener.connection(lost);
  if (listeners.size === 1) {
    document.addEventListener('visibilitychange', connect);
    window.addEventListener('pagehide', close);
    window.addEventListener('online', connect);
    connect();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    close();
    delay = 500;
    lost = false;
    document.removeEventListener('visibilitychange', connect);
    window.removeEventListener('pagehide', close);
    window.removeEventListener('online', connect);
  };
}
