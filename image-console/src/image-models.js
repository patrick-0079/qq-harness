import { imageModelInfo, imageModels } from "./image-catalog.js";
import { isOpenAI, openaiRequest } from "./openai-models.js";
function modelRequest(input) {
  const model = imageModelInfo(input.model ?? "star3");
  if (isOpenAI(model.id)) return openaiRequest(input);
  const editing = !!input.sourceImage;
  if (!model[editing ? "image" : "text"])
    throw Error(
      "\u8BE5\u6A21\u578B\u4E0D\u652F\u6301\u672C\u6B21\u751F\u6210\u65B9\u5F0F",
    );
  const common = { prompt: input.prompt, imgCount: 1 };
  const dimensions = (square, portrait, landscape) => {
    const [width, height] = { square, portrait, landscape }[input.aspect];
    return { width, height };
  };
  let path, templateUuid, params;
  if (model.id === "star3") {
    path = `/api/generate/webui/${editing ? "img2img" : "text2img"}/ultra`;
    templateUuid = editing
      ? "07e00af4fc464c7ab55ff906f8acf1b7"
      : "5d7e67009b344550bc1aa6ccbfa1d7f4";
    params = editing
      ? {
          sourceImage: input.sourceImage,
          steps: 30,
          denoisingStrength: 0.5,
          promptMagic: 1,
        }
      : { aspectRatio: input.aspect };
  } else if (model.id.startsWith("kontext-")) {
    path = `/api/generate/kontext/${editing ? "img2img" : "text2img"}`;
    templateUuid = editing
      ? "1c0a9712b3d84e1b8a9f49514a46d88c"
      : "fe9928fde1b4491c9b360dd24aa2b115";
    params = {
      model: model.id.slice(8),
      aspectRatio: { square: "1:1", portrait: "3:4", landscape: "16:9" }[
        input.aspect
      ],
      ...(editing ? { image_list: [input.sourceImage] } : {}),
    };
  } else if (model.id.startsWith("img1-")) {
    path = "/api/generate/smart-img1/generate";
    templateUuid = "86c58ea26e9a45bd9f562c6306c17c0f";
    params = {
      quality: model.id.slice(5),
      aspectRatio: input.aspect,
      ...(editing ? { image_list: [input.sourceImage] } : {}),
    };
  } else if (model.id.startsWith("seedream-")) {
    path = "/api/generate/seedreamV4";
    templateUuid = "0b6bad2fd350433ebb5abc7eb91f2ec9";
    const v45 = model.id === "seedream-4.5";
    params = {
      model: v45 ? "doubao-seedream-4-5-251128" : "doubao-seedream-4-0-250828",
      ...(v45
        ? dimensions([2048, 2048], [1728, 2304], [2560, 1440])
        : dimensions([2048, 2048], [1536, 2048], [2048, 1152])),
      sequentialImageGeneration: "disabled",
      ...(editing ? { referenceImages: [input.sourceImage] } : {}),
    };
  } else if (["libdream", "libedit", "libedit-v2"].includes(model.id)) {
    const names = {
      libdream: "libDream",
      libedit: "libEdit",
      "libedit-v2": "libEditV2",
    };
    const templates = {
      libdream: "aa835a39c1a14cfca47c6fc941137c51",
      libedit: "cd3a6751086b4483ba5f0523aef53a79",
      "libedit-v2": "c92f91c771db42e2b5dbff66e2e4f7a2",
    };
    const key = model.id;
    path = `/api/generate/${names[key]}`;
    templateUuid = templates[key];
    params = {
      ...(model.id !== "libedit"
        ? dimensions([1328, 1328], [1104, 1472], [1664, 936])
        : {}),
      ...(editing
        ? { image_urls: [input.sourceImage], promptMagic: 0, scale: 0.5 }
        : { usePreLlm: false, scale: 2.5 }),
    };
  } else {
    path = "/api/generate/webui/text2img";
    templateUuid = "bf085132c7134622895b783b520b39ff";
    params = {
      checkPointId: model.checkpoint,
      steps: 30,
      seed: -1,
      sampler: 1,
      cfgScale: 4,
      clipSkip: 2,
      ...dimensions([1328, 1328], [1104, 1472], [1664, 928]),
    };
  }
  return {
    path,
    body: { templateUuid, generateParams: { ...common, ...params } },
  };
}
function modelStatusPath(model) {
  if (isOpenAI(model)) return null;
  const info = imageModelInfo(model);
  return model === "star3" || info.checkpoint
    ? "/api/generate/webui/status"
    : "/api/generate/status";
}
// Standardized tasks retain their selected model. Raw/manual history can be
// identified only when both the API template and its tier parameters match.
const modelSignatures = imageModels
  .filter((model) => !isOpenAI(model.id))
  .flatMap((model) =>
    [false, true]
      .filter((editing) => model[editing ? "image" : "text"])
      .map((editing) => ({
        model,
        request: modelRequest({
          model: model.id,
          aspect: "square",
          prompt: "",
          ...(editing
            ? { sourceImage: "https://reference.invalid/image.png" }
            : {}),
        }),
      })),
  );
function taskModelInfo(task) {
  const recorded =
    task.integration?.model ??
    (task.input?.provider === "openai" ? task.input.body.model : undefined);
  if (recorded)
    return {
      model: recorded,
      modelName: imageModels.find((m) => m.id === recorded)?.name ?? recorded,
    };
  const input = task.input,
    params = input?.body?.generateParams ?? {};
  const candidates = modelSignatures.filter(
    ({ request }) =>
      request.path === input?.submitPath &&
      request.body.templateUuid === input?.body?.templateUuid &&
      ["model", "quality", "checkPointId"].every(
        (key) =>
          !Object.hasOwn(request.body.generateParams, key) ||
          request.body.generateParams[key] === params[key],
      ),
  );
  const models = [
    ...new Map(candidates.map(({ model }) => [model.id, model])).values(),
  ];
  if (models.length === 1)
    return { model: models[0].id, modelName: models[0].name };
  if (input?.preset === "comfy")
    return { model: null, modelName: "ComfyUI 工作流" };
  if (typeof params.checkPointId === "string" && params.checkPointId.trim())
    return {
      model: params.checkPointId,
      modelName: "Checkpoint · " + params.checkPointId,
    };
  return { model: null, modelName: "未记录 / 无法识别" };
}
export { modelRequest, modelStatusPath, taskModelInfo };
