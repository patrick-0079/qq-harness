import { api, type Defaults, type Model } from './api.js';

export async function loadOptions(signal: AbortSignal) {
  const [catalog, defaults, health] = await Promise.all([
    api<{ models: Model[] }>('/api/models', { signal }),
    api<Defaults>('/api/generation/settings', { signal }),
    api<{ instanceId: string }>('/api/health', { signal }),
  ]);
  return { models: catalog.models, defaults, instanceId: health.instanceId };
}

export function readImage(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.onerror = () => reject(Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
}

export async function generationPayload(
  form: FormData,
  files: File[],
  model: Model | undefined,
  instanceId: string,
) {
  const field = (key: string) => String(form.get(key) ?? '');
  const openai = field('provider') === 'openai';
  const count = Number(field('count'));
  const edit = field('editGuide');
  const guide = edit ? form.get('guide') : undefined;
  if (!Number.isInteger(count) || count < 1 || count > 10) throw Error('图片数量为1–10');
  if (files.length > (openai ? 16 : 1)) throw Error(openai ? '最多16张参考图' : '此模式只支持一张参考图');
  if (!model?.[files.length ? 'image' : 'text']) throw Error('该模型不支持当前生成方式');
  if (edit && (!(guide instanceof File) || !guide.size)) throw Error('请选择透明PNG蒙版或标注图');
  const all = guide instanceof File ? [...files, guide] : files;
  if (all.some((f) => f.size > 10 * 1024 * 1024) || all.reduce((n, f) => n + f.size, 0) > 40 * 1024 * 1024)
    throw Error('每张图片最多10MB，总共40MB');
  const references = await Promise.all(files.map(readImage));
  const payload: Record<string, unknown> = {
    clientId: 'image-console',
    instanceId,
    model: model.id,
    prompt: field('prompt'),
    aspect: field('aspect') || undefined,
    tags: ['image-console:playground'],
  };
  if (openai) {
    const format = field('outputFormat');
    const size = field('size');
    Object.assign(payload, {
      quality: field('quality'),
      background: field('background'),
      outputFormat: format,
      moderation: field('moderation'),
      stream: form.has('stream'),
    });
    if (field('complexity')) payload.complexity = field('complexity');
    if (format === 'gif') {
      payload.frameCount = Number(field('frameCount'));
      payload.frameDurationMs = Number(field('frameDurationMs'));
    }
    if (size !== 'auto' || format === 'gif')
      payload.size = size === 'custom' ? Number(field('width')) + 'x' + Number(field('height')) : size;
    if (field('outputCompression')) payload.outputCompression = Number(field('outputCompression'));
    if (field('inputFidelity')) payload.inputFidelity = field('inputFidelity');
    if (form.has('stream')) payload.partialImages = Number(field('partialImages'));
    if (references.length) payload.references = references;
    if (guide instanceof File && (edit === 'mask' || edit === 'markup'))
      payload[edit] = await readImage(guide);
  } else if (references.length) payload.reference = references[0];
  return { count, payload };
}

export interface Batch {
  id: string;
  accepted: number;
}
export async function submitBatch(
  batch: Batch,
  count: number,
  payload: Record<string, unknown>,
  progress?: (n: number) => void,
) {
  // Keep the key across lost responses. A retry only sends unconfirmed items.
  while (batch.accepted < count) {
    await api('/api/generation/tasks', { body: { ...payload, requestId: batch.id + '-' + batch.accepted } });
    batch.accepted++;
    progress?.(batch.accepted);
  }
}
