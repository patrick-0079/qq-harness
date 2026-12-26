import type { Hono } from 'hono';
import type { PluginContext } from '@qq-harness/plugin-sdk';
import { configService, modelHttpService } from '@qq-harness/domain';
import { modelConnectionTestSchema } from '@qq-harness/contracts';

export function modelRoutes(ctx: PluginContext, api: Hono) {
  api.post('/api/models/test', async (c) => {
    const input = modelConnectionTestSchema.parse(await c.req.json());
    const cfg = ctx.use(configService).get();
    const providerId = input.useManual ? '' : input.providerId || cfg.defaults.modelSelection.providerId;
    const provider = cfg.providers.find((p) => p.id === providerId);
    if (providerId && !provider) throw Error('选择的模型渠道不存在');
    // Only saved endpoints are eligible; the browser supplies no URL or credentials.
    const selected = {
      ...cfg.model,
      ...(provider ? { baseUrl: provider.baseUrl, apiKey: provider.apiKey, proxyUrl: provider.proxyUrl } : {}),
      model: input.model || (!input.useManual && cfg.defaults.modelSelection.model) || cfg.model.model,
      timeoutMs: Math.min(cfg.model.timeoutMs, 30000),
    };
    if (!selected.model) throw Error('请先选择模型');
    if (!selected.apiKey) throw Error('请先在渠道中配置 API Key');
    const started = Date.now();
    try {
      const response = await ctx
        .use(modelHttpService)
        .test(
          selected,
          AbortSignal.any([ctx.signal, c.req.raw.signal, AbortSignal.timeout(selected.timeoutMs)]),
        );
      const reply = typeof response.message.content === 'string' ? response.message.content.trim() : '';
      if (!reply) throw Error('EMPTY_REPLY');
      const secrets = [selected.apiKey, cfg.model.apiKey, ...cfg.providers.map((p) => p.apiKey)].filter(
        Boolean,
      );
      const safe = secrets.reduce((text, secret) => text.split(secret).join('******'), reply);
      return c.json({ model: selected.model, reply: safe.slice(0, 4000), elapsedMs: Date.now() - started });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const status = /模型接口 HTTP (\d{3})/.exec(message)?.[1];
      const detail = status
        ? `模型接口 HTTP ${status}`
        : message === 'EMPTY_REPLY'
          ? '模型未返回文字，请检查模型是否支持聊天'
          : /timeout|timed out/i.test(message)
            ? '请求超时，请检查渠道地址和网络'
            : '未收到有效回复，请检查渠道配置、网络或模型插件状态';
      return c.json({ error: { code: 'MODEL_TEST_FAILED', message: `连通测试失败：${detail}` } }, 409);
    }
  });
}
