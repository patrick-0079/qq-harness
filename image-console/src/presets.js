import { randomInt } from "node:crypto";
import { AppError } from "./config.js";
import { callbackUrl } from "./callbacks.js";
import { validateOpenAIRequest } from "./openai-models.js";

export const presets = [
  {
    id: "openai",
    name: "OpenAI · GPT Image 文生图 / 图生图",
    submitPath: "/v1/images/generations",
    statusPath: null,
    body: {
      model: "gpt-image-2.6-flare",
      prompt: "",
      n: 1,
      quality: "auto",
      size: "1536x1024",
      output_format: "png",
    },
  },
  {
    id: "star3",
    name: "星流 Star-3 · 文生图",
    submitPath: "/api/generate/webui/text2img/ultra",
    statusPath: "/api/generate/webui/status",
    body: {
      templateUuid: "5d7e67009b344550bc1aa6ccbfa1d7f4",
      generateParams: { prompt: "", imgCount: 1 },
    },
  },
  {
    id: "star3-image",
    name: "星流 Star-3 · 图生图",
    submitPath: "/api/generate/webui/img2img/ultra",
    statusPath: "/api/generate/webui/status",
    body: {
      templateUuid: "07e00af4fc464c7ab55ff906f8acf1b7",
      generateParams: {
        prompt: "",
        sourceImage: "",
        steps: 30,
        denoisingStrength: 0.5,
        promptMagic: 1,
        imgCount: 1,
      },
    },
  },
  {
    id: "comfy",
    name: "ComfyUI · 工作流",
    submitPath: "/api/generate/comfyui/app",
    statusPath: "/api/generate/comfy/status",
    body: {
      templateUuid: "",
      generateParams: { workflowUuid: "" },
    },
  },
  {
    id: "custom",
    name: "自定义模型 · 文生图",
    submitPath: "/api/generate/webui/text2img",
    statusPath: "/api/generate/webui/status",
    body: {
      templateUuid: "bf085132c7134622895b783b520b39ff",
      generateParams: {
        prompt: "",
        negativePrompt: "",
        checkPointId: "",
        width: 1024,
        height: 1024,
        steps: 30,
        sampler: 1,
        cfgScale: 7,
        seed: -1,
        imgCount: 1,
      },
    },
  },
  {
    id: "raw",
    name: "高级 · API JSON",
    submitPath: "/api/generate/webui/text2img/ultra",
    statusPath: "/api/generate/webui/status",
    body: {
      templateUuid: "5d7e67009b344550bc1aa6ccbfa1d7f4",
      generateParams: { prompt: "", imgCount: 1 },
    },
  },
];

export const submitPaths = [
  ...new Set(presets.map((p) => p.submitPath)),
  "/api/generate/webui/img2img",
  "/api/generate/kontext/text2img",
  "/api/generate/kontext/img2img",
  "/api/generate/smart-img1/generate",
  "/api/generate/seedreamV4",
  "/api/generate/libDream",
  "/api/generate/libEdit",
  "/api/generate/libEditV2",
];
export const statusPaths = [
  "/api/generate/webui/status",
  "/api/generate/comfy/status",
  "/api/generate/status",
];

export function normalizeInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new AppError("任务必须为 JSON 对象");
  if (Object.hasOwn(input, "mode"))
    throw new AppError("已移除 mode 参数，所有任务均调用 Liblib API");
  const preset = presets.find((p) => p.id === (input.preset || "star3"));
  if (!preset) throw new AppError("未知的生成类型");
  if (preset.id === "openai") {
    const body = validateOpenAIRequest(input.body,input.submitPath === '/v1/images/edits');
    return {
      provider: "openai",
      preset: "openai",
      presetName: preset.name,
      body,
      submitPath:
        input.submitPath === "/v1/images/edits"
          ? "/v1/images/edits"
          : "/v1/images/generations",
      statusPath: null,
      callbackUrl: callbackUrl(input.callbackUrl),
      title:
        typeof input.title === "string"
          ? input.title.trim().slice(0, 160)
          : body.prompt.slice(0, 36),
    };
  }
  const submitPath = preset.id === "raw" ? input.submitPath : preset.submitPath;
  const statusPath = preset.id === "raw" ? input.statusPath : preset.statusPath;
  if (!submitPaths.includes(submitPath) || !statusPaths.includes(statusPath))
    throw new AppError("不支持的 Liblib API 路径");
  const body = structuredClone(input.body);
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new AppError("请求 body 必须为 JSON 对象");
  if (typeof body.templateUuid !== "string" || !body.templateUuid.trim())
    throw new AppError("请填写 templateUuid");
  if (
    !body.generateParams ||
    typeof body.generateParams !== "object" ||
    Array.isArray(body.generateParams)
  ) {
    throw new AppError("generateParams 必须为 JSON 对象");
  }
  const params = body.generateParams;
  if (
    submitPath === "/api/generate/webui/text2img/ultra" &&
    (!params.aspectRatio || params.aspectRatio === "auto")
  )
    params.aspectRatio = ["portrait", "landscape"][randomInt(2)];
  if (
    ["star3", "star3-image", "custom"].includes(preset.id) &&
    (typeof params.prompt !== "string" || !params.prompt.trim())
  )
    throw new AppError("请填写提示词");
  if (preset.id === "star3-image") {
    let url;
    try {
      url = new URL(params.sourceImage);
    } catch {
      throw new AppError("请填写可访问的参考图 URL");
    }
    if (!["https:", "http:"].includes(url.protocol))
      throw new AppError("参考图 URL 必须使用 HTTP(S)");
  }
  if (preset.id === "custom" && !params.checkPointId)
    throw new AppError("请填写 checkPointId");
  if (preset.id === "comfy" && !params.workflowUuid)
    throw new AppError("请填写 workflowUuid，并使用平台提供的完整工作流参数");
  if (input.title != null && typeof input.title !== "string")
    throw new AppError("任务名称必须为字符串");
  return {
    provider: "liblib",
    callbackUrl: callbackUrl(input.callbackUrl),
    title: (
      input.title?.trim() ||
      (typeof params.prompt === "string" ? params.prompt.slice(0, 36) : "") ||
      preset.name
    ).slice(0, 160),
    preset: preset.id,
    presetName: preset.name,
    submitPath,
    statusPath,
    body: structuredClone(body),
  };
}
