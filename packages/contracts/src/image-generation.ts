import { z } from 'zod';
import { imageModelSchema, type ImageModel } from './image-models.js';
export * from './image-models.js';
// Supplier fields remain readable for legacy migration; QQ policy is owned by this application.
export const defaultImagePromptInjection = '';
export const defaultImageAgentPrompts = { generate: '', query: '' };
export const defaultPersonaImageInstruction =
  '这张人设图代表机器人自己的形象，不代表用户。用户明确要求生成你的自拍、你的形象或你正在做某事的图片时，调用 generate_image 并设置 usePersonaImage=true，以此图保持外观一致，场景与动作按照本次请求描述。普通生图不要带入人设图；仅聊天或询问近况时不要自行生成。';

export const imageAspectSchema = z.enum(['square', 'portrait', 'landscape']);
export const imageQuotaSchema = z.preprocess(
  (value) => {
    if (value && typeof value === 'object' && !Array.isArray(value) && 'windowHours' in value) {
      const legacy = z.number().min(0.001).max(8760).safeParse(value.windowHours);
      if (legacy.success) return { ...value, windowMinutes: Math.ceil(legacy.data * 60) };
      return { ...value, windowMinutes: undefined };
    }
    return value;
  },
  z.object({
    windowMinutes: z.number().int().min(1).max(525600),
    maxImages: z.number().int().min(1).max(100000),
  }),
);
export const imageGenerationSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  failureThreshold: z.number().int().min(0).max(1000).default(5),
  policyVersion: z.number().int().nonnegative().default(0),
  console: z
    .object({
      directory: z.string().default(''),
      dataDirectory: z.string().default(''),
      port: z.number().int().min(1).max(65535).default(3328),
      autoStart: z.boolean().default(true),
    })
    .default({ directory: '', dataDirectory: '', port: 3328, autoStart: true }),
  accessKey: z.string().trim().max(1000).default(''),
  secretKey: z.string().trim().max(1000).default(''),
  textModel: imageModelSchema.default('star3'),
  imageModel: imageModelSchema.default('star3'),
  promptInjection: z.string().trim().max(1000).default(defaultImagePromptInjection),
  agentPrompts: z
    .object({
      generate: z.string().trim().max(6000).default(defaultImageAgentPrompts.generate),
      query: z.string().trim().max(6000).default(defaultImageAgentPrompts.query),
    })
    .default(defaultImageAgentPrompts),
  timeoutMs: z.number().int().min(1000).max(600000).default(180000),
  concurrency: z.number().int().min(1).max(5).default(1),
  quota: imageQuotaSchema.nullable().default(null),
  chatQuota: imageQuotaSchema.nullable().default(null),
});
export const imageAgentPromptsSchema = imageGenerationSettingsSchema.shape.agentPrompts.removeDefault();
export const chatImageGenerationSchema = z.object({
  agentPrompts: imageAgentPromptsSchema.nullable().default(null),
  enabled: z.boolean().default(false),
  quota: imageQuotaSchema.nullable().default(null),
  personaImage: z
    .object({
      assetId: z.string().uuid(),
      instruction: z.string().trim().max(2000).default(defaultPersonaImageInstruction),
    })
    .nullable()
    .default(null),
});
export const imageReferenceSelectorSchema = z.union([
  z.object({ assetId: z.string().uuid() }).strict(),
  z
    .object({ messageId: z.string().min(1).max(160), imageIndex: z.number().int().min(0).max(99).optional() })
    .strict(),
]);
export type ImageReferenceSelector = z.infer<typeof imageReferenceSelectorSchema>;
export const generateImageInputSchema = z
  .object({
    prompt: z.string().trim().min(1).max(32000),
    usePersonaImage: z
      .boolean()
      .optional()
      .describe(
        '仅生成机器人自己的形象、自拍或正在做某事时设true，引用本会话配置的人设图；默认不使用。与其他参考图一起使用时总计最多16张，多图要求当前配置模型支持',
      ),
    count: z.number().int().min(1).max(10).optional().describe('图片数量，默认1；每张独立排队并占用一张额度'),
    size: z
      .string()
      .regex(/^(auto|\d{3,4}x\d{3,4})$/)
      .optional()
      .describe(
        '仅 GPT Image：精确输出尺寸。2 / 2.5 / 2.6 支持满足模型约束的自定义尺寸；旧模型限1024x1024、1536x1024、1024x1536',
      ),
    background: z
      .enum(['auto', 'opaque', 'transparent'])
      .optional()
      .describe('GPT Image 背景，transparent 用于透明抠图；透明时不能输出JPEG'),
    outputFormat: z
      .enum(['png', 'jpeg', 'webp', 'gif'])
      .optional()
      .describe('用户明确要求动图/GIF时选gif；默认静态PNG。GIF须使用Console配置的2.6模型'),
    frameCount: z.number().int().min(2).max(16).optional().describe('仅GIF：帧数2–16，省略由供应商默认9帧'),
    frameDurationMs: z
      .number()
      .int()
      .min(20)
      .max(2000)
      .optional()
      .describe('仅GIF：每帧20–2000毫秒，默认200，编码按10毫秒取整'),
    complexity: z
      .enum(['low', 'medium', 'high'])
      .optional()
      .describe('仅GPT Image 2.6：画面规划复杂度，省略用供应商默认值'),
    outputCompression: z.number().int().min(0).max(100).optional().describe('仅JPEG/WebP：输出压缩质量0–100'),
    inputFidelity: z
      .enum(['low', 'high'])
      .optional()
      .describe('图生图保真度：1.5支持low/high，Mini仅low；2/2.5/2.6须省略'),
    moderation: z.enum(['auto', 'low']).optional(),
    stream: z.boolean().optional().describe('生成中预览；任务仍异步返回，完成后才发QQ'),
    partialImages: z
      .number()
      .int()
      .min(0)
      .max(3)
      .optional()
      .describe('stream=true时的中间预览幅数，每幅额外100个图片输出token'),
    references: z
      .array(imageReferenceSelectorSchema)
      .min(1)
      .max(16)
      .optional()
      .describe('GPT Image多图参考，使用当前会话的assetId或messageId/imageIndex；不可与单图字段同时填写'),
    mask: imageReferenceSelectorSchema
      .optional()
      .describe('局部编辑蒙版：当前会话的透明PNG，与第一张参考图尺寸相同，透明部分需要编辑'),
    markup: imageReferenceSelectorSchema
      .optional()
      .describe('仅GPT Image 2.5/2.6：当前会话的透明PNG标注图，与首张参考图同尺寸；不能与mask同时用'),
    aspect: imageAspectSchema
      .optional()
      .describe(
        '仅在用户明确指定横版、竖版或正方形时填写；用户未指定则省略。有参考图时跟随图片朝向；无参考图时服务端随机选择横版或竖版，不要替用户预设方向。',
      ),
    quality: z
      .enum(['auto', 'low', 'medium', 'high', 'xhigh', 'max'])
      .optional()
      .describe('仅 GPT Image 模型支持；省略使用 Image Console 配置，xhigh/max 仅支持 GPT Image 2.5/2.6'),
    messageId: z.string().min(1).max(160).optional(),
    assetId: z
      .string()
      .uuid()
      .optional()
      .describe(
        '当前会话已保存的图片资源ID，来自fetch_avatar、get_message_images、list_image_assets或图片工坊，可直接图生图',
      ),
    imageIndex: z.number().int().min(0).max(99).default(0),
  })
  .strict()
  .refine(
    (v) => v.outputFormat === 'gif' || (v.frameCount == null && v.frameDurationMs == null),
    '帧数和帧间隔仅能用于GIF',
  )
  .refine(
    (v) =>
      v.outputFormat !== 'gif' ||
      (!v.stream &&
        !v.partialImages &&
        v.outputCompression == null &&
        !v.mask &&
        !v.markup &&
        v.background !== 'transparent'),
    'GIF不支持流式预览、压缩参数、透明背景、蒙版或标注图',
  )
  .refine((v) => !!v.messageId || v.imageIndex === 0, '图片序号必须与消息 ID 一起提供')
  .refine((v) => !v.references || (!v.messageId && !v.assetId), '不能同时提供两种参考图字段')
  .refine((v) => !v.assetId || !v.messageId, 'assetId与messageId不能同时提供')
  .refine((v) => !(v.mask && v.markup), '蒙版与标注图不能同时使用')
  .refine(
    (v) =>
      !(v.mask || v.markup) ||
      !!v.messageId ||
      !!v.assetId ||
      !!v.references?.length ||
      v.usePersonaImage === true,
    '蒙版或标注图需要参考图',
  );
export const imageTaskStateSchema = z.enum([
  'queued',
  'preparing',
  'reserved',
  'submitting',
  'pending',
  'unknown',
  'succeeded',
  'failed',
  'cancelled',
]);
export const imageArtifactSchema = z.object({
  file: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z
    .number()
    .int()
    .min(1)
    .max(20 * 1024 * 1024),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  mime: z.string(),
});
export const imageTaskFailureSchema = z.object({
  category: z
    .enum([
      'network',
      'timeout',
      'nsfw',
      'content_review',
      'rate_limit',
      'quota',
      'auth',
      'region',
      'invalid_request',
      'interrupted',
      'no_image',
      'provider_error',
      'unknown',
    ])
    .optional(),
  stage: z.enum(['prepare', 'submit', 'provider', 'query', 'archive', 'delivery', 'unknown']),
  code: z.string().max(80),
  message: z.string().max(500),
  at: z.number().finite(),
});
export const imageTaskSchema = z.object({
  id: z.string(),
  fingerprint: z.string(),
  chatKey: z.string(),
  runId: z.string(),
  backend: z.enum(['mock', 'liblib']),
  model: imageModelSchema.default('star3'),
  submittedAt: z.number().finite(),
  state: imageTaskStateSchema,
  charged: z.boolean(),
  providerId: z.string().optional(),
  pointsCost: z.number().nonnegative().optional(),
  imageUrl: z.string().optional(),
  delivery: z.enum(['none', 'sending', 'sent', 'unknown']).default('none'),
  // Older tasks remain manual until explicitly queried with send=true.
  autoSend: z.boolean().default(false),
  deliveryRunId: z.string().optional(),
  deliveryAttempts: z.number().int().nonnegative().default(0),
  deliveryRetryAt: z.number().finite().optional(),
  messageId: z.string().optional(),
  request: z
    .object({
      rawPrompt: z.string().max(2000),
      promptInjection: z.string().max(1000),
      prompt: z.string().max(2000),
      aspect: imageAspectSchema,
      createdAt: z.number().finite(),
      reference: z.object({ messageId: z.string(), imageIndex: z.number().int().nonnegative() }).optional(),
      recovered: z.boolean().optional(),
    })
    .optional(),
  artifact: imageArtifactSchema.optional(),
  archiveError: z.boolean().default(false),
  cancelRequested: z.boolean().default(false),
  startedAt: z.number().finite().optional(),
  completedAt: z.number().finite().optional(),
  progress: z.number().min(0).max(1).optional(),
  providerStatus: z.number().int().optional(),
  failure: imageTaskFailureSchema.optional(),
});
export type ImageQuota = z.infer<typeof imageQuotaSchema>;
export type ImageAspect = z.infer<typeof imageAspectSchema>;
export type GenerateImageInput = z.infer<typeof generateImageInputSchema>;
export type ImageGenerationSettings = z.infer<typeof imageGenerationSettingsSchema>;
export type ChatImageGeneration = z.infer<typeof chatImageGenerationSchema>;
export type ImageGenerationTask = z.infer<typeof imageTaskSchema>;
export type PublicImageGenerationSettings = Omit<ImageGenerationSettings, 'accessKey' | 'secretKey'> & {
  hasAccessKey: boolean;
  hasSecretKey: boolean;
};
export interface ImageQuotaStatus {
  configured: boolean;
  windowMinutes: number | null;
  maxImages: number | null;
  used: number;
  pending: number;
  remaining: number;
  retryAt: number | null;
}
export interface ImageGenerationStatus {
  backend: 'mock' | 'liblib';
  enabled: boolean;
  available: boolean;
  reason: string;
  global: ImageQuotaStatus;
  chat?: ImageQuotaStatus;
  queue: { concurrency: number; active: number; queued: number; chatActive?: number; chatQueued?: number };
  tasks: {
    id: string;
    tags?: string[];
    aspect?: ImageAspect;
    aspectSource?: 'user' | 'reference' | 'random';
    model: ImageModel;
    state: ImageGenerationTask['state'];
    submittedAt: number;
    pointsCost?: number;
    provider?: 'liblib' | 'openai';
    quality?: string;
    costUSD?: number;
    costEstimated?: boolean;
    partialImages?: number;
    previewUrl?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
      input_tokens_details?: { text_tokens?: number; image_tokens?: number };
    };
    delivery: ImageGenerationTask['delivery'];
    autoSend: boolean;
    deliveryRunId?: string;
    archived: boolean;
    archiveError: boolean;
    queuePosition?: number;
    startedAt?: number;
    completedAt?: number;
    progress?: number;
    providerStatus?: number;
    failure?: z.infer<typeof imageTaskFailureSchema>;
  }[];
}
