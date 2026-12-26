import { useRef, useState, type FormEvent } from 'react';
import { api, messageOf, type Defaults, type Model } from './api.js';
import { submitBatch, readImage, type Batch } from './generation.js';
import { Dialog } from './dialog.js';

interface Preset {
  id: string;
  name: string;
  submitPath: string;
  statusPath: string | null;
  body: Record<string, unknown> & { generateParams?: Record<string, unknown> };
}
export async function loadPresets(signal: AbortSignal) {
  const [catalog, models, defaults] = await Promise.all([
    api<{ presets: Preset[]; submitPaths: string[]; statusPaths: string[] }>('/api/presets', { signal }),
    api<{ models: Model[] }>('/api/models', { signal }),
    api<Defaults>('/api/generation/settings', { signal }),
  ]);
  if (!catalog.presets.length) throw Error('暂时没有可用预设');
  return { ...catalog, models: models.models.filter((m) => m.provider === 'openai'), defaults };
}
type Options = Awaited<ReturnType<typeof loadPresets>>;

function starBody(preset: Preset, form: FormData) {
  const params: Record<string, unknown> = {
    ...preset.body.generateParams,
    prompt: form.get('prompt'),
    imgCount: Number(form.get('imgCount') ?? 1),
  };
  if (preset.id === 'star3' && form.get('aspect') !== 'auto') params.aspectRatio = form.get('aspect');
  else delete params.aspectRatio;
  if (preset.id === 'star3-image') params.sourceImage = form.get('sourceImage');
  return { ...preset.body, generateParams: params };
}

export function CreateDialog({
  options,
  open,
  close,
  created,
}: {
  options: Options;
  open: boolean;
  close: () => void;
  created: (count: number) => void;
}) {
  const { presets, models, defaults } = options;
  const [preset, setPreset] = useState(() => presets.find((p) => p.id === 'star3') ?? presets[0]!);
  const [choice, setChoice] = useState(defaults.textModel);
  const [aspect, setAspect] = useState('auto');
  const [json, setJson] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reset, setReset] = useState(0);
  const batch = useRef<Batch | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const model =
    models.find((m) => m.id === choice) ?? models.find((m) => m.id === 'gpt-image-2.6-flare') ?? models[0];
  const qualities = model?.qualities ?? ['auto'];
  const openai = preset.id === 'openai';
  const simple = openai || preset.id === 'star3' || preset.id === 'star3-image';
  const editing = !simple || json !== null;
  const raw = preset.id === 'raw';
  const resetTemplate = (next: Preset) => {
    setPreset(next);
    setJson(null);
    setReset((n) => n + 1);
    batch.current = null;
    setError('');
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const field = (name: string) => String(form.get(name) ?? '');
    const count = Number(field('count'));
    const title = field('title').trim();
    const callbackUrl = field('callbackUrl').trim();
    setBusy(true);
    setError('');
    try {
      if (!Number.isInteger(count) || count < 1 || count > 20) throw Error('任务数量应为 1–20 的整数');
      if (openai) {
        const file = form.get('reference');
        if (file instanceof File && file.size > 10 * 1024 * 1024) throw Error('参考图片超过 10MB');
        const reference = file instanceof File && file.size ? await readImage(file) : undefined;
        const { instanceId } = await api<{ instanceId: string }>('/api/health');
        const request = (batch.current ??= { id: crypto.randomUUID(), accepted: 0 });
        await submitBatch(request, count, {
          clientId: 'image-console',
          instanceId,
          model: model?.id,
          quality: field('quality'),
          prompt: field('prompt'),
          reference,
          aspect: aspect === 'auto' ? undefined : aspect,
          title: title || undefined,
          callbackUrl: callbackUrl || undefined,
        });
        batch.current = null;
      } else {
        let body: Preset['body'];
        try {
          body = editing ? JSON.parse(field('request')) : starBody(preset, form);
        } catch {
          throw Error('请求 JSON 格式不正确');
        }
        const prompt = body?.generateParams?.prompt;
        const stem = title || (typeof prompt === 'string' ? prompt.slice(0, 30) : '') || preset.name;
        const tasks = Array.from({ length: count }, (_, i) => ({
          preset: preset.id,
          title: count > 1 ? stem + ' #' + (i + 1) : title,
          submitPath: raw ? field('submitPath') : preset.submitPath,
          statusPath: raw ? field('statusPath') : preset.statusPath,
          callbackUrl,
          body,
        }));
        await api('/api/tasks', { body: { tasks } });
        setAspect('auto');
      }
      created(count);
    } catch (reason) {
      setError(
        (batch.current ? batch.current.accepted + ' 个任务已入队，后续未受理。' : '') + messageOf(reason),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      id="create"
      title="新建生成任务"
      caption="NEW GENERATION"
      open={open}
      busy={busy}
      close={() => {
        setError('');
        close();
      }}
    >
      <form
        id="create-form"
        ref={formRef}
        onSubmit={submit}
        onInput={() => {
          batch.current = null;
          setError('');
        }}
      >
        <div className="dialog-body">
          <fieldset className="form-fields" disabled={busy}>
            <div className="inline-note">
              任务提交后将调用 LiblibAI / OpenAI，并按账号规则扣除积分或费用。
            </div>
            <div className="field-grid">
              <label>
                任务名称 <span className="optional">选填</span>
                <input name="title" maxLength={160} placeholder="例如：秋日海报探索" />
              </label>
              <label>
                生成类型
                <select
                  id="preset"
                  name="preset"
                  value={preset.id}
                  onChange={(e) => resetTemplate(presets.find((p) => p.id === e.target.value)!)}
                >
                  {presets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div id="simple-fields" className={editing ? 'hidden' : ''}>
              <div id="openai-fields" className={openai ? '' : 'hidden'}>
                <div className="field-grid">
                  <label>
                    GPT Image 模型
                    <select
                      id="openai-model"
                      value={model?.id ?? ''}
                      onChange={(e) => setChoice(e.target.value)}
                    >
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    质量档位
                    <select
                      name="quality"
                      id="openai-quality"
                      key={model?.id}
                      defaultValue={
                        qualities.includes(defaults.openaiQuality) ? defaults.openaiQuality : qualities[0]
                      }
                    >
                      {qualities.map((q) => (
                        <option key={q}>{q}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <label>
                  参考图片（选填，上传后使用图生图）
                  <input
                    id="openai-reference"
                    name="reference"
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                  />
                  <small>图片保存在本机，由服务端直接提交给 OpenAI，不上传到 Liblib OSS。</small>
                </label>
              </div>
              <label>
                提示词
                <textarea
                  name="prompt"
                  id="prompt"
                  rows={4}
                  placeholder="描述主体、场景、光线和风格…"
                  required={!editing}
                />
              </label>
              <label id="reference-field" className={preset.id === 'star3-image' ? '' : 'hidden'}>
                参考图片 URL
                <input
                  id="source-image"
                  name="sourceImage"
                  type="url"
                  disabled={editing || preset.id !== 'star3-image'}
                  required
                  placeholder="https://…"
                />
                <small>使用 Liblib 可访问的完整图片地址。</small>
              </label>
              <div
                className={'field-grid' + (preset.id === 'star3-image' ? ' hidden' : '')}
                id="aspect-fields"
              >
                <label>
                  画面比例
                  <select
                    id="aspect"
                    name="aspect"
                    value={aspect}
                    onChange={(e) => setAspect(e.target.value)}
                  >
                    <option value="auto">自动 · 随机横版或竖版</option>
                    <option value="square">方形 · 1:1</option>
                    <option value="portrait">竖版 · 3:4</option>
                    <option value="landscape">横版 · 16:9</option>
                  </select>
                </label>
                <label>
                  每任务图片数
                  <input
                    id="img-count"
                    name="imgCount"
                    type="number"
                    min="1"
                    max="4"
                    defaultValue="1"
                    disabled={editing || preset.id !== 'star3'}
                  />
                </label>
              </div>
            </div>
            {raw && (
              <div id="raw-paths" key={reset} className="field-stack">
                <label>
                  提交接口
                  <select name="submitPath" id="submit-path" defaultValue={preset.submitPath}>
                    {options.submitPaths.map((p) => (
                      <option key={p}>{p}</option>
                    ))}
                  </select>
                </label>
                <label>
                  查询接口
                  <select name="statusPath" id="status-path" defaultValue={preset.statusPath ?? ''}>
                    {options.statusPaths.map((p) => (
                      <option key={p}>{p}</option>
                    ))}
                  </select>
                </label>
              </div>
            )}
            <div className="json-heading">
              {!openai && (
                <label className="checkbox-label">
                  <input
                    id="edit-json"
                    type="checkbox"
                    checked={editing}
                    disabled={!simple}
                    onChange={(e) =>
                      setJson(
                        e.target.checked
                          ? JSON.stringify(starBody(preset, new FormData(formRef.current!)), null, 2)
                          : null,
                      )
                    }
                  />
                  编辑完整 JSON 参数
                </label>
              )}
              <button
                className="text-button"
                id="reset-template"
                type="button"
                onClick={() => resetTemplate(preset)}
              >
                重置模板
              </button>
            </div>
            {editing && (
              <div id="json-fields" key={'json-' + reset}>
                <label>
                  请求 Body
                  <textarea
                    name="request"
                    className="code-input"
                    id="request-body"
                    rows={13}
                    spellCheck={false}
                    aria-label="请求 JSON"
                    defaultValue={json ?? JSON.stringify(preset.body, null, 2)}
                    required
                  />
                </label>
                <p className="help-text" id="template-help">
                  {preset.id === 'comfy'
                    ? '请粘贴 Liblib 工作流 API 页面提供的完整请求 Body。各工作流的 templateUuid、workflowUuid 和节点参数不同。'
                    : preset.id === 'custom'
                      ? '请按模型 API 页面填写 checkPointId 和生成参数。'
                      : '参数按 JSON 原样提交。请根据对应接口的最新文档检查参数。'}
                </p>
              </div>
            )}
            <label>
              加入队列的任务数量
              <input name="count" id="batch-count" type="number" min="1" max="20" defaultValue="1" required />
              <small>每个任务独立排队与计费，各任务使用相同输入参数。</small>
            </label>
            <label>
              任务完成回调 URL <span className="optional">选填</span>
              <input
                name="callbackUrl"
                id="callback-url"
                type="url"
                placeholder="http://127.0.0.1:9000/liblib-callback"
              />
              <small>输出保存到本地后 POST 完成通知，回调失败会自动重试。</small>
            </label>
            {error && (
              <p className="form-error" id="create-error" role="alert">
                {error}
              </p>
            )}
          </fieldset>
        </div>
        <div className="dialog-footer">
          <span id="create-submit-note">FIFO 队列 · 自动调度</span>
          <button
            className="secondary"
            type="button"
            data-close="create-dialog"
            disabled={busy}
            onClick={() => {
              setError('');
              close();
            }}
          >
            取消
          </button>
          <button className="primary" id="create-submit" type="submit" disabled={busy}>
            {busy ? '正在加入队列…' : '加入生成队列 ↗'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
