import { AppError } from "./config.js";

export const openaiSource =
  "https://developers.openai.com/api/docs/guides/image-generation";
export const openaiPricingSource =
  "https://developers.openai.com/api/docs/pricing";
const definitions = [
  ["gpt-image-2.6-sunburst", "GPT Image 2.6 Sunburst", 5, 8, 30, []],
  ["gpt-image-2.6-flare", "GPT Image 2.6 Flare", 5, 8, 30, []],
  [
    "gpt-image-2.5-sunburst",
    "GPT Image 2.5 Sunburst",
    5,
    8,
    30,
    ["2026-09-08"],
  ],
  ["gpt-image-2.5-flare", "GPT Image 2.5 Flare", 5, 8, 30, ["2026-09-08"]],
  ["gpt-image-2", "GPT Image 2", 5, 8, 30, ["2026-04-21"]],
  ["gpt-image-1.5", "GPT Image 1.5", 5, 8, 32, []],
  ["gpt-image-1-mini", "GPT Image 1 Mini", 2, 2.5, 8, []],
  ["chatgpt-image-latest", "ChatGPT Image Latest", null, null, null, []],
];
export const openaiModels = definitions.flatMap(
  ([id, name, textInput, imageInput, imageOutput, snapshots]) =>
    [id, ...snapshots.map((date) => `${id}-${date}`)].map((model) => ({
      id: model,
      name: name + (model === id ? "" : " · " + model.slice(id.length + 1)),
      provider: "openai",
      text: true,
      image: true,
      qualities: [
        "auto",
        "low",
        "medium",
        "high",
        ...(/^gpt-image-2\.[56]-/.test(id) ? ["xhigh", "max"] : []),
      ],
      outputFormats: ["png", "jpeg", "webp", ...(id.startsWith("gpt-image-2.6-") ? ["gif"] : [])],
      complexities: id.startsWith("gpt-image-2.6-") ? ["low", "medium", "high"] : [],
      markup: /^gpt-image-2\.[56]-/.test(id),
      source: openaiSource,
      pricingSource: openaiPricingSource,
      pricing:
        textInput == null
          ? null
          : {
              currency: "USD",
              perMillionTokens: { textInput, imageInput, imageOutput },
            },
      price:
        textInput == null
          ? "美元按 token 计费；滚动别名价格以官方账单为准"
          : `USD / 100万 token：文本输入 $${textInput}，图片输入 $${imageInput}，图片输出 $${imageOutput}；各质量档位按实际 token 用量计费`,
    })),
);
export const isOpenAI = (model) => openaiModels.some((m) => m.id === model);
export function validateOpenAIRequest(body, editing = false) {
  const model = openaiModels.find((m) => m.id === body?.model);
  if (!model) throw new AppError("未知或已下线的 GPT Image 模型");
  const allowed = [
    "model",
    "prompt",
    "n",
    "quality",
    "size",
    "output_format",
    "background",
    "moderation",
    "safety_identifier",
    "output_compression",
    "input_fidelity",
    "stream",
    "partial_images",
    "frame_count", "frame_duration_ms", "complexity",
  ];
  if (Object.keys(body).some((key) => !allowed.includes(key)))
    throw new AppError("包含不支持的 GPT Image 参数");
  if (
    typeof body.prompt !== "string" ||
    !body.prompt.trim() ||
    body.prompt.length > 32000
  )
    throw new AppError("生图提示词必须为 1–32000 字符");
  if (body.n != null && body.n !== 1)
    throw new AppError("每个 GPT Image 任务只生成一张图片");
  if (!model.qualities.includes(body.quality ?? "auto"))
    throw new AppError("该模型不支持此质量档位");
  const size = body.size ?? "auto";
  const gif = body.output_format === "gif";
  if (gif && !model.outputFormats.includes("gif")) throw new AppError("GIF 动图仅支持 GPT Image 2.6，且需账号开通 GIF 预览权限");
  if (gif && size !== "auto") {
    const match = /^(\d{1,4})x(\d{1,4})$/.exec(size);
    if (!match || Number(match[1]) < 16 || Number(match[2]) < 16 || Number(match[1]) % 16 || Number(match[2]) % 16)
      throw new AppError("GIF 帧尺寸须为正数且宽高为16的倍数；实际像素预算由模型校验，可使用auto");
  } else if (!["auto", "1024x1024", "1536x1024", "1024x1536"].includes(size)) {
    const match = /^(\d{3,4})x(\d{3,4})$/.exec(size);
    const width = Number(match?.[1]),
      height = Number(match?.[2]);
    if (
      !model.id.startsWith("gpt-image-2") ||
      !match ||
      width % 16 ||
      height % 16 ||
      Math.max(width, height) > 3840 ||
      width * height < 655360 ||
      width * height > 8294400 ||
      Math.max(width, height) / Math.min(width, height) > 3
    )
      throw new AppError("该模型不支持此输出尺寸");
  }
  if (!model.outputFormats.includes(body.output_format ?? "png"))
    throw new AppError("图片格式无效");
  if (body.complexity != null && !model.complexities.includes(body.complexity)) throw new AppError("complexity仅支持GPT Image 2.6的low、medium、high");
  if (!gif && (body.frame_count != null || body.frame_duration_ms != null)) throw new AppError("帧数和帧间隔仅能用于GIF输出");
  if (gif) {
    if (body.frame_count != null && (!Number.isInteger(body.frame_count) || body.frame_count < 2 || body.frame_count > 16)) throw new AppError("GIF帧数须为2–16");
    if (body.frame_duration_ms != null && (!Number.isInteger(body.frame_duration_ms) || body.frame_duration_ms < 20 || body.frame_duration_ms > 2000)) throw new AppError("GIF帧间隔须为20–2000毫秒");
    if (body.stream || (body.partial_images ?? 0) !== 0 || body.output_compression != null) throw new AppError("GIF不支持流式预览、部分预览或自定义压缩");
    if (body.background === "transparent") throw new AppError("透明背景请使用PNG或WebP输出");
  }
  if (!["auto", "opaque", "transparent"].includes(body.background ?? "auto"))
    throw new AppError("背景选项无效");
  if (body.background === "transparent" && body.output_format === "jpeg")
    throw new AppError("透明图片需使用 PNG 或 WebP");
  if (body.moderation != null && !["auto", "low"].includes(body.moderation))
    throw new AppError("审核级别无效");
  if (
    body.output_compression != null &&
    (!Number.isInteger(body.output_compression) ||
      body.output_compression < 0 ||
      body.output_compression > 100 ||
      !["jpeg", "webp"].includes(body.output_format))
  )
    throw new AppError("压缩率仅支持 JPEG / WebP，范围为 0–100");
  if (body.input_fidelity != null) {
    const supported = model.id.startsWith("gpt-image-1.5")
      ? ["high", "low"]
      : model.id === "gpt-image-1-mini"
        ? ["low"]
        : [];
    if (!editing || !supported.includes(body.input_fidelity))
      throw new AppError(
        "所选模型或文生图模式不支持此输入保真度；GPT Image 2 / 2.5 / 2.6 自动处理，应省略此项",
      );
  }
  if (body.stream != null && typeof body.stream !== "boolean")
    throw new AppError("stream 必须为布尔值");
  if (
    body.partial_images != null &&
    (!Number.isInteger(body.partial_images) ||
      body.partial_images < 0 ||
      body.partial_images > 3 ||
      (!body.stream && body.partial_images !== 0))
  )
    throw new AppError("部分预览数量为 0–3，非零时必须开启流式预览");
  if (
    body.safety_identifier != null &&
    (typeof body.safety_identifier !== "string" ||
      !/^[a-f0-9]{64}$/.test(body.safety_identifier))
  )
    throw new AppError("安全标识无效");
  return {
    ...body,
    n: 1,
    quality: body.quality ?? "auto",
    output_format: body.output_format ?? "png",
    moderation: body.moderation ?? "auto",
    size,
  };
}
export function openaiRequest({
  model,
  prompt,
  aspect,
  quality = "auto",
  sourceImage,
  size,
  background,
  outputFormat = "png",
  outputCompression,
  inputFidelity,
  moderation = "auto",
  stream,
  partialImages,
  frameCount, frameDurationMs, complexity,
}) {
  return {
    provider: "openai",
    path: sourceImage ? "/v1/images/edits" : "/v1/images/generations",
    body: validateOpenAIRequest(
      {
        model,
        prompt,
        n: 1,
        quality,
        output_format: outputFormat,
        moderation,
        ...(background != null ? { background } : {}),
        ...(outputCompression != null
          ? { output_compression: outputCompression }
          : {}),
        ...(inputFidelity != null ? { input_fidelity: inputFidelity } : {}),
        ...(stream != null ? { stream } : {}),
        ...(partialImages != null ? { partial_images: partialImages } : {}),
        ...(frameCount != null ? { frame_count: frameCount } : {}),
        ...(frameDurationMs != null ? { frame_duration_ms: frameDurationMs } : {}),
        ...(complexity != null ? { complexity } : {}),
        size:
          size ??
          {
            square: outputFormat === "gif" ? "512x512" : "1024x1024",
            portrait: outputFormat === "gif" ? "512x768" : "1024x1536",
            landscape: outputFormat === "gif" ? "768x512" : "1536x1024",
          }[aspect],
      },
      !!sourceImage,
    ),
  };
}
export function openaiCost(modelId, usage) {
  const rates = openaiModels.find((m) => m.id === modelId)?.pricing
    ?.perMillionTokens;
  const details = usage?.input_tokens_details;
  if (
    !rates ||
    !details ||
    ![details.text_tokens, details.image_tokens, usage.output_tokens].every(
      (n) => Number.isInteger(n) && n >= 0,
    )
  )
    return null;
  return (
    (details.text_tokens * rates.textInput +
      details.image_tokens * rates.imageInput +
      usage.output_tokens * rates.imageOutput) /
    1e6
  );
}
