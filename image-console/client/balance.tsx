import { useFeed } from './api.js';
import { Sidebar, Topbar } from './navigation.js';

interface Provider {
  id: string;
  status: string;
  unit: string;
  balance?: number | null;
  spent?: number | null;
  message?: string;
  note?: string;
  spendScope?: string;
  spentTaskCount?: number;
  unsettledTaskCount?: number;
  observedAt?: number;
  recordedAt?: number;
}
interface Balances {
  checkedAt: number;
  providers: Provider[];
}
const labels: Record<string, string> = {
  available: '已查询',
  stale: '上次记录',
  unsupported: '已消耗金额',
  unconfigured: '未配置',
  no_task: '已记录消耗',
  unavailable: '已记录消耗',
};

function BalanceCard({ id, data }: { id: 'openai' | 'liblib'; data?: Balances }) {
  const provider = data?.providers.find((item) => item.id === id);
  const openai = id === 'openai';
  const unit = provider?.unit ?? (openai ? 'USD' : '积分');
  const usd = unit === 'USD';
  const balance = Number.isFinite(provider?.balance);
  const amount = balance ? provider?.balance : provider?.spent;
  const label =
    balance || (!provider && !openai)
      ? 'API 账户剩余' + (usd ? '余额' : '积分')
      : usd
        ? '已消耗金额（估算）'
        : '已消耗积分';
  const date = provider?.observedAt
    ? '查询于 ' + new Date(provider.observedAt).toLocaleString()
    : provider?.recordedAt
      ? '上次任务记录于 ' + new Date(provider.recordedAt).toLocaleString()
      : data
        ? '消耗统计于 ' + new Date(data.checkedAt).toLocaleString()
        : '尚未查询';
  return (
    <section className="balance-card" id={id + '-card'} aria-labelledby={id + '-heading'}>
      <div className="balance-card-heading">
        <h2 id={id + '-heading'}>{openai ? 'OpenAI' : 'LiblibAI'}</h2>
        <span className="balance-status" id={id + '-status'} data-status={provider?.status}>
          {provider ? (labels[provider.status] ?? '暂不可用') : data ? '暂无记录' : '查询中'}
        </span>
      </div>
      <p className="balance-label" id={id + '-label'}>
        {label}
      </p>
      <div className="balance-amount">
        <strong id={id + '-amount'}>
          {typeof amount === 'number' && Number.isFinite(amount)
            ? amount.toLocaleString('zh-CN', { minimumFractionDigits: usd ? 6 : 0, maximumFractionDigits: 6 })
            : '—'}
        </strong>
        <span>{unit}</span>
      </div>
      <p className="balance-message" id={id + '-message'}>
        {provider ? (provider.message ?? '供应商返回的余额。') : data ? '暂无渠道数据' : '正在查询供应商…'}
      </p>
      <p className="balance-note" id={id + '-note'}>
        {provider
          ? [provider.note, provider.spendScope].filter(Boolean).join(' ')
          : openai
            ? '本地任务费用估算不代表账户可用余额。'
            : ''}
      </p>
      <p className="balance-note" id={id + '-consumption'}>
        {provider &&
          (provider.spentTaskCount ?? 0) +
            ' 个任务已记录消耗' +
            (provider.unsettledTaskCount
              ? ' · ' + provider.unsettledTaskCount + ' 个任务费用尚未确认，未计入合计'
              : '')}
      </p>
      <p className="balance-time" id={id + '-time'}>
        {date}
      </p>
      <a
        className="balance-link"
        href={
          openai
            ? 'https://platform.openai.com/settings/organization/billing/overview'
            : 'https://www.liblib.art/apis'
        }
        target="_blank"
        rel="noopener noreferrer"
      >
        {openai ? '打开 OpenAI 官方账单' : '打开 LiblibAI 控制台'} ↗
      </a>
    </section>
  );
}

export default function BalancePage() {
  const { data, error, pending, refresh, visible } = useFeed<Balances>('/api/balance', 60000, false, 20000);
  return (
    <>
      <Sidebar page="/balance" />
      <main>
        <Topbar title="渠道余额" />
        <div className="workspace balance-workspace">
          <section className="page-heading">
            <div>
              <p className="eyebrow">CHANNEL BALANCES</p>
              <h1>渠道余额与消耗</h1>
              <p>查看渠道余额，无法查询时展示已记录的消耗。</p>
            </div>
            <button
              id="refresh-balance"
              className="primary"
              type="button"
              disabled={pending}
              onClick={refresh}
            >
              立即刷新
            </button>
          </section>
          <div className="balance-refresh" role="status" aria-live="polite">
            <span id="refresh-status">
              {pending
                ? '正在查询…'
                : error
                  ? '刷新失败'
                  : data
                    ? '最近检查：' + new Date(data.checkedAt).toLocaleTimeString()
                    : '尚未查询'}
            </span>
            <span id="refresh-policy">
              {visible ? '页面可见时，每 60 秒刷新一次' : '页面已隐藏，暂停刷新'}
            </span>
          </div>
          {error && (
            <p id="balance-error" className="balance-error" role="alert">
              本次刷新失败。{data ? '已保留上次结果。' : ''}请检查本地服务，稍后会自动重试。
            </p>
          )}
          <div className="balance-grid">
            <BalanceCard id="liblib" data={data} />
            <BalanceCard id="openai" data={data} />
          </div>
        </div>
      </main>
    </>
  );
}
