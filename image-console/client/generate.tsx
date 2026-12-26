import { memo, useEffect, useRef, useState, type FormEvent } from 'react';
import { messageOf, useFeed, useLoad } from './api.js';
import { generationPayload, loadOptions, submitBatch, type Batch } from './generation.js';
import { Sidebar, Topbar } from './navigation.js';
import { Parameters } from './parameters.js';
import { stateNames, type Task, type QueueState } from './tasks.js';

function Preview({ file, index, choose }: { file: File; index: number; choose: () => void }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);
  return (
    <div className="reference-tile">
      {url && <img src={url} alt={'参考图 ' + (index + 1)} />}
      <button type="button" data-primary={index} onClick={choose}>
        {index === 0 ? '主图' : '设为主图'}
      </button>
    </div>
  );
}

const GenerationForm = memo(function GenerationForm({ refresh }: { refresh: () => void }) {
  const { data, error: loadError, retry } = useLoad(loadOptions);
  const [provider, setProvider] = useState('openai');
  const [choice, setChoice] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const batch = useRef<Batch | null>(null);
  const openai = provider === 'openai';
  const models = (data?.models ?? []).filter((m) => (m.provider ?? 'liblib') === provider);
  const preferred = files.length ? data?.defaults.imageModel : data?.defaults.textModel;
  const model =
    models.find((m) => m.id === choice) ??
    models.find((m) => m.id === preferred) ??
    models.find((m) => m.id === 'gpt-image-2.6-flare') ??
    models[0];
  const reset = () => {
    batch.current = null;
    setError('');
    setStatus('');
  };
  const updateFiles = (next: File[]) => {
    if (model) setChoice(model.id);
    setFiles(next);
    reset();
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !data) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const { count, payload } = await generationPayload(form, files, model, data.instanceId);
      const request = (batch.current ??= { id: crypto.randomUUID(), accepted: 0 });
      await submitBatch(request, count, payload, (n) => setStatus(n + ' / ' + count + ' 张已入队'));
      batch.current = null;
    } catch (reason) {
      setError(
        (batch.current ? batch.current.accepted + ' 张已入队，其余受理失败。' : '') + messageOf(reason),
      );
    } finally {
      setBusy(false);
      refresh();
    }
  };
  return (
    <section className="generation-controls">
      <div className="page-heading">
        <div>
          <p className="eyebrow">IMAGE PLAYGROUND</p>
          <h1>从想法到图像。</h1>
          <p>描述画面，或用参考图继续创作。</p>
        </div>
      </div>
      <form id="generation-form" onSubmit={submit} onInput={reset}>
        <fieldset className="form-fields" disabled={!data || busy}>
          <div className="field-grid">
            <label>
              供应商
              <select
                name="provider"
                value={provider}
                onChange={(e) => {
                  setProvider(e.target.value);
                  setChoice('');
                }}
              >
                <option value="openai">OpenAI</option>
                <option value="liblib">LiblibAI</option>
              </select>
            </label>
            <label>
              模型
              <select
                name="model"
                required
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
          </div>
          <p id="model-price" className="help-text">
            {model?.price}
          </p>
          <label>
            提示词
            <textarea
              name="prompt"
              rows={5}
              maxLength={openai ? 32000 : 2000}
              placeholder="描述想要的主体、构图、光线与细节…"
              required
            />
          </label>
          <section className="input-images">
            <div className="input-heading">
              <strong>参考图片</strong>
              <button
                type="button"
                className="text-button"
                id="clear-references"
                onClick={() => {
                  updateFiles([]);
                  if (input.current) input.current.value = '';
                }}
              >
                清空
              </button>
            </div>
            <label className="upload-target">
              ＋ 添加参考图
              <input
                ref={input}
                name="references"
                type="file"
                multiple
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={(e) => updateFiles(Array.from(e.target.files ?? []))}
              />
            </label>
            <p className="help-text">
              GPT Image 最多 16 张，第一张为主图。每张最多 10MB，全部输入合计 40MB。GIF 参考图只使用首帧。
            </p>
            <div id="reference-previews" className="reference-previews">
              {files.map((file, index) => (
                <Preview
                  key={index}
                  file={file}
                  index={index}
                  choose={() => updateFiles([file, ...files.filter((_, i) => i !== index)])}
                />
              ))}
            </div>
          </section>
          <div className="field-grid">
            <label>
              画幅
              <select name="aspect">
                <option value="">自动 · 跟随主图 / 随机横竖</option>
                <option value="square">正方形</option>
                <option value="landscape">横版</option>
                <option value="portrait">竖版</option>
              </select>
            </label>
            <label>
              图片数量
              <input type="number" name="count" defaultValue="1" min="1" max="10" required />
              <small>每张独立进入队列。</small>
            </label>
          </div>
          <Parameters
            enabled={openai}
            model={model}
            hasFiles={files.length > 0}
            quality={data?.defaults.openaiQuality ?? 'auto'}
          />
        </fieldset>
        {(error || loadError) && (
          <p id="generation-error" className="form-error" role="alert">
            {error || loadError}
            {loadError && (
              <button type="button" className="text-button" onClick={retry}>
                重试加载
              </button>
            )}
          </p>
        )}
        <div className="generation-submit">
          <button id="generate-submit" type="submit" className="primary" disabled={!data || busy}>
            {busy ? '正在提交…' : '生成图片 ↗'}
          </button>
          <span id="generation-status" role="status">
            {status}
          </span>
        </div>
      </form>
    </section>
  );
});

const validPicture = /^\/files\/picture\/[a-f0-9-]{36}-\d+\.(png|jpe?g|webp|gif|avif)$/;
const Creation = memo(function Creation({ task: t }: { task: Task }) {
  const image = t.files?.find((file) => file.kind === 'image');
  const candidate = image?.url ?? t.previewUrl;
  const url = candidate && validPicture.test(candidate) ? candidate : '';
  const preview = !image && !!url;
  const status =
    t.status === 'queued'
      ? '排队第 ' + t.queuePosition + ' 位'
      : t.status === 'submitting'
        ? '生成中'
        : t.status === 'failed'
          ? '生成失败'
          : (stateNames[t.status] ?? t.status);
  return (
    <article className="creation-card">
      <div className="creation-image">
        {url ? (
          <a href={url} target="_blank" rel="noopener noreferrer">
            <img src={url} loading="lazy" decoding="async" alt={preview ? '生成中预览' : '生成图片'} />
          </a>
        ) : (
          <div className="creation-pending">{status}</div>
        )}
      </div>
      <div className="creation-meta">
        <strong>
          {t.modelName} · {t.quality}
        </strong>
        {preview && <span className="preview-badge">生成中预览</span>}
        <p>
          {status}
          {image?.contentType === 'image/gif' &&
            ' · GIF ' + (image.frames ?? '?') + '帧 · ' + (image.durationMs ?? 0) / 1000 + '秒'}{' '}
          · {new Date(t.createdAt).toLocaleString()}
        </p>
        <p>
          {t.provider === 'openai'
            ? t.costUSD == null
              ? '美元费用待确认'
              : '约 USD ' + Number(t.costUSD).toFixed(6)
            : (t.pointsCost ?? '待确认') + ' 积分'}
          {t.usage && (
            <>
              {' '}
              · 输入 {t.usage.input_tokens ?? '?'} / 输出 {t.usage.output_tokens ?? '?'} token
            </>
          )}
        </p>
        {(t.failureReason || t.lastError) && <p>{t.failureReason || t.lastError}</p>}
        <div className="creation-links">
          {image && url && (
            <a href={url} download>
              下载原图 ↗
            </a>
          )}
          <a href={'/?q=' + encodeURIComponent(t.id)}>任务详情 ↗</a>
        </div>
      </div>
    </article>
  );
});

export default function GeneratePage() {
  const { data, error, refresh, reconnecting } = useFeed<QueueState>(
    '/api/state?tag=image-console%3Aplayground&limit=100',
    8000,
    true,
  );
  return (
    <>
      <Sidebar page="/generate" stats={data?.stats} />
      <main>
        <Topbar title="生图工作台" />
        <div className="playground">
          <GenerationForm refresh={refresh} />
          <section className="generation-results" aria-label="生成结果">
            <div className="results-heading">
              <div>
                <p className="eyebrow">YOUR CREATIONS</p>
                <h2>每一个想法，都有新可能。</h2>
              </div>
              <span id="queue-summary" className="connection">
                {error || reconnecting
                  ? '正在重连'
                  : data
                    ? '执行 ' +
                      data.stats.active +
                      ' / ' +
                      data.settings.maxConcurrency +
                      ' · 排队 ' +
                      data.stats.counts.queued
                    : '连接中'}
              </span>
            </div>
            <div id="generation-gallery" className="generation-gallery">
              {data?.tasks.length ? (
                data.tasks.map((task) => <Creation key={task.id} task={task} />)
              ) : (
                <div className="generation-empty">
                  <span>✦</span>
                  <h3>下一幅画，从这里开始。</h3>
                  <p>生成结果和中间预览会出现在这里。</p>
                </div>
              )}
            </div>
          </section>
        </div>
      </main>
    </>
  );
}
