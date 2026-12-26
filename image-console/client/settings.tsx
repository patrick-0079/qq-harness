import { useState, useEffect, type FormEvent } from 'react';
import { api, messageOf, useLoad, type Defaults, type Model } from './api.js';
import { Sidebar, Topbar } from './navigation.js';

const numbers = {
  maxConcurrency: [
    '最大并发任务数',
    1,
    100,
    '本地同时执行的任务数，默认 3。供应商的每分钟图片额度单独计算。',
  ],
  submitIntervalMs: ['提交间隔（毫秒）', 1000, 60000],
  pollIntervalMs: ['状态查询间隔（毫秒）', 1000, 60000],
  requestTimeoutMs: ['单次请求超时（毫秒）', 1000, 120000],
  taskTimeoutMs: [
    '任务监控提醒阈值（毫秒）',
    10000,
    86400000,
    '仅提示，达到下方任务执行超时后会失败并释放并发。',
  ],
  openaiTimeoutMs: [
    'OpenAI 生图请求超时（毫秒）',
    10000,
    3600000,
    '默认 600000（十分钟）。执行超时也会终止等待，不会自动重新提交。',
  ],
} as const;
type NumericKey = keyof typeof numbers;
type Runtime = Record<NumericKey, number> & {
  generationTimeoutMs: number;
  hasOpenaiApiKey: boolean;
  hasAccessKey: boolean;
  hasSecretKey: boolean;
  openaiProxy: string;
  liblibProxy: string;
  runtime: { host: string; port: number; directory: string };
};

async function loadSettings(signal: AbortSignal) {
  const [runtime, defaults, { models }] = await Promise.all([
    api<Runtime>('/api/settings', { signal }),
    api<Defaults>('/api/generation/settings', { signal }),
    api<{ models: Model[] }>('/api/models', { signal }),
  ]);
  return { runtime, defaults, models };
}

function ModelTable({ models }: { models: Model[] }) {
  return (
    <section className="settings-section">
      <h2>模型与价格</h2>
      <p className="help-text">LiblibAI 使用积分，OpenAI 使用美元费率。实际扣费以供应商结算为准。</p>
      <div className="table-scroll">
        <table aria-label="生图模型价格">
          <thead>
            <tr>
              <th>模型 / 档位</th>
              <th>支持能力</th>
              <th>价格 / 计费依据</th>
            </tr>
          </thead>
          <tbody id="model-prices">
            {models.map((model) => (
              <tr key={model.id}>
                <td>
                  {model.name} <small>{model.provider === 'openai' ? 'OpenAI' : 'LiblibAI'}</small>
                </td>
                <td>{[model.text && '文生图', model.image && '图生图'].filter(Boolean).join(' / ')}</td>
                <td>
                  {model.price}
                  {model.qualities && (
                    <>
                      <br />
                      质量选项 {model.qualities.join(' / ')}
                    </>
                  )}
                  {model.pricingSource?.startsWith('https://') && (
                    <>
                      {' '}
                      <a href={model.pricingSource} target="_blank" rel="noopener noreferrer">
                        官方价格
                      </a>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function SettingsFields({ runtime, defaults, models }: Awaited<ReturnType<typeof loadSettings>>) {
  const numberInput = (name: NumericKey) => {
    const [label, min, max, help] = numbers[name];
    return (
      <label>
        {label}
        <input type="number" name={name} min={min} max={max} required defaultValue={runtime[name]} />
        {help && <small>{help}</small>}
      </label>
    );
  };
  return (
    <>
      <section className="settings-section">
        <h2>运行参数</h2>
        <section className="startup-config">
          <h3>
            当前启动信息 <span className="optional">只读</span>
          </h3>
          <dl>
            <dt>监听地址</dt>
            <dd id="runtime-host">{runtime.runtime.host}</dd>
            <dt>端口</dt>
            <dd id="runtime-port">{runtime.runtime.port}</dd>
            <dt>数据目录</dt>
            <dd id="runtime-directory">{runtime.runtime.directory}</dd>
          </dl>
          <p className="help-text">通过 --host、--port、--data-dir 配置服务启动参数。</p>
        </section>
        <div className="field-grid">
          {numberInput('maxConcurrency')}
          {numberInput('submitIntervalMs')}
        </div>
        <div className="field-grid">
          {numberInput('pollIntervalMs')}
          {numberInput('requestTimeoutMs')}
        </div>
        {numberInput('taskTimeoutMs')}
        <label>
          任务执行超时（分钟）
          <input
            name="generationTimeoutMinutes"
            type="number"
            min="1"
            max="1440"
            step="1"
            required
            defaultValue={(runtime.generationTimeoutMs ?? 600000) / 60000}
          />
          <small>
            默认十分钟，从开始执行起算，不含排队；超时判失败并释放并发。已提交但费用未知时保留额度，不自动重新生成。
          </small>
        </label>
      </section>
      <section className="settings-section">
        <h2>API 凭证</h2>
        <h3>OpenAI</h3>
        <label>
          OpenAI 流量代理
          <input
            name="openaiProxy"
            defaultValue={runtime.openaiProxy ?? ''}
            placeholder="http://127.0.0.1:7897"
          />
          <small>留空直连，仅用于 OpenAI 请求。</small>
        </label>
        <p id="openai-credential-status" className="help-text">
          {runtime.hasOpenaiApiKey ? 'OpenAI API Key 已配置，留空保留' : 'OpenAI API Key 未配置'}
        </p>
        <label>
          OpenAI API Key
          <input
            name="openaiApiKey"
            type="password"
            autoComplete="new-password"
            placeholder="留空保留现有值"
          />
        </label>
        <label className="checkbox-label">
          <input name="clearOpenaiCredentials" type="checkbox" />
          清除本地 OpenAI API Key
        </label>
        {numberInput('openaiTimeoutMs')}
        <h3>LiblibAI</h3>
        <label>
          LiblibAI 流量代理
          <input
            name="liblibProxy"
            defaultValue={runtime.liblibProxy ?? ''}
            placeholder="留空直连，或 http://127.0.0.1:7897"
          />
          <small>用于 Liblib API、OSS 上传和结果图片下载。</small>
        </label>
        <p id="credential-status" className="help-text">
          {runtime.hasAccessKey && runtime.hasSecretKey ? 'API 密钥已配置，留空保留' : 'API 密钥未完整配置'}
        </p>
        <label>
          AccessKey
          <input name="accessKey" type="password" autoComplete="off" placeholder="留空保留现有值" />
        </label>
        <label>
          SecretKey
          <input name="secretKey" type="password" autoComplete="new-password" placeholder="留空保留现有值" />
        </label>
        <label>
          回调签名密钥
          <input
            name="callbackSecret"
            type="password"
            autoComplete="new-password"
            placeholder="留空保留现有值"
          />
          <small>通用完成通知的 HMAC-SHA256 签名。</small>
        </label>
        <p className="help-text">
          密钥保存在数据目录的 config.json，不会回显。启动参数优先于环境变量，其次使用本地配置。
        </p>
        <label className="checkbox-label">
          <input name="clearCredentials" type="checkbox" />
          清除本地 Liblib API 密钥
        </label>
      </section>
      <section className="settings-section">
        <h2>生成默认值</h2>
        <label>
          GPT Image 默认质量
          <select name="openaiQuality" defaultValue={defaults.openaiQuality}>
            <option value="auto">auto · 由模型决定</option>
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
            <option value="xhigh">xhigh · 仅 GPT Image 2.5</option>
            <option value="max">max · 仅 GPT Image 2.5</option>
          </select>
        </label>
        <p className="help-text">
          GPT Image 以美元 / token 计费。质量和尺寸影响用量，任务费用按返回用量估算，以 OpenAI
          账单为准。Liblib 积分独立统计。
        </p>
        <div className="field-grid">
          {(['text', 'image'] as const).map((mode) => {
            const key = mode === 'text' ? 'textModel' : 'imageModel';
            return (
              <label key={mode}>
                {mode === 'text' ? '默认文生图模型' : '默认图生图模型'}
                <select name={key} defaultValue={defaults[key]}>
                  {models
                    .filter((m) => m[mode])
                    .map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                </select>
              </label>
            );
          })}
        </div>
        <p className="help-text">
          画幅优先使用请求中指定的值，其次跟随参考图。都未提供时随机选择横版或竖版。
        </p>
        <label>
          生成请求提示词注入
          <textarea
            name="promptInjection"
            rows={4}
            maxLength={1000}
            defaultValue={defaults.promptInjection}
          />
          <small>标准生图接口强制追加到生成请求中，随任务归档。清空停止注入。</small>
        </label>
      </section>
      <ModelTable models={models} />
    </>
  );
}

export default function SettingsPage() {
  const load = useLoad(loadSettings);
  const [saved, setSaved] = useState<Awaited<ReturnType<typeof loadSettings>>>();
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const data = saved ?? load.data;
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !data) return;
    const fields = new FormData(event.currentTarget);
    const value = (name: string) => String(fields.get(name) ?? '');
    setBusy(true);
    setError('');
    let defaultsSaved = false;
    try {
      const defaults = await api<Defaults>('/api/generation/settings', {
        method: 'PATCH',
        body: {
          textModel: value('textModel'),
          imageModel: value('imageModel'),
          promptInjection: value('promptInjection'),
          openaiQuality: value('openaiQuality'),
        },
      });
      defaultsSaved = true;
      const runtime = await api<Runtime>('/api/settings', {
        method: 'PATCH',
        body: {
          ...Object.fromEntries(Object.keys(numbers).map((name) => [name, Number(value(name))])),
          generationTimeoutMs: Math.round(Number(value('generationTimeoutMinutes')) * 60000),
          openaiProxy: value('openaiProxy').trim(),
          liblibProxy: value('liblibProxy').trim(),
          accessKey: value('accessKey'),
          secretKey: value('secretKey'),
          callbackSecret: value('callbackSecret'),
          openaiApiKey: value('openaiApiKey'),
          clearCredentials: fields.has('clearCredentials'),
          clearOpenaiCredentials: fields.has('clearOpenaiCredentials'),
        },
      });
      setSaved({ runtime, defaults, models: data.models });
      setRevision((n) => n + 1);
      setDirty(false);
    } catch (reason) {
      setError((defaultsSaved ? '生成默认值已保存，其他设置保存失败。' : '') + messageOf(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Sidebar page="/settings" />
      <main>
        <Topbar title="运行设置">
          <div>
            <span className="connection" id="connection">
              {data ? '本地服务已连接' : load.error ? '暂时无法连接' : '连接中'}
            </span>
            <span className="api-chip" id="api-status">
              LiblibAI / OpenAI
            </span>
          </div>
        </Topbar>
        <div className="workspace settings-workspace">
          <section className="page-heading">
            <div>
              <p className="eyebrow">RUNTIME SETTINGS</p>
              <h1>运行设置</h1>
              <p className="subtitle">配置调度参数、模型和 API 凭证。</p>
            </div>
            <a className="secondary" href="/">
              返回任务列表
            </a>
          </section>
          <form
            id="settings-form"
            className="settings-page"
            onInput={() => {
              setDirty(true);
              setError('');
            }}
            onSubmit={save}
          >
            {!data && !load.error && <p role="status">正在读取设置…</p>}
            {data && (
              <fieldset className="form-fields" disabled={busy} key={revision}>
                <SettingsFields {...data} />
              </fieldset>
            )}
            <div className="settings-actions">
              {(load.error || error) && (
                <p id="settings-error" className="form-error" role="alert">
                  {load.error || error}
                </p>
              )}
              {load.error && (
                <button type="button" className="secondary" onClick={load.retry}>
                  重试
                </button>
              )}
              <span id="settings-status" role="status">
                {saved && !dirty && !error ? '设置已保存' : ''}
              </span>
              <button className="primary" type="submit" disabled={!data || busy}>
                {busy ? '正在保存…' : '保存设置'}
              </button>
            </div>
          </form>
        </div>
      </main>
    </>
  );
}
