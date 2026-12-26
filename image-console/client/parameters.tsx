import { useEffect, useState } from 'react';
import type { Model } from './api.js';

const large = ['2048x2048', '2048x1152', '3840x2160', 'custom'];
export function Parameters({
  model,
  enabled,
  hasFiles,
  quality,
}: {
  model?: Model;
  enabled: boolean;
  hasFiles: boolean;
  quality: string;
}) {
  const [format, setFormat] = useState('png');
  const [size, setSize] = useState('auto');
  const [background, setBackground] = useState('auto');
  const [stream, setStream] = useState(false);
  const [edit, setEdit] = useState('');
  const custom = model?.id.startsWith('gpt-image-2');
  const canAnimate = !!model?.outputFormats?.includes('gif');
  const gif = enabled && canAnimate && format === 'gif';
  const qualities = model?.qualities ?? ['auto'];
  const mini = model?.id === 'gpt-image-1-mini';
  const fidelity = hasFiles && (mini || !!model?.id.startsWith('gpt-image-1.5'));
  const canEdit = enabled && hasFiles && !gif;

  useEffect(() => {
    if (!canAnimate && format === 'gif') setFormat('png');
    if (gif) {
      setStream(false);
      if (background === 'transparent') setBackground('auto');
    }
    if ((!custom && large.includes(size)) || (!gif && size === '512x512')) setSize('auto');
    if (!canEdit || (edit === 'markup' && !model?.markup)) setEdit('');
  }, [gif, format, canAnimate, background, custom, size, canEdit, edit, model?.markup]);

  return (
    <fieldset id="openai-parameters" disabled={!enabled} className={enabled ? '' : 'hidden'}>
      <legend>GPT Image 参数</legend>
      <div className="field-grid">
        <label>
          质量
          <select
            name="quality"
            key={model?.id}
            defaultValue={qualities.includes(quality) ? quality : qualities[0]}
          >
            {qualities.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </label>
        <label>
          输出尺寸
          <select name="size" value={size} onChange={(e) => setSize(e.target.value)}>
            <option value="auto">自动</option>
            <option value="512x512" hidden={!gif} disabled={!gif}>
              512x512 · GIF 方形
            </option>
            <option>1024x1024</option>
            <option>1536x1024</option>
            <option>1024x1536</option>
            <option value="2048x2048" disabled={!custom}>
              2048x2048 · 2K
            </option>
            <option value="2048x1152" disabled={!custom}>
              2048x1152 · 2K 横版
            </option>
            <option value="3840x2160" disabled={!custom}>
              3840x2160 · 4K 实验性
            </option>
            <option value="custom" disabled={!custom}>
              自定义尺寸
            </option>
          </select>
        </label>
      </div>
      <div id="custom-size" className={'field-grid' + (size === 'custom' ? '' : ' hidden')}>
        <label>
          宽度（像素）
          <input
            name="width"
            type="number"
            min="16"
            max="3840"
            step="16"
            defaultValue="1536"
            disabled={size !== 'custom'}
            required
          />
        </label>
        <label>
          高度（像素）
          <input
            name="height"
            type="number"
            min="16"
            max="3840"
            step="16"
            defaultValue="1024"
            disabled={size !== 'custom'}
            required
          />
        </label>
      </div>
      <p className="help-text">
        2 / 2.5 / 2.6 支持自定义尺寸。静态图宽高为 16 的倍数，长短边比不超过 3:1，总像素
        655,360–8,294,400，最长边 3840。
      </p>
      <div className="field-grid">
        <label>
          背景
          <select name="background" value={background} onChange={(e) => setBackground(e.target.value)}>
            <option value="auto">自动</option>
            <option value="opaque">不透明</option>
            <option value="transparent" disabled={gif}>
              透明背景
            </option>
          </select>
        </label>
        <label>
          输出格式
          <select name="outputFormat" value={format} onChange={(e) => setFormat(e.target.value)}>
            <option value="png">PNG</option>
            <option value="jpeg">JPEG</option>
            <option value="webp">WebP</option>
            <option value="gif" disabled={!canAnimate}>
              GIF 动图 · 2.6
            </option>
          </select>
        </label>
      </div>
      <div id="gif-parameters" className={'field-grid' + (gif ? '' : ' hidden')}>
        <label>
          GIF帧数
          <input name="frameCount" type="number" min="2" max="16" defaultValue="9" disabled={!gif} required />
        </label>
        <label>
          每帧时长（毫秒）
          <input
            name="frameDurationMs"
            type="number"
            min="20"
            max="2000"
            step="10"
            defaultValue="200"
            disabled={!gif}
            required
          />
        </label>
        <p className="help-text">
          GIF 需账号开通预览权限。尺寸指每帧大小，与帧数共用像素预算。可选自动尺寸，或从 512×512 和 8 帧开始。
        </p>
      </div>
      <label>
        画面规划复杂度（2.6）
        <select name="complexity" key={'complexity-' + model?.id} disabled={!model?.complexities?.length}>
          <option value="">模型默认</option>
          {(model?.complexities ?? []).map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>
      <label>
        压缩质量
        <input
          name="outputCompression"
          type="number"
          min="0"
          max="100"
          placeholder="默认 100"
          disabled={!['jpeg', 'webp'].includes(format)}
        />
        <small>仅 JPEG / WebP，数值越高，保留的细节越多。</small>
      </label>
      <div className="field-grid">
        <label>
          输入保真度
          <select name="inputFidelity" disabled={!fidelity} key={String(fidelity) + mini}>
            <option value="">由模型决定</option>
            <option value="low">Low</option>
            <option value="high" disabled={mini}>
              High
            </option>
          </select>
          <small>1.5 支持 Low / High，Mini 仅 Low。2 / 2.5 自动处理。</small>
        </label>
        <label>
          编辑辅助图
          <select name="editGuide" disabled={!canEdit} value={edit} onChange={(e) => setEdit(e.target.value)}>
            <option value="">无</option>
            <option value="mask">局部编辑蒙版</option>
            <option value="markup" disabled={!model?.markup}>
              透明标注图 · 仅 2.5
            </option>
          </select>
        </label>
      </div>
      <label id="guide-upload" className={edit ? '' : 'hidden'}>
        蒙版 / 标注图（透明 PNG）
        <input name="guide" key={edit} type="file" accept="image/png" disabled={!edit} />
        <small>与主图方向校正后的尺寸一致。蒙版透明部分为编辑区域，标注图与蒙版不能同时使用。</small>
      </label>
      <details>
        <summary>更多参数</summary>
        <label>
          审核级别
          <select name="moderation">
            <option value="auto">Auto · 标准过滤</option>
            <option value="low">Low · 较少过滤</option>
          </select>
        </label>
        <label className="checkbox-label">
          <input
            name="stream"
            type="checkbox"
            disabled={gif}
            checked={stream}
            onChange={(e) => setStream(e.target.checked)}
          />
          生成中显示预览
        </label>
        <label>
          中间预览数量
          <select name="partialImages" disabled={!stream || gif} defaultValue="1">
            {[0, 1, 2, 3].map((n) => (
              <option value={n} key={n}>
                {n}
              </option>
            ))}
          </select>
          <small>每幅预览额外消耗 100 个图片输出 token。QQ 只在最终生成完成后发送。</small>
        </label>
      </details>
    </fieldset>
  );
}
