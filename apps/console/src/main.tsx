import { Action } from '@qq-harness/client-sdk';
import { StrictMode, Suspense, startTransition, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  ClientHost,
  DialogHost,
  ClientHostProvider,
  PluginBoundary,
  Slot,
  DesignProvider,
  useHostVersion,
  createQueryEventInvalidator,
  type ClientPlugin,
} from '@qq-harness/client-sdk';
import type { PluginDto } from '@qq-harness/contracts';
import './style.css';
import './admin.css';
import './chat-admin.css';
import './polish.css';
import './layout.css';
import { ThemeSelector } from './theme.js';
import { Sidebar } from './sidebar.js';

// Built-ins only declare registrations here. React.lazy keeps each workspace and its styles off the startup path.
const modules = import.meta.glob<{ default: ClientPlugin }>('../../../plugins/*/client.tsx', { eager: true });
const host = new ClientHost(async (plugin) => {
  const entry = plugin.client!.entry;
  if (entry.startsWith('builtin:')) {
    const module = modules[`../../../plugins/${entry.slice(8)}/client.tsx`];
    if (!module) throw new Error('内置客户端入口不存在');
    return module.default;
  }
  if (!entry.startsWith('/api/plugin-assets/')) throw new Error('客户端插件入口不受信任');
  return ((await import(/* @vite-ignore */ entry)) as { default: ClientPlugin }).default;
});
function Shell() {
  const location = useLocation();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('qqh-nav-collapsed') === '1');
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 600px)').matches);
  useEffect(() => {
    const media = matchMedia('(max-width: 600px)');
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  // Small windows use icon navigation without overwriting the desktop choice.
  const navigationCollapsed = narrow || collapsed;
  useHostVersion();
  const [connection, setConnection] = useState('连接中');
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [restart, setRestart] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const invalidator = createQueryEventInvalidator(host.queries);
    let syncing = false;
    let syncPending = false;
    let greeted = false;
    let retry = 1000;
    let streamRevision = 0;
    let snapshotRevision: number | undefined;
    const schedule = (delay: number) => {
      clearTimeout(refresh);
      refresh = setTimeout(() => void sync(), delay);
    };
    const sync = async () => {
      if (abort.signal.aborted) return;
      if (syncing) {
        syncPending = true;
        return;
      }
      syncPending = false;
      syncing = true;
      try {
        const snapshot = await host.api.request<{ revision: number; plugins: PluginDto[] }>('/api/plugins', {
          signal: abort.signal,
        });
        abort.signal.throwIfAborted();
        snapshotRevision = snapshot.revision;
        await host.sync(snapshot.plugins);
        if (abort.signal.aborted) return;
        retry = 1000;
        // The initial route may be a split bundle. Keep the shell interactive while it resolves.
        startTransition(() => setReady(true));
        setError('');
        if (snapshotRevision < streamRevision) {
          streamRevision = 0;
          syncPending = true;
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          setError(error instanceof Error ? error.message : String(error));
          schedule(retry);
          retry = Math.min(retry * 2, 15000);
        }
      } finally {
        syncing = false;
        // A change may have arrived after the server took the snapshot.
        if (syncPending && !abort.signal.aborted) {
          clearTimeout(refresh);
          void sync();
        }
      }
    };
    setConnection('连接中');
    void sync();
    void host.api.events(
      (type, payload) => {
        if (type === 'hello') {
          setConnection('已连接');
          streamRevision = Number((payload as { revision?: number } | undefined)?.revision) || 0;
          // On startup the snapshot is already in flight. Only reconcile a real revision gap.
          if (!greeted) {
            greeted = true;
            if (!syncing && snapshotRevision !== undefined && snapshotRevision < streamRevision) schedule(50);
            return;
          }
        }
        if (type === 'plugins.changed' || type === 'hello') schedule(50);
        invalidator.event(type, payload);
      },
      abort.signal,
      {
        compact: true,
        onDisconnect: () => {
          // Include changes missed during an unsuccessful first connection.
          greeted = true;
          setConnection('正在重连');
        },
      },
    );
    return () => {
      abort.abort();
      clearTimeout(refresh);
      invalidator.dispose();
    };
  }, [restart]);
  const pages = host.listPages();
  return (
    <div className={`shell console-shell ${navigationCollapsed ? 'nav-collapsed' : ''}`}>
      <Sidebar
        pages={pages}
        collapsed={navigationCollapsed}
        connection={connection}
        onCollapse={
          narrow
            ? undefined
            : () => {
                setCollapsed(!collapsed);
                localStorage.setItem('qqh-nav-collapsed', collapsed ? '0' : '1');
              }
        }
      />
      <main className="console-main">
        <header className="console-header">
          <div className="console-breadcrumb">
            <span>工作台</span>
            <span aria-hidden="true">/</span>
            <h1>{pages.find((p) => p.value.path === location.pathname)?.value.title ?? '管理控制台'}</h1>
          </div>
          <div className="header-actions">
            <Slot point="shell.header.actions" />
            <ThemeSelector />
            <span className="pill">插件平台 v0.1</span>
          </div>
        </header>
        {error && (
          <div className="error" role="alert">
            {error}
            <Action
              onClick={() => {
                const token = document.querySelector<HTMLInputElement>('#token');
                if (token) sessionStorage.setItem('harness-token', token.value);
                setRestart((v) => v + 1);
              }}
            >
              保存令牌
            </Action>
            <input id="token" type="password" placeholder="管理令牌（若已配置）" aria-label="管理令牌" />
          </div>
        )}
        {[...host.errors].map(([id, message]) => (
          <div className="error" key={id}>
            {id}：{message}
          </div>
        ))}
        <div className="page">
          <Suspense fallback={<div aria-live="polite">加载页面…</div>}>
            {!ready ? (
              <div aria-live="polite">
                {error ? '页面初始化失败，请重试连接' : '正在初始化页面插件…'}
                <Action onClick={() => setRestart((v) => v + 1)}>重试加载</Action>
              </div>
            ) : (
              <Routes>
                {pages.map(({ owner, value }) => (
                  <Route
                    key={`${owner}/${value.id}`}
                    path={value.path}
                    element={
                      <PluginBoundary name={owner}>
                        <value.component />
                      </PluginBoundary>
                    }
                  />
                ))}
                <Route
                  path="*"
                  element={
                    pages[0] ? (
                      <Navigate to={pages[0].value.path} replace />
                    ) : (
                      <div className="empty">等待页面插件就绪…</div>
                    )
                  }
                />
              </Routes>
            )}
          </Suspense>
        </div>
      </main>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={host.queries}>
      <ClientHostProvider value={host}>
        <BrowserRouter>
          <DesignProvider>
            <Shell />
            <DialogHost />
          </DesignProvider>
        </BrowserRouter>
      </ClientHostProvider>
    </QueryClientProvider>
  </StrictMode>,
);
