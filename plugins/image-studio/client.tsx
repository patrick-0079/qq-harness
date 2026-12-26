import { Toggle, defineClientPlugin, useConversationSettings } from '@qq-harness/client-sdk';
const object = (v: unknown): Record<string, any> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {};
function ImageStudioOptions() {
  const { settings: draft, config, changeSettings: change } = useConversationSettings();
  const skills = object(draft.legacySession.skills),
    v = {
      enabled: true,
      requirePreview: true,
      maxSendsPerRun: 3,
      maxBytesMB: 6,
      pixivMaxBytesMB: 20,
      allowAvatar: true,
      pixivEnabled: true,
      pixivApiUrl: 'https://api.lolicon.app/setu/v2',
      avoidRepeat: true,
      repeatWindowDays: 30,
      popularFirst: true,
      ...object(object(config?.legacyGlobal.skills)['image-studio']),
      ...object(skills['image-studio']),
    };
  const patch = (p: Record<string, unknown>) =>
    change({
      legacySession: {
        ...draft.legacySession,
        skills: { ...skills, 'image-studio': { ...v, ...p } },
      },
    });
  return (
    <div className="form-stack">
      <h3>图片工坊</h3>
      <p className="muted">
        找图、预览确认、旋转翻转、黑白与缩放，保留未编辑图片的原始内容。预览与发送绑定当前运行，失败时保留预览。
      </p>
      <div className="form-grid">
        {(
          [
            ['enabled', '启用图片工坊'],
            ['requirePreview', '发送前必须预览'],
            ['allowAvatar', '允许修改自己的 QQ 头像'],
            ['pixivEnabled', '启用 Pixiv 插画检索'],
            ['avoidRepeat', '避免重复发送'],
            ['popularFirst', 'Pixiv 优先热门'],
          ] as const
        ).map(([k, label]) => (
          <label className="toggle-row" key={k}>
            {label}
            <Toggle checked={v[k]} onChange={(e) => patch({ [k]: e.target.checked })} />
          </label>
        ))}
        {(
          [
            ['maxSendsPerRun', '每轮最多发送几张'],
            ['maxBytesMB', '普通图片上限（MB）'],
            ['pixivMaxBytesMB', 'Pixiv 图片上限（MB）'],
            ['repeatWindowDays', '图片去重窗口（天）'],
          ] as const
        ).map(([k, label]) => (
          <label key={k}>
            {label}
            <input
              type="number"
              min="1"
              value={v[k]}
              onChange={(e) => patch({ [k]: Number(e.target.value) })}
            />
          </label>
        ))}
      </div>
      <label>
        Pixiv 检索接口
        <input value={v.pixivApiUrl} onChange={(e) => patch({ pixivApiUrl: e.target.value })} />
      </label>
      <small>
        原生工具名称沿用 image-studio__find_images、image-studio__edit_image 与
        image-studio__set_qq_avatar；不再要求管理后端运行于 Electron。
      </small>
    </div>
  );
}

export default defineClientPlugin({
  id: 'image-studio',
  requires: ['console-chats'],
  setup(ctx) {
    ctx.slot('conversation.detail.settings', {
      id: 'images',
      title: '图片工坊',
      order: 50,
      component: ImageStudioOptions,
    });
  },
});
