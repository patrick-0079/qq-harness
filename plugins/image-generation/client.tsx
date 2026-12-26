import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Navigate } from 'react-router-dom';
import {
  Action,
  Toggle,
  defineClientPlugin,
  useHost,
  useUnsavedChanges,
  type SlotProps,
} from '@qq-harness/client-sdk';
import {
  imageQuotaSchema,
  defaultPersonaImageInstruction,
  type ImageAsset,
  type ImageGenerationStatus,
  type ImageModelInfo,
  type ImageQuota,
  type ChatImageGeneration,
  type ImageGenerationSettings,
} from '@qq-harness/contracts';

function useImageModels() {
  const host = useHost();
  return (
    useQuery({
      queryKey: ['image-generation', 'models'],
      queryFn: ({ signal }) =>
        host.api.request<{ models: ImageModelInfo[] }>('/api/image-generation/models', { signal }),
    }).data?.models ?? []
  );
}
function TaskProgress({ task }: { task: ImageGenerationStatus['tasks'][number] }) {
  if (task.state === 'queued') return <>排队第 {task.queuePosition ?? '—'} 位</>;
  if (task.state === 'failed' || task.state === 'cancelled') return <>—</>;
  if (task.partialImages && task.state !== 'succeeded')
    return <>生成中 · 已收到 {task.partialImages} 幅预览</>;
  const phases: Record<number, string> = { 1: '供应商排队', 2: '生成中', 3: '生成完成，待审核', 4: '审核中' };
  const label =
    task.state === 'preparing'
      ? '准备参考图'
      : task.state === 'submitting'
        ? '提交模型'
        : (phases[task.providerStatus ?? 0] ?? '供应商未提供百分比');
  return (
    <>
      <progress
        aria-label={`任务 ${task.id} 生图进度`}
        max={1}
        value={task.state === 'succeeded' ? 1 : task.progress}
      />
      <span>{task.progress !== undefined ? `${Math.round(task.progress * 100)}%` : label}</span>
    </>
  );
}
function QuotaStatus({ chatKey, observe = true }: { chatKey?: string; observe?: boolean }) {
  const imageModels = useImageModels();
  const host = useHost();
  const { data, error } = useQuery({
    queryKey: ['image-generation', 'status', chatKey],
    refetchInterval: 5000,
    queryFn: ({ signal }) =>
      host.api.request<ImageGenerationStatus>(
        '/api/image-generation/status' + (chatKey ? '?chatKey=' + encodeURIComponent(chatKey) : ''),
        { signal },
      ),
  });
  if (!data) return <p>{error?.message ?? '加载生图额度…'}</p>;
  return (
    <div className="form-stack">
      {observe && (
        <div className="row" aria-label="生图队列概况">
          <strong>
            全局生图并发上限 {data.queue.concurrency}（全局执行中 {data.queue.active}）
          </strong>
          <span>
            本会话：执行中 {data.queue.chatActive ?? 0}，等待执行 {data.queue.chatQueued ?? 0} 个任务
          </span>
        </div>
      )}
      <p className="muted">
        {data.backend === 'mock'
          ? '当前为演示生图：返回测试图片，额度为模拟计数，不调用真实模型。'
          : '当前接入 LiblibAI 开放平台。'}{' '}
        {data.reason}
      </p>
      <div className="table-wrap">
        <table aria-label="生图额度">
          <thead>
            <tr>
              <th>范围</th>
              <th>已用任务（含预占）</th>
              <th>处理中 / 待确认</th>
              <th>剩余</th>
              <th>恢复时间</th>
            </tr>
          </thead>
          <tbody>
            {(
              [['全局', data.global], ...(data.chat ? [['本会话', data.chat]] : [])] as [
                string,
                ImageGenerationStatus['global'],
              ][]
            ).map(([label, q]) => (
              <tr key={label}>
                <td>{label}</td>
                <td>{q.configured ? `${q.used} / ${q.maxImages}` : '未配置'}</td>
                <td>{q.pending}</td>
                <td>{q.remaining}</td>
                <td>
                  {q.retryAt
                    ? new Date(q.retryAt).toLocaleString()
                    : q.configured && !q.remaining && q.pending
                      ? '待预占任务确认'
                      : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {observe && data.tasks.length > 0 && (
        <details open>
          <summary>最近生图任务</summary>
          <div className="table-wrap">
            <table aria-label="最近生图任务">
              <thead>
                <tr>
                  <th>任务 ID</th>
                  <th title="按浏览器本地时间显示">提交时间</th>
                  <th>模型</th>
                  <th>生成状态</th>
                  <th>队列与进度</th>
                  <th>积分 / 费用</th>
                  <th>发送状态</th>
                  <th>异步回调</th>
                  <th>本地归档</th>
                  <th>失败原因</th>
                </tr>
              </thead>
              <tbody>
                {data.tasks.map((t) => (
                  <tr key={t.id}>
                    <td>{t.id}</td>
                    <td>
                      <time dateTime={new Date(t.submittedAt).toISOString()} style={{ whiteSpace: 'nowrap' }}>
                        {new Date(t.submittedAt).toLocaleDateString('zh-CN')}
                        <br />
                        {new Date(t.submittedAt).toLocaleTimeString('zh-CN', { hour12: false })}
                      </time>
                    </td>
                    <td>{imageModels.find((m) => m.id === t.model)?.name ?? t.model}</td>
                    <td>
                      {
                        {
                          reserved: '预占',
                          queued: '排队中',
                          preparing: '准备 / 上传参考图',
                          submitting: t.provider === 'openai' ? '生成中' : '提交中',
                          pending: '处理中',
                          unknown: '待确认',
                          succeeded: '成功',
                          failed: '失败',
                          cancelled: '已取消',
                        }[t.state]
                      }
                    </td>
                    <td>
                      <TaskProgress task={t} />
                    </td>
                    <td>
                      {t.provider === 'openai' ? (
                        <span
                          title={
                            t.usage
                              ? `输入 ${t.usage.input_tokens ?? '?'} / 输出 ${t.usage.output_tokens ?? '?'} token`
                              : '用量尚未确认'
                          }
                        >
                          {t.costUSD == null ? '美元费用待确认' : `约 $${t.costUSD.toFixed(6)}`}
                        </span>
                      ) : (
                        (t.pointsCost ?? '待确认')
                      )}
                    </td>
                    <td>
                      {t.state === 'failed' && t.delivery === 'sent'
                        ? '失败通知已发送'
                        : { none: '未发送', sending: '发送中', sent: '已发送', unknown: '发送待确认' }[
                            t.delivery
                          ]}
                    </td>
                    <td>
                      {t.delivery === 'sent'
                        ? t.state === 'failed'
                          ? '已通知失败'
                          : '已完成'
                        : t.state === 'failed'
                          ? '生成失败'
                          : t.delivery === 'unknown'
                            ? '停止自动重发'
                            : t.autoSend
                              ? t.state === 'succeeded'
                                ? '等待后台发送'
                                : '等待生成完成'
                              : '未启用 / 已取消'}
                    </td>
                    <td>
                      {t.archiveError
                        ? '保存待重试'
                        : t.archived
                          ? '图片及提示词已保存'
                          : t.state === 'failed'
                            ? '仅请求记录'
                            : '等待生成结果'}
                    </td>
                    <td>
                      {t.failure ? (
                        <>
                          <span>
                            {
                              (
                                {
                                  prepare: '准备',
                                  submit: '提交',
                                  provider: '供应商生成',
                                  query: '查询',
                                  archive: '本地归档',
                                  delivery: 'QQ 发送',
                                  unknown: '旧版记录',
                                } as Record<string, string>
                              )[t.failure.stage]
                            }{' '}
                            · {t.failure.code}
                          </span>
                          <div>{t.failure.message}</div>
                        </>
                      ) : t.state === 'failed' ? (
                        '旧版本未保存具体原因'
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
      {observe && !data.tasks.length && <p className="muted">本会话暂无生图任务</p>}
    </div>
  );
}
interface LocalPolicy {
  failureThreshold: number;
  enabled: boolean;
  quota: ImageQuota | null;
  chatQuota: ImageQuota | null;
  agentPrompts: { generate: string; query: string };
  console: ImageGenerationSettings['console'];
  consoleUrl: string;
}
function ConsoleLink() {
  const host = useHost();
  const { data } = useQuery({
    queryKey: ['image-generation', 'service'],
    queryFn: ({ signal }) =>
      host.api.request<{ consoleUrl: string }>('/api/image-generation/service', { signal }),
  });
  return data?.consoleUrl ? (
    <>
      <a href={data.consoleUrl} target="_blank" rel="noopener noreferrer">
        打开 Image Console 运行设置
      </a>
      <span> · </span>
      <a href={new URL('/generate', data.consoleUrl).href} target="_blank" rel="noopener noreferrer">
        打开生图工作台
      </a>
    </>
  ) : (
    <span>Image Console 尚未连接</span>
  );
}
function QuotaFields({
  label,
  value,
  onChange,
}: {
  label: string;
  value: ImageQuota | null;
  onChange(value: ImageQuota): void;
}) {
  return (
    <div className="form-grid">
      <label>
        {label}窗口（分钟）
        <input
          type="number"
          min="1"
          max="525600"
          aria-label={label + '窗口（分钟）'}
          value={value?.windowMinutes || ''}
          onChange={(e) =>
            onChange({ windowMinutes: Number(e.target.value), maxImages: value?.maxImages ?? 0 })
          }
        />
      </label>
      <label>
        {label}上限（张）
        <input
          type="number"
          min="1"
          max="100000"
          aria-label={label + '上限（张）'}
          value={value?.maxImages || ''}
          onChange={(e) =>
            onChange({ windowMinutes: value?.windowMinutes ?? 0, maxImages: Number(e.target.value) })
          }
        />
      </label>
    </div>
  );
}
function AgentPrompts({
  value,
  onChange,
}: {
  value: LocalPolicy['agentPrompts'];
  onChange(value: LocalPolicy['agentPrompts']): void;
}) {
  return (
    <>
      <label>
        Agent 生图能力提示词
        <textarea
          aria-label="Agent 生图能力提示词"
          rows={7}
          maxLength={6000}
          value={value.generate}
          onChange={(e) => onChange({ ...value, generate: e.target.value })}
        />
      </label>
      <label>
        Agent 任务查询提示词
        <textarea
          aria-label="Agent 任务查询提示词"
          rows={3}
          maxLength={6000}
          value={value.query}
          onChange={(e) => onChange({ ...value, query: e.target.value })}
        />
      </label>
      <p className="muted">仅向已开启且对应工具可用的会话注入，清空停止注入。</p>
    </>
  );
}
function GlobalSettings() {
  const host = useHost();
  const [draft, setDraft] = useState<LocalPolicy>(),
    [dirty, setDirty] = useState(false),
    [notice, setNotice] = useState('');
  useUnsavedChanges(dirty);
  const { data, error } = useQuery({
    queryKey: ['image-generation', 'config'],
    queryFn: ({ signal }) => host.api.request<LocalPolicy>('/api/image-generation/settings', { signal }),
  });
  useEffect(() => {
    if (data && !dirty) setDraft(data);
  }, [data, dirty]);
  if (!draft) return <p>{error?.message ?? '加载生图配置…'}</p>;
  const patch = (value: Partial<LocalPolicy>) => {
    setDraft({ ...draft, ...value });
    setDirty(true);
    setNotice('');
  };
  return (
    <section className="panel form-stack" aria-label="AI生图设置">
      <h3>AI生图 · QQ Harness 接入</h3>
      <ConsoleLink />
      <p className="muted">
        供应商密钥、模型、价格、生成请求提示词和并发由独立的 Image Console 管理。QQ 开关、额度和 Agent
        能力提示词在这里配置。
      </p>
      <form
        className="form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          if (
            draft.enabled &&
            (!imageQuotaSchema.safeParse(draft.quota).success ||
              !imageQuotaSchema.safeParse(draft.chatQuota).success)
          ) {
            setNotice('启用前请填写全局和默认会话额度');
            return;
          }
          void host.api
            .request<LocalPolicy>('/api/image-generation/settings', {
              method: 'PATCH',
              body: JSON.stringify({
                enabled: draft.enabled,
                failureThreshold: draft.failureThreshold,
                quota: draft.quota,
                chatQuota: draft.chatQuota,
                agentPrompts: draft.agentPrompts,
              }),
            })
            .then(async (saved) => {
              await host.queries.cancelQueries({ queryKey: ['image-generation', 'config'], exact: true });
              host.queries.setQueryData(['image-generation', 'config'], saved);
              setDraft(saved);
              setDirty(false);
              setNotice('QQ 生图配置已保存');
              void host.queries.invalidateQueries();
            })
            .catch((e) => setNotice(e.message));
        }}
      >
        <label className="toggle-row">
          启用全局生图
          <Toggle
            aria-label="启用全局生图"
            checked={draft.enabled}
            onChange={(e) => patch({ enabled: e.target.checked })}
          />
        </label>
        <QuotaFields label="全局生图" value={draft.quota} onChange={(quota) => patch({ quota })} />
        <QuotaFields
          label="默认会话生图"
          value={draft.chatQuota}
          onChange={(chatQuota) => patch({ chatQuota })}
        />
        <AgentPrompts value={draft.agentPrompts} onChange={(agentPrompts) => patch({ agentPrompts })} />
        <label>
          连续生图失败自动下线阈值
          <input
            aria-label="连续生图失败自动下线阈值"
            type="number"
            min={0}
            max={1000}
            value={draft.failureThreshold}
            onChange={(e) => patch({ failureThreshold: Number(e.target.value) })}
          />
        </label>
        <p className="muted">
          默认5次，0为关闭。跨会话按完成顺序统计本系统任务；成功或手动上线清零，取消不计失败。达到阈值自动下线；可用时调用运维插件报警接口，未安装则跳过通知。
        </p>
        <div className="row">
          <Action className="primary">保存 QQ 生图配置</Action>
          <span role="status">{notice}</span>
        </div>
      </form>
      <ConsoleStartup />
    </section>
  );
}
function ConsoleStartup() {
  const host = useHost();
  const [draft, setDraft] = useState<ImageGenerationSettings['console']>(),
    [dirty, setDirty] = useState(false),
    [notice, setNotice] = useState('');
  const { data } = useQuery({
    queryKey: ['image-generation', 'startup'],
    queryFn: ({ signal }) =>
      host.api.request<{ config: ImageGenerationSettings['console'] }>('/api/image-generation/service', {
        signal,
      }),
  });
  useUnsavedChanges(dirty);
  useEffect(() => {
    if (data && !dirty) setDraft(data.config);
  }, [data, dirty]);
  if (!draft) return null;
  const patch = (value: Partial<ImageGenerationSettings['console']>) => {
    setDraft({ ...draft, ...value });
    setDirty(true);
  };
  return (
    <details>
      <summary>Console 托管启动配置</summary>
      <form
        className="form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void host.api
            .request('/api/image-generation/service', { method: 'PATCH', body: JSON.stringify(draft) })
            .then(() => {
              setDirty(false);
              setNotice('启动配置已保存，下次重启 QQ Harness 生效');
              void host.queries.invalidateQueries({ queryKey: ['image-generation', 'startup'] });
            })
            .catch((e) => setNotice(e.message));
        }}
      >
        <label>
          Console 工程目录
          <input
            aria-label="Console 工程目录"
            value={draft.directory}
            onChange={(e) => patch({ directory: e.target.value })}
            placeholder="留空使用仓库内的 image-console"
          />
        </label>
        <label>
          Console 数据目录
          <input
            aria-label="Console 数据目录"
            value={draft.dataDirectory}
            onChange={(e) => patch({ dataDirectory: e.target.value })}
            placeholder="留空使用工程的 data 目录"
          />
        </label>
        <label>
          Console 端口
          <input
            aria-label="Console 端口"
            type="number"
            min="1"
            max="65535"
            value={draft.port}
            onChange={(e) => patch({ port: Number(e.target.value) })}
          />
        </label>
        <label className="toggle-row">
          随插件自动启动
          <Toggle
            aria-label="随插件自动启动"
            checked={draft.autoStart}
            onChange={(e) => patch({ autoStart: e.target.checked })}
          />
        </label>
        <div className="row">
          <Action className="primary">保存启动配置</Action>
          <span role="status">{notice}</span>
        </div>
      </form>
    </details>
  );
}
function PersonaImageField({
  chatKey,
  value,
  onChange,
  onBusy,
}: {
  chatKey: string;
  value: ChatImageGeneration['personaImage'];
  onChange(value: ChatImageGeneration['personaImage']): void;
  onBusy(value: boolean): void;
}) {
  const host = useHost();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const assetsKey = ['image-assets', chatKey];
  const { data: assets = [] } = useQuery({
    queryKey: assetsKey,
    queryFn: ({ signal }) =>
      host.api.request<ImageAsset[]>('/api/image-assets/' + encodeURIComponent(chatKey), { signal }),
  });
  const select = (assetId: string) => {
    onChange(assetId ? { assetId, instruction: value?.instruction ?? defaultPersonaImageInstruction } : null);
    setError('');
  };
  const upload = async (file: File) => {
    if (!file.size || file.size > 10 * 1024 * 1024) {
      setError('请选择10MB以内的图片');
      return;
    }
    setBusy(true);
    onBusy(true);
    setError('');
    const abort = new AbortController();
    controller.current = abort;
    try {
      const asset = await host.api.request<ImageAsset>('/api/image-assets/' + encodeURIComponent(chatKey), {
        method: 'POST',
        body: file,
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        signal: abort.signal,
      });
      abort.signal.throwIfAborted();
      select(asset.id);
      void host.queries.invalidateQueries({ queryKey: assetsKey });
    } catch (error) {
      if (!abort.signal.aborted) setError(error instanceof Error ? error.message : '上传失败');
    } finally {
      setBusy(false);
      onBusy(false);
    }
  };
  return (
    <fieldset className="form-stack" aria-label="机器人人设图" disabled={busy}>
      <legend>机器人人设图</legend>
      <p className="muted">
        此图代表机器人在本会话中的形象。生成自拍或“你正在做什么”的图片时可参考它，普通生图不会默认带入。上传或选择后保存本会话生图设置。
      </p>
      {value ? (
        <img
          alt="当前会话机器人人设图"
          src={'/api/image-assets/' + encodeURIComponent(chatKey) + '/' + value.assetId}
          style={{ maxWidth: '100%', width: 240, maxHeight: 280, objectFit: 'contain', borderRadius: 8 }}
        />
      ) : (
        <p>尚未设置人设图</p>
      )}
      <label>
        上传人设图
        <input
          aria-label="上传人设图"
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void upload(file);
          }}
        />
      </label>
      <p className="muted">支持 PNG、JPEG、WebP、GIF，最大10MB。</p>
      <label>
        从本会话图片选择
        <select
          aria-label="从本会话图片选择"
          value={value?.assetId ?? ''}
          onChange={(event) => select(event.target.value)}
        >
          <option value="">不使用人设图</option>
          {value && !assets.some((a) => a.id === value.assetId) && (
            <option value={value.assetId}>当前人设图</option>
          )}
          {assets.map((asset) => (
            <option key={asset.id} value={asset.id}>
              {asset.label || '会话图片'} · {asset.width}×{asset.height} ·{' '}
              {new Date(asset.createdAt).toLocaleString()}
            </option>
          ))}
        </select>
      </label>
      {value && (
        <>
          <label>
            人设图使用提示词
            <textarea
              aria-label="人设图使用提示词"
              rows={4}
              maxLength={2000}
              value={value.instruction}
              onChange={(event) => onChange({ ...value, instruction: event.target.value })}
            />
          </label>
          <p className="muted">仅生图开启时注入给 Agent；清空提示词可停止这段注入。</p>
          <Action type="button" onClick={() => onChange(null)}>
            清除人设图
          </Action>
        </>
      )}
      {busy && <p aria-live="polite">正在上传人设图…</p>}
      {error && (
        <p className="error" aria-live="polite">
          {error}
        </p>
      )}
    </fieldset>
  );
}
function ChatSettingsForm({ context }: SlotProps) {
  const chatKey = String(context.chatKey ?? 'default');
  return <ChatImageSettings key={chatKey} chatKey={chatKey} />;
}
function ChatImageSettings({ chatKey }: { chatKey: string }) {
  const host = useHost();
  const [draft, setDraft] = useState<ChatImageGeneration>(),
    [dirty, setDirty] = useState(false),
    [uploading, setUploading] = useState(false),
    [notice, setNotice] = useState('');
  useUnsavedChanges(dirty || uploading);
  const queryKey = ['image-generation', 'chat', chatKey];
  const { data } = useQuery({
    queryKey,
    enabled: chatKey !== 'default',
    queryFn: ({ signal }) =>
      host.api.request<ChatImageGeneration>('/api/image-generation/chat/' + encodeURIComponent(chatKey), {
        signal,
      }),
  });
  const { data: global } = useQuery({
    queryKey: ['image-generation', 'config'],
    queryFn: ({ signal }) => host.api.request<LocalPolicy>('/api/image-generation/settings', { signal }),
  });
  useEffect(() => {
    if (data && !dirty) setDraft(data);
  }, [data, dirty]);
  if (chatKey === 'default')
    return <p>生图默认关闭，请选择具体会话后开启；默认额度和提示词在设置 → 模型接入中配置。</p>;
  if (!draft) return <p>加载会话生图配置…</p>;
  const patch = (value: Partial<ChatImageGeneration>) => {
    setDraft({ ...draft, ...value });
    setDirty(true);
    setNotice('');
  };
  return (
    <section className="form-stack" aria-label="会话AI生图">
      <h3>AI生图</h3>
      <form
        className="form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          if (uploading) return;
          if (draft.enabled && !imageQuotaSchema.safeParse(draft.quota ?? global?.chatQuota).success) {
            setNotice('开启前请填写会话额度或默认会话额度');
            return;
          }
          void host.api
            .request<ChatImageGeneration>('/api/image-generation/chat/' + encodeURIComponent(chatKey), {
              method: 'PATCH',
              body: JSON.stringify(draft),
            })
            .then(async (saved) => {
              await host.queries.cancelQueries({ queryKey, exact: true });
              host.queries.setQueryData(queryKey, saved);
              setDraft(saved);
              setDirty(false);
              setNotice('会话生图设置已保存');
              void host.queries.invalidateQueries();
            })
            .catch((e) => setNotice(e.message));
        }}
      >
        <label className="toggle-row">
          允许本会话生图
          <Toggle
            aria-label="允许本会话生图"
            checked={draft.enabled}
            onChange={(e) => patch({ enabled: e.target.checked })}
          />
        </label>
        <label className="toggle-row">
          使用默认会话额度
          <Toggle
            aria-label="使用默认会话额度"
            checked={draft.quota === null}
            onChange={(e) =>
              patch({
                quota: e.target.checked ? null : (global?.chatQuota ?? { windowMinutes: 0, maxImages: 0 }),
              })
            }
          />
        </label>
        {draft.quota === null ? (
          <p className="muted">
            {global?.chatQuota
              ? '默认额度：任意 ' +
                global.chatQuota.windowMinutes +
                ' 分钟内最多 ' +
                global.chatQuota.maxImages +
                ' 张任务'
              : '默认会话额度尚未配置'}
          </p>
        ) : (
          <QuotaFields label="本会话生图" value={draft.quota} onChange={(quota) => patch({ quota })} />
        )}
        <label className="toggle-row">
          使用默认 Agent 提示词
          <Toggle
            aria-label="使用默认 Agent 提示词"
            checked={draft.agentPrompts === null}
            onChange={(e) =>
              patch({
                agentPrompts: e.target.checked ? null : (global?.agentPrompts ?? { generate: '', query: '' }),
              })
            }
          />
        </label>
        {draft.agentPrompts && (
          <AgentPrompts value={draft.agentPrompts} onChange={(agentPrompts) => patch({ agentPrompts })} />
        )}
        <PersonaImageField
          chatKey={chatKey}
          value={draft.personaImage}
          onChange={(personaImage) => patch({ personaImage })}
          onBusy={setUploading}
        />
        <div className="row">
          <Action className="primary" disabled={uploading}>
            保存本会话生图
          </Action>
          <span role="status">{notice}</span>
        </div>
      </form>
      <a href={'/chats?chat=' + encodeURIComponent(chatKey) + '&tab=image-generation'}>
        查看本会话 AI生图任务
      </a>
    </section>
  );
}
function ConversationImages({ context }: SlotProps) {
  const chatKey = String(context.chatKey ?? 'default');
  if (chatKey === 'default') return <p>请选择具体会话查看 AI生图队列。</p>;
  return (
    <section className="panel form-stack" aria-label="会话AI生图任务">
      <p>这里只展示当前会话的生图任务、进度与失败原因。排队位置按所有会话共享的全局队列计算。</p>
      <a href="/settings/model">配置 QQ 生图额度与接入</a>
      <QuotaStatus chatKey={chatKey} />
    </section>
  );
}
export default defineClientPlugin({
  id: 'image-generation',
  requires: ['console-settings', 'console-chats'],
  setup(ctx) {
    ctx.page({
      id: 'image-generation-queue',
      path: '/image-generation',
      title: '生图队列',
      hidden: true,
      component: () => <Navigate to="/chats?tab=image-generation" replace />,
    });
    ctx.slot('conversation.detail.tabs', {
      id: 'image-generation',
      title: 'AI生图',
      order: 25,
      component: ConversationImages,
    });
    ctx.slot('settings.model.extra', { id: 'image-generation', order: 20, component: GlobalSettings });
    ctx.slot('conversation.detail.settings', {
      id: 'image-generation',
      title: 'AI生图',
      order: 64,
      component: ChatSettingsForm,
    });
  },
});
