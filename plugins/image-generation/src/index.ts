import { Hono } from 'hono';
import { z } from 'zod';
import { definePlugin, type RunRecord } from '@qq-harness/plugin-sdk';
import {
  accessService,
  configService,
  httpService,
  imageGenerationService,
  mediaService,
  outboundService,
  storageService,
  systemControlService,
  toolService,
  type ModelMessage,
} from '@qq-harness/domain';
import {
  chatKeySchema,
  generateImageInputSchema,
  imageGenerationSettingsSchema,
  chatImageGenerationSchema,
  imageQuotaSchema,
  imageAgentPromptsSchema,
  type GenerateImageInput,
} from '@qq-harness/contracts';
import { ConsoleConnection, type ConsoleOptions } from './console.js';
import { ImageGenerationBridge } from './bridge.js';
import { withImageGenerationCapabilities } from './prompt.js';
import { defaultImageAgentPrompts } from './defaults.js';

export type ImageGenerationOptions = ConsoleOptions;
export function imageGeneration(dataDir: string, options: ImageGenerationOptions = {}) {
  return definePlugin({
    id: 'image-generation',
    name: 'AI生图 · Image Console',
    client: { entry: 'builtin:image-generation' },
    requires: [
      configService.id,
      storageService.id,
      mediaService.id,
      outboundService.id,
      toolService.id,
      httpService.id,
      accessService.id,
      systemControlService.id,
      'harness.agent',
    ],
    async setup(ctx) {
      const config = ctx.use(configService);
      if (!config.get().imageGeneration.policyVersion)
        config.patch({ imageGeneration: { policyVersion: 2, agentPrompts: defaultImageAgentPrompts } });
      const connection = new ConsoleConnection(
        ctx,
        dataDir,
        () => (config.section?.('imageGeneration') ?? config.get().imageGeneration).console,
        options,
      );
      const service = new ImageGenerationBridge(ctx, connection);
      ctx.provide(imageGenerationService, service);
      ctx.effect(() => connection.close());
      ctx.mode({
        id: 'image-generation.deliver',
        partitionKey: (input) => input.chatKey,
        input: z.object({ taskId: z.string().min(1).max(160), chatKey: chatKeySchema }).strict(),
        execute: (run, input) => service.callback(run, input.taskId, input.chatKey),
      });
      ctx.effect(
        ctx.host.subscribe((event) => {
          if (event.type === 'run.changed') service.onRun(event.payload as RunRecord);
          if (event.type === 'config.changed' || event.type === 'system.presence') service.policyChanged();
          if (event.type === 'conversation.rate-limit.changed') service.dispatch();
        }),
      );
      const available = (chatKey: string) => service.allowed(chatKey);
      ctx.use(toolService).register(ctx, {
        name: 'generate_image',
        displayName: 'AI生图',
        category: 'media',
        available,
        description:
          '根据用户明确的绘画或改图请求异步生成图片；count 默认1，每张独立排队与计费。模型只由 Image Console 分别配置文生图、图生图默认值，QQHarness 不允许选择或覆盖模型，禁止提供 model 参数。受支持的 GPT Image 参数包括质量、尺寸、背景、格式、压缩、保真度、最多16张当前会话参考图、蒙版或标注图。提交后立即返回 taskId；后台完成后自动发到当前会话，可结束本轮，不要等待、轮询或重复调用。prompt 使用英文描述（保留用户指定的文字）。aspect 只在用户明确要求横版、竖版或正方形时填写，否则省略；有参考图时跟随图片，无参考图时后台随机横竖。可用assetId引用当前会话保存的原图（含头像）；先fetch_avatar或list_image_assets获取ID。也可用messageId和imageIndex（从0开始）指定消息图片。references、mask、markup均支持assetId。生成机器人自己的形象、自拍或正在做某事的图片时，可设置usePersonaImage=true使用本会话配置的人设图；普通生图省略。用户明确要求GIF或动态图片时设置outputFormat=gif，可填frameCount（2–16）和frameDurationMs（20–2000毫秒）；仅支持Console配置的GPT Image 2.6。GIF不能与stream、partialImages、透明背景、压缩、mask或markup同时使用；静态参考图和本会话人设图仍可用。complexity可调2.6画面规划复杂度。额度不足或结果未知不要重新生成。',
        parameters: z.toJSONSchema(generateImageInputSchema),
        parse: (v) => generateImageInputSchema.parse(v),
        execute: (c, v) => service.generate(c, v as GenerateImageInput),
      });
      const resultInput = z
        .object({ taskId: z.string().min(1).max(160), send: z.boolean().default(true) })
        .strict();
      ctx.use(toolService).register(ctx, {
        name: 'get_image_generation_result',
        displayName: '查询已有生图任务',
        category: 'media',
        available,
        description:
          '按需查询当前会话已有任务；默认发送成功且未发送的结果，仍在处理则启用后台发送并返回，不产生新生成。正常异步生成无需轮询。send=false只查询。发送结果未知时先核对聊天记录。',
        parameters: z.toJSONSchema(resultInput),
        parse: (v) => resultInput.parse(v),
        execute: (c, v) => {
          const a = v as z.infer<typeof resultInput>;
          return service.result(c, a.taskId, a.send);
        },
      });
      ctx.on<{ chatKey: string; messages: ModelMessage[] }>(
        'messages.before',
        async (value) => {
          const tools = ctx.use(toolService).list(value.chatKey);
          return {
            ...value,
            messages: withImageGenerationCapabilities(
              value.messages,
              await service.context(
                tools.some((t) => t.function.name === 'generate_image'),
                tools.some((t) => t.function.name === 'get_image_generation_result'),
                value.chatKey,
              ),
            ),
          };
        },
        90,
      );
      const api = new Hono();
      api.get('/api/image-generation/status', async (c) => {
        const raw = c.req.query('chatKey'),
          chatKey = raw ? chatKeySchema.parse(raw) : undefined;
        if (chatKey) ctx.use(accessService).assert(chatKey);
        try {
          await service.refresh(chatKey);
        } catch {
          /* Return a readable disconnected state. */
        }
        return c.json(service.status(chatKey));
      });
      const policy = () => {
        const value = config.get().imageGeneration;
        return {
          enabled: value.enabled,
          failureThreshold: value.failureThreshold,
          quota: value.quota,
          chatQuota: value.chatQuota,
          agentPrompts: value.agentPrompts,
          console: value.console,
          consoleUrl: connection.settingsUrl(),
        };
      };
      const policySchema = z
        .object({
          enabled: z.boolean().optional(),
          failureThreshold: z.number().int().min(0).max(1000).optional(),
          quota: imageQuotaSchema.nullable().optional(),
          chatQuota: imageQuotaSchema.nullable().optional(),
          agentPrompts: imageAgentPromptsSchema.optional(),
        })
        .strict();
      const assertEnabled = async (next: ReturnType<typeof policy>) => {
        if (!next.enabled) return;
        if (!next.quota || !next.chatQuota) throw Error('启用前请填写全局和默认会话额度');
        await service.initialize();
        const credentials = await connection.request('/api/settings');
        if (!(credentials.hasAccessKey && credentials.hasSecretKey) && !credentials.hasOpenaiApiKey)
          throw Error('请先在 Image Console 配置 Liblib AK/SK 或 OpenAI API Key');
      };
      api.get('/api/image-generation/settings', (c) => c.json(policy()));
      api.patch('/api/image-generation/settings', async (c) => {
        const body = policySchema.parse(await c.req.json());
        await assertEnabled({ ...policy(), ...body });
        await service.configure(body);
        return c.json(policy());
      });
      api.get('/api/image-generation/defaults', (c) => c.json({ agentPrompts: defaultImageAgentPrompts }));
      api.get('/api/image-generation/models', async (c) => {
        await service.initialize();
        return c.json(await connection.request('/api/models'));
      });
      api.get('/api/image-generation/enabled', (c) =>
        c.json({ enabled: policy().enabled, consoleUrl: connection.settingsUrl() }),
      );
      api.patch('/api/image-generation/enabled', async (c) => {
        const body = z
          .object({ enabled: z.boolean() })
          .strict()
          .parse(await c.req.json());
        await assertEnabled({ ...policy(), ...body });
        await service.configure(body);
        return c.json({ enabled: policy().enabled, consoleUrl: connection.settingsUrl() });
      });
      api.get('/api/image-generation/chat/:chatKey', (c) => {
        const key = chatKeySchema.parse(c.req.param('chatKey'));
        ctx.use(accessService).assert(key);
        return c.json(config.effective(key).imageGeneration);
      });
      api.patch('/api/image-generation/chat/:chatKey', async (c) => {
        const key = chatKeySchema.parse(c.req.param('chatKey'));
        ctx.use(accessService).assert(key);
        const patch = z
          .object({
            enabled: z.boolean().optional(),
            quota: imageQuotaSchema.nullable().optional(),
            agentPrompts: imageAgentPromptsSchema.nullable().optional(),
            personaImage: chatImageGenerationSchema.shape.personaImage.optional(),
          })
          .strict()
          .parse(await c.req.json());
        const previous = config.effective(key).imageGeneration;
        const body = chatImageGenerationSchema.parse({ ...previous, ...patch });
        if (body.personaImage && body.personaImage.assetId !== previous.personaImage?.assetId) {
          const image = await ctx
            .use(mediaService)
            .assetImage(key, body.personaImage.assetId, c.req.raw.signal);
          if (image.bytes.length > 10 * 1024 * 1024) throw Error('人设图超过10MB，请选择更小的图片');
        }
        if (body.enabled && (!policy().quota || !(body.quota ?? policy().chatQuota)))
          throw Error('开启前请填写全局和会话额度');
        config.saveProfile(key, { imageGeneration: body });
        service.policyChanged();
        await service.refresh(key).catch(() => {});
        return c.json(config.effective(key).imageGeneration);
      });
      api.get('/api/image-generation/service', async (c) => {
        await service.initialize();
        return c.json({
          ...connection.status(),
          config: policy().console,
          consoleUrl: connection.settingsUrl(),
        });
      });
      api.patch('/api/image-generation/service', async (c) => {
        const body = imageGenerationSettingsSchema.shape.console.parse(await c.req.json());
        if (connection.ready) {
          const status = await service.refresh();
          if (status.queue.active || status.queue.queued) throw Error('请等待现有队列结束后修改启动配置');
        }
        config.patch({ imageGeneration: { console: body } });
        return c.json({
          ...connection.status(),
          config: body,
          consoleUrl: connection.settingsUrl(),
          restartRequired: true,
        });
      });
      api.onError((error, c) =>
        c.json(
          {
            error: {
              code: 'IMAGE_GENERATION_UNAVAILABLE',
              message: error instanceof z.ZodError ? '生图参数无效' : error.message,
            },
          },
          409,
        ),
      );
      ctx.effect(ctx.use(httpService).register('/api/image-generation', (request) => api.fetch(request)));
      ctx.effect(
        ctx
          .use(httpService)
          .registerWebhook('/hooks/image-generation', (request) => service.webhook(request)),
      );
      let refreshing = false;
      const timer = setInterval(() => {
        if (refreshing || ctx.signal.aborted) return;
        refreshing = true;
        void service
          .refresh()
          .finally(() => {
            refreshing = false;
          })
          .catch(() => {});
      }, 1000);
      timer.unref?.();
      ctx.effect(() => clearInterval(timer));
      // Console can start slowly during a busy host boot. Its readiness must not
      // consume the kernel's plugin setup deadline or remove the recovery UI.
      void service.initialize();
    },
  });
}
