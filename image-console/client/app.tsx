import { useCallback, useEffect, useState } from 'react';
import { api, messageOf, useFeed, useLoad } from './api.js';
import { Sidebar, Topbar } from './navigation.js';
import { TaskList, Metrics } from './task-list.js';
import { configured, type QueueSettings, type QueueState } from './tasks.js';
import { DetailDialog } from './detail.js';
import { CreateDialog, loadPresets } from './create.js';

const filters = [
  ['', '全部任务'],
  ['queued', '排队中'],
  ['active', '运行中'],
  ['succeeded', '已完成'],
  ['failed', '失败'],
  ['cancelled', '已取消'],
] as const;
const limit = 30;
function keyStatus(s?: QueueSettings) {
  if (!s) return 'LiblibAI / OpenAI';
  if (!configured(s)) return 'API · 待配置';
  return (
    [s.hasAccessKey && s.hasSecretKey && 'LiblibAI', s.hasOpenaiApiKey && 'OpenAI']
      .filter(Boolean)
      .join(' / ') + ' · 已配置'
  );
}

interface Filter {
  q: string;
  tag: string;
  status: string;
  offset: number;
}
const initial: Filter = { q: '', tag: '', status: '', offset: 0 };

export default function App() {
  const [query, setQuery] = useState<Filter>();
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState('');
  const [selected, setSelected] = useState('');
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ message: string }>();
  const notify = useCallback((message: string) => setToast({ message }), []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(undefined), 4500);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.has('settings')) {
      location.replace('/settings');
      return;
    }
    const q = params.get('q') ?? '',
      tag = params.get('tag') ?? '';
    setSearch(q);
    setTag(tag);
    setQuery({ ...initial, q, tag });
  }, []);
  useEffect(() => {
    if (!query || (query.q === search && query.tag === tag.trim())) return;
    const timer = setTimeout(() => setQuery({ ...query, q: search, tag: tag.trim(), offset: 0 }), 250);
    return () => clearTimeout(timer);
  }, [search, tag, query]);

  const { status, offset } = query ?? initial;
  const url = query
    ? '/api/state?' +
      new URLSearchParams({
        status,
        q: query.q,
        tag: query.tag,
        offset: String(offset),
        limit: String(limit),
      })
    : null;
  const { data, previous, refresh, error, reconnecting, pending } = useFeed<QueueState>(url, 8000, true);
  const presets = useLoad(loadPresets);
  const state = data ?? previous;
  const settings = state?.settings;
  const total = data?.total ?? 0;
  const canCreate = !!settings && !!presets.data;
  useEffect(() => {
    if (query && data && offset && offset >= total)
      setQuery({ ...query, offset: Math.max(0, Math.ceil(total / limit) - 1) * limit });
  }, [query, data, total, offset]);
  const create = () => {
    if (!settings || !canCreate) return;
    if (!configured(settings)) {
      location.assign('/settings');
      return;
    }
    setCreating(true);
  };
  const pause = async () => {
    if (!settings || busy) return;
    setBusy(true);
    try {
      await api('/api/settings', { method: 'PATCH', body: { paused: !settings.paused } });
      refresh();
    } catch (reason) {
      notify(messageOf(reason));
    } finally {
      setBusy(false);
    }
  };
  const retry = () => {
    if (presets.error) presets.retry();
    refresh();
  };
  return (
    <>
      <Sidebar page="/" stats={state?.stats} />
      <main>
        <Topbar title="生成任务">
          <div>
            <span id="connection" className={'connection' + (error ? ' offline' : '')}>
              {error || reconnecting ? '正在重连' : state ? '已连接' : '连接中'}
            </span>
            <button
              className={'api-chip' + (settings && configured(settings) ? ' ready' : '')}
              id="api-status"
              data-action="settings"
              onClick={() => location.assign('/settings')}
            >
              {keyStatus(settings)}
            </button>
          </div>
        </Topbar>
        <div className="workspace">
          <section className="page-heading">
            <div>
              <p className="eyebrow">GENERATION WORKSPACE</p>
              <h1>让每一次生成，有迹可循。</h1>
              <p className="subtitle">统一管理图片生成任务，掌握队列、进度与每一份输出。</p>
            </div>
            <button className="primary" id="new-task" disabled={!canCreate} onClick={create}>
              ＋ 新建任务
            </button>
          </section>
          {(presets.error || error) && (
            <div className="notice" role="alert">
              {presets.error ? '加载生成类型失败。' + presets.error : '任务列表刷新失败。' + error}
              <button type="button" className="text-button" onClick={retry}>
                重试
              </button>
            </div>
          )}
          <Metrics state={state} />
          <section className="tasks-panel">
            <div className="panel-heading">
              <div>
                <h2>
                  任务列表{' '}
                  <span id="list-total" className="count-tag">
                    {data?.total ?? '—'}
                  </span>
                </h2>
                <p>从提交到输出，实时查看完整生成过程。</p>
              </div>
              <div className="panel-buttons">
                <button id="pause-queue" className="secondary" disabled={!settings || busy} onClick={pause}>
                  {settings?.paused ? '▷ 恢复调度' : 'Ⅱ 暂停调度'}
                </button>
                <button
                  id="refresh"
                  className="icon-button"
                  title="刷新任务"
                  aria-label="刷新任务"
                  onClick={retry}
                >
                  ↻
                </button>
              </div>
            </div>
            <div className="list-controls">
              <div className="tabs" role="group" aria-label="筛选任务状态">
                {filters.map(([key, title]) => (
                  <button
                    className={status === key ? 'active' : ''}
                    aria-pressed={status === key}
                    data-filter={key}
                    key={key}
                    onClick={() => setQuery({ status: key, offset: 0, q: search, tag: tag.trim() })}
                  >
                    {title}
                  </button>
                ))}
              </div>
              <label className="search">
                <span>⌕</span>
                <input
                  id="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索标签、名称、提示词或 UUID"
                  aria-label="搜索任务"
                />
              </label>
            </div>
            <label className="search">
              任务标签
              <input
                id="tag-filter"
                value={tag}
                onChange={(e) => setTag(e.target.value)}
                placeholder="精确匹配，如 project:demo"
                aria-label="筛选任务标签"
              />
            </label>
            <TaskList tasks={data?.tasks} detail={setSelected} notify={notify} refresh={refresh} />
            <div className={'empty-state' + (data?.tasks.length ? ' hidden' : '')} id="empty-state">
              <span className="empty-icon">▧</span>
              <h3>
                {pending
                  ? '正在加载任务…'
                  : !data
                    ? '暂时无法连接本地服务'
                    : data.stats.total
                      ? '没有符合条件的任务'
                      : '从第一份创意开始'}
              </h3>
              <p>
                {!data
                  ? error
                  : data.stats.total
                    ? '尝试调整状态筛选或搜索关键词。'
                    : '新建任务后，系统会自动排队并跟踪生成过程。'}
              </p>
              <button className="secondary" data-action="new" disabled={!canCreate} onClick={create}>
                ＋ 新建任务
              </button>
            </div>
            <div className="table-footer">
              <span id="result-range">
                {total
                  ? '显示 ' +
                    (offset + 1) +
                    '–' +
                    (offset + (data?.tasks.length ?? 0)) +
                    '，共 ' +
                    total +
                    ' 个任务'
                  : pending
                    ? '加载中…'
                    : '0 个任务'}
              </span>
              <div>
                <span id="page-label">
                  {Math.floor(offset / limit) + 1} / {Math.max(1, Math.ceil(total / limit))}
                </span>
                <button
                  className="icon-button"
                  id="prev-page"
                  aria-label="上一页"
                  disabled={!offset || pending}
                  onClick={() => query && setQuery({ ...query, offset: Math.max(0, offset - limit) })}
                >
                  ‹
                </button>
                <button
                  className="icon-button"
                  id="next-page"
                  aria-label="下一页"
                  disabled={offset + limit >= total || pending}
                  onClick={() => query && setQuery({ ...query, offset: offset + limit })}
                >
                  ›
                </button>
              </div>
            </div>
          </section>
          <footer className="workspace-footer">
            <span>
              <span className="local-dot" /> SQLite 本地持久化 · 自动恢复队列
            </span>
            <span id="dispatch-note">
              {settings &&
                '提交间隔 ' +
                  settings.submitIntervalMs / 1000 +
                  's · 查询间隔 ' +
                  settings.pollIntervalMs / 1000 +
                  's'}
            </span>
          </footer>
        </div>
      </main>
      {presets.data && (
        <CreateDialog
          options={presets.data}
          open={creating}
          close={() => setCreating(false)}
          created={(count) => {
            setCreating(false);
            notify(count + ' 个任务已加入队列');
            if (query && offset) setQuery({ ...query, offset: 0 });
            else refresh();
          }}
        />
      )}
      {selected && (
        <DetailDialog
          key={selected}
          id={selected}
          close={() => setSelected('')}
          notify={notify}
          changed={refresh}
        />
      )}
      {toast && (
        <div id="toast" role="status" className="toast">
          {toast.message}
        </div>
      )}
    </>
  );
}
