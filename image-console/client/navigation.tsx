import { memo, type ReactNode } from 'react';
import { useFeed, type Counts } from './api.js';

const unfinished = ['queued', 'preparing', 'submitting', 'running', 'attention', 'unknown'];
const links = [
  ['/generate', '✦', '生图工作台'],
  ['/', '▤', '生成任务'],
  ['/balance', '◈', '渠道余额'],
  ['/settings', '⚙', '运行设置'],
] as const;
type Page = (typeof links)[number][0];

function Badge({ stats, watch }: { stats?: Counts; watch: boolean }) {
  const { data } = useFeed<Counts>(watch ? '/api/unfinished' : null, 3000);
  const counts = (stats ?? data)?.counts;
  const count = counts ? unfinished.reduce((sum, status) => sum + (counts[status] ?? 0), 0) : '—';
  return (
    <span
      id="nav-total"
      className="nav-count"
      title="未完成的生成任务"
      aria-label={count + ' 个未完成的生成任务'}
    >
      {count}
    </span>
  );
}

export const Sidebar = memo(function Sidebar({ page, stats }: { page: Page; stats?: Counts }) {
  return (
    <aside className="sidebar">
      <a className="brand" href="/">
        <span className="brand-icon">
          I<span>↗</span>
        </span>
        <span>
          image<span className="brand-sub">LOCAL CONSOLE</span>
        </span>
      </a>
      <p className="nav-caption">工作空间</p>
      {links.map(([path, icon, label]) => (
        <a
          key={path}
          className={'nav-item' + (page === path ? ' selected' : '')}
          href={path}
          title={label}
          aria-label={path === '/generate' ? '✦ 生图工作台' : undefined}
          aria-current={page === path ? 'page' : undefined}
        >
          <span aria-hidden={path !== '/generate'}>{icon}</span> {label}
          {path === '/' && <Badge stats={stats} watch={page === '/balance' || page === '/settings'} />}
        </a>
      ))}
      <a
        className="nav-item"
        title="LiblibAI 文档"
        href="https://resonate.feishu.cn/wiki/UAMVw67NcifQHukf8fpccgS5n6d"
        target="_blank"
        rel="noopener noreferrer"
      >
        <span>↗</span>LiblibAI 文档
      </a>
      <a
        className="nav-item"
        title="OpenAI 文档"
        href="https://developers.openai.com/api/docs/guides/image-generation"
        target="_blank"
        rel="noopener noreferrer"
      >
        <span>↗</span>OpenAI 文档
      </a>
      <div className="sidebar-note">
        <span className="local-dot" />
        本机工作空间
        <p>
          任务与记录保存在本地
          <br />
          关闭页面后，服务仍可运行。
        </p>
      </div>
      <div className="sidebar-footer">
        <span className="avatar">IC</span>
        <span>
          Image Console<small>Node.js · v1.0</small>
        </span>
      </div>
    </aside>
  );
});

export function Topbar({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="topbar">
      <span>
        工作空间 <span className="slash">/</span> <strong>{title}</strong>
      </span>
      {children ?? (
        <a href="/settings" className="text-button">
          供应商与代理设置 ↗
        </a>
      )}
    </header>
  );
}
