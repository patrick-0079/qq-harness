import { Toggle } from "@qq-harness/client-sdk";
import type { ChatSettings, PublicConfig } from "@qq-harness/contracts";
const object = (v: unknown): Record<string, any> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, any>)
    : {};
export function MediaOptions({
  draft,
  change,
}: {
  draft: ChatSettings;
  change: (v: Partial<ChatSettings>) => void;
}) {
  const api = object(draft.legacySession.api),
    patch = (v: Record<string, unknown>) =>
      change({
        legacySession: { ...draft.legacySession, api: { ...api, ...v } },
      });
  return (
    <>
      <h3 className="settings-divider">图片与视频理解</h3>
      <div className="form-grid">
        <label className="toggle-row">
          启用图片识别
          <Toggle
            checked={api.vision !== false}
            onChange={(e) => patch({ vision: e.target.checked })}
          />
        </label>
        <label className="toggle-row">
          启用视频识别
          <Toggle
            checked={api.video === true}
            onChange={(e) => patch({ video: e.target.checked })}
          />
        </label>
        <label>
          图片模型（留空用主模型）
          <input
            value={api.visionModel ?? ""}
            onChange={(e) => patch({ visionModel: e.target.value })}
          />
        </label>
        <label>
          视频模型（留空用主模型）
          <input
            value={api.videoModel ?? ""}
            onChange={(e) => patch({ videoModel: e.target.value })}
          />
        </label>
        <label>
          视频输入方式
          <select
            value={api.videoMode ?? "auto"}
            onChange={(e) => patch({ videoMode: e.target.value })}
          >
            <option value="auto">自动抽帧</option>
            <option value="frames">抽帧图片</option>
            <option value="native">原生视频</option>
            <option value="off">关闭</option>
          </select>
        </label>
        <label>
          思考预算（0 使用渠道默认）
          <input
            type="number"
            min="0"
            max="200000"
            value={draft.modelSelection.thinkingBudget}
            onChange={(e) =>
              change({
                modelSelection: {
                  ...draft.modelSelection,
                  thinkingBudget: Number(e.target.value),
                },
              })
            }
          />
        </label>
      </div>
      <small>
        媒体读取工具返回真正的多模态输入。抽帧方式需要在全局媒体设置中指定
        FFmpeg 与 FFprobe。
      </small>
    </>
  );
}
export function StickerOptions({
  draft,
  config,
  change,
}: {
  draft: ChatSettings;
  config?: PublicConfig;
  change: (v: Partial<ChatSettings>) => void;
}) {
  const v = {
    enabled: true,
    collectEnabled: true,
    promptMaxStickers: 10,
    maxCollectPerHour: 10,
    encourage: 1,
    ...object(config?.legacyGlobal.sticker),
    ...object(draft.legacySession.sticker),
  };
  const patch = (p: Record<string, unknown>) =>
    change({
      legacySession: { ...draft.legacySession, sticker: { ...v, ...p } },
    });
  return (
    <div className="form-stack">
      <h3>QQ 收藏表情</h3>
      <p className="muted">
        同步 QQ
        收藏与本地备注。收藏图片会保存在本工程的数据目录，发送、备注与使用次数会持续保存。
      </p>
      <div className="form-grid">
        {(
          [
            ["enabled", "启用表情库"],
            ["collectEnabled", "允许从会话图片收藏"],
          ] as const
        ).map(([k, label]) => (
          <label className="toggle-row" key={k}>
            {label}
            <Toggle
              checked={v[k]}
              onChange={(e) => patch({ [k]: e.target.checked })}
            />
          </label>
        ))}
        <label>
          提示词最多展示几张表情
          <input
            type="number"
            min="0"
            max="50"
            value={v.promptMaxStickers}
            onChange={(e) =>
              patch({ promptMaxStickers: Number(e.target.value) })
            }
          />
        </label>
        <label>
          每小时最多收藏
          <input
            type="number"
            min="1"
            max="100"
            value={v.maxCollectPerHour}
            onChange={(e) =>
              patch({ maxCollectPerHour: Number(e.target.value) })
            }
          />
        </label>
        <label>
          使用表情的积极程度
          <select
            value={v.encourage}
            onChange={(e) => patch({ encourage: Number(e.target.value) })}
          >
            <option value="0">不鼓励</option>
            <option value="1">偶尔</option>
            <option value="2">较积极</option>
            <option value="3">很积极</option>
          </select>
        </label>
      </div>
      <small>
        在“工具与技能”中搜索 sticker，可查看全部表情工具的参数和有效状态。
      </small>
    </div>
  );
}
