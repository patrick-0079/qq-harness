import fs from "node:fs";
import { requestDiagnostics } from './diagnostics.js';
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { redact } from "./config.js";
import { ProviderError } from "./provider.js";
import { openaiCost, validateOpenAIRequest } from "./openai-models.js";

function receiptPath(directory, id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("任务编号无效");
  return path.join(directory, "tasks", id, "openai-result.json");
}
export function readOpenAIResult(directory, task) {
  try {
    const r = JSON.parse(
      fs.readFileSync(receiptPath(directory, task.id), "utf8"),
    );
    if (
      r.taskId !== task.id ||
      r.model !== task.input.body.model ||
      r.output?.generateStatus !== 5 ||
      r.files?.length !== 1
    )
      return null;
    for (const file of r.files) {
      if (
        !new RegExp(`^picture/${task.id}-1\\.(png|jpg|webp|gif)$`).test(
          file.relativePath,
        )
      )
        return null;
      // Rebase from the data directory so a project rename keeps archived output usable.
      file.path = path.join(directory, file.relativePath);
      const bytes = fs.readFileSync(file.path);
      if (
        bytes.length !== file.size ||
        createHash("sha256").update(bytes).digest("hex") !== file.sha256
      )
        return null;
    }
    return r;
  } catch {
    return null;
  }
}
const usageFields = ["input_tokens", "output_tokens", "total_tokens"];
const errorParams = new Set([
  "model", "prompt", "n", "quality", "size", "output_format", "background",
  "moderation", "safety_identifier", "output_compression", "input_fidelity",
  "stream", "partial_images", "frame_count", "frame_duration_ms", "complexity",
  "image", "images", "mask", "markup", "image_url", "file_id",
]);

function safeErrorParam(value) {
  if (typeof value !== "string" || value.length > 100) return undefined;
  const parts = value.replace(/\[\d{1,2}\]/g, "").split(".");
  return parts.every((part) => errorParams.has(part)) ? value : undefined;
}

export function openaiRateLimits(headers) {
  const result = {};
  for (const resource of ["requests", "tokens", "images", "project-tokens"])
    for (const field of ["limit", "remaining", "reset"]) {
      const key = `x-ratelimit-${field}-${resource}`, value = headers.get(key);
      if (value && (/^\d+$/.test(value) || /^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/.test(value)))
        result[key] = value.slice(0, 80);
    }
  return result;
}
function safeUsage(value) {
  if (!value || typeof value !== "object") return null;
  const result = Object.fromEntries(
    usageFields
      .filter((k) => Number.isInteger(value[k]) && value[k] >= 0)
      .map((k) => [k, value[k]]),
  );
  if (value.input_tokens_details)
    result.input_tokens_details = Object.fromEntries(
      ["text_tokens", "image_tokens"]
        .filter(
          (k) =>
            Number.isInteger(value.input_tokens_details[k]) &&
            value.input_tokens_details[k] >= 0,
        )
        .map((k) => [k, value.input_tokens_details[k]]),
    );
  return result;
}
export function openaiProvider({
  settings,
  trace,
  fetchImpl = fetch,
  clock = Date.now,
  directory,
  assets,
  onProgress = () => {},
}) {
  const references = [];
  let mask, markup;
  return {
    async upload(bytes, _signal, role = "reference") {
      if (role === "mask") mask = bytes;
      else if (role === "markup") markup = bytes;
      else references.push(bytes);
      return "openai:reference";
    },
    async submit(task, signal) {
      const previous = readOpenAIResult(directory, task);
      if (previous) return previous;
      const cfg = settings();
      if (!cfg.openaiApiKey)
        throw new ProviderError("请配置 OpenAI API Key", {
          definite: true,
          code: "MISSING_CREDENTIALS",
        });
      const editing = task.input.submitPath === "/v1/images/edits";
      const body = validateOpenAIRequest(task.input.body, editing);
      if (body.output_format === "gif" && (mask || markup)) throw new ProviderError("GIF不支持蒙版或标注图", { definite: true, code: "INVALID_REQUEST" });
      body.safety_identifier = createHash("sha256")
        .update(
          [
            task.origin?.clientId ?? "image-console",
            task.origin?.instanceId ?? "local",
            task.origin?.scope ?? "local",
          ].join(":"),
        )
        .digest("hex");
      if (editing && !references.length)
        throw new ProviderError("图生图缺少本地参考图", {
          definite: true,
          code: "REFERENCE_REQUIRED",
        });
      const endpoint = editing ? "/v1/images/edits" : "/v1/images/generations";
      let data,
        headers = { Authorization: `Bearer ${cfg.openaiApiKey}` };
      const imageReference = (bytes) => ({
        image_url: "data:image/png;base64," + bytes.toString("base64"),
      });
      data = JSON.stringify({
        ...body,
        ...(editing
          ? {
              images: references.map(imageReference),
              ...(mask ? { mask: imageReference(mask) } : {}),
              ...(markup ? { markup: imageReference(markup) } : {}),
            }
          : {}),
      });
      headers["Content-Type"] = "application/json";
      const started = clock();
      let response;
      let requestId;
      let phase = 'connect';
      const timeoutSignal = AbortSignal.timeout(cfg.openaiTimeoutMs);
      try {
        response = await fetchImpl("https://api.openai.com" + endpoint, {
          method: "POST",
          headers,
          body: data,
          redirect: "error",
          signal: AbortSignal.any([
            signal,
            timeoutSignal,
          ]),
        });
        phase = 'response';
        const idHeader = response.headers.get("x-request-id");
        requestId = /^[\w-]{1,160}$/.test(idHeader ?? "") &&
          redact(idHeader, cfg) === idHeader ? idHeader : undefined;
        let payload;
        if (
          response.ok &&
          response.headers.get("content-type")?.includes("text/event-stream")
        ) {
          const decoder = new TextDecoder();
          let buffer = "",
            count = 0;
          const event = async (block) => {
            const raw = block
              .split(/\r?\n/)
              .filter((l) => l.startsWith("data:"))
              .map((l) => l.slice(5).trimStart())
              .join("\n");
            if (!raw || raw === "[DONE]") return;
            const data = JSON.parse(raw);
            if (
              data.type?.endsWith(".partial_image") &&
              count < Math.min(body.partial_images ?? 0, 3)
            ) {
              if (
                typeof data.b64_json !== "string" ||
                !/^[A-Za-z0-9+/]+={0,2}$/.test(data.b64_json)
              )
                throw Error("invalid preview");
              const file = await assets.saveBytes(
                task.id,
                Buffer.from(data.b64_json, "base64"),
                signal,
                1000 + count,
              );
              count++;
              onProgress({ partialImages: count, previewUrl: file.url });
            }
            if (data.type?.endsWith(".completed"))
              payload = {
                data: [{ b64_json: data.b64_json }],
                usage: data.usage,
              };
            if (
              data.error ||
              data.type === "error" ||
              data.type?.endsWith(".failed")
            )
              throw Error("image stream failed");
          };
          if (response.body)
            for await (const chunk of response.body) {
              buffer += decoder.decode(chunk, { stream: true });
              if (buffer.length > 72 * 1024 * 1024)
                throw Error("stream event too large");
              let boundary;
              while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
                const block = buffer.slice(0, boundary.index);
                buffer = buffer.slice(boundary.index + boundary[0].length);
                await event(block);
              }
            }
          buffer += decoder.decode();
          if (buffer.trim()) await event(buffer);
          if (!payload) throw Error("missing final image");
        } else {
          const chunks = [];
          let size = 0;
          if (response.body)
            for await (const chunk of response.body) {
              size += chunk.length;
              if (size > 72 * 1024 * 1024) throw Error("response too large");
              chunks.push(chunk);
            }
          payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        }
        const usage = safeUsage(payload.usage);
        const upstreamError = !response.ok ? payload.error : undefined;
        const code = typeof upstreamError?.code === "string" &&
          /^[a-zA-Z0-9_-]{1,100}$/.test(upstreamError.code) &&
          redact(upstreamError.code, cfg) === upstreamError.code
          ? upstreamError.code
          : `HTTP_${response.status}`;
        const param = safeErrorParam(upstreamError?.param);
        const providerError = !response.ok ? {
          httpStatus: response.status,
          code,
          ...(param && { param }),
          ...(requestId && { requestId }),
        } : undefined;
        trace({
          provider: "openai",
          path: endpoint,
          request: {
            model: body.model,
            quality: body.quality,
            size: body.size,
            reference: editing,
            outputFormat: body.output_format, frameCount: body.frame_count, frameDurationMs: body.frame_duration_ms, complexity: body.complexity,
          },
          response: {
            requestId,
            rateLimits: openaiRateLimits(response.headers),
            usage,
            images: Array.isArray(payload.data) ? payload.data.length : 0,
          },
          ...(providerError && { providerError }),
          httpStatus: response.status,
          durationMs: clock() - started,
        });
        if (!response.ok) {
          const definite =
            response.status >= 400 &&
            response.status < 500 &&
            response.status !== 408 &&
            !!upstreamError;
          throw new ProviderError(
            `OpenAI 请求失败（${response.status} / ${code}）`,
            { definite, code },
          );
        }
        const encoded = payload.data?.[0]?.b64_json;
        if (
          payload.data?.length !== 1 ||
          typeof encoded !== "string" ||
          !encoded ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
        )
          throw Error("missing image");
        const bytes = Buffer.from(encoded, "base64");
        phase = 'archive';
        const file = await assets.saveBytes(task.id, bytes, signal);
        const result = {
          taskId: task.id,
          model: body.model,
          remoteId: requestId ?? "openai-" + randomUUID(),
          files: [file],
          output: {
            provider: "openai",
            rateLimits: openaiRateLimits(response.headers),
            generateStatus: 5,
            usage,
            costUSD: openaiCost(body.model, usage),
            costEstimated: true,
            images: [],
          },
        };
        const target = receiptPath(directory, task.id);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const temporary = target + "." + randomUUID() + ".tmp";
        try {
          fs.writeFileSync(temporary, JSON.stringify(result), {
            mode: 0o600,
            flag: "wx",
          });
          fs.renameSync(temporary, target);
        } finally {
          if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
        }
        return result;
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        trace({
          provider: "openai",
          path: endpoint,
          httpStatus: response?.status,
          durationMs: clock() - started,
          error: "请求结果或归档尚未确认；禁止自动重新生成",
          diagnostics: requestDiagnostics(error, { signal, timeoutSignal, phase }),
          ...(requestId && { response: { requestId } }),
          requestBytes: Buffer.byteLength(data), proxyConfigured: Boolean(cfg.openaiProxy),
          rateLimits: response ? openaiRateLimits(response.headers) : {},
        });
        throw new ProviderError("OpenAI 请求结果尚未确认，请勿重复生成", {
          code: "REQUEST_UNCONFIRMED",
        });
      } finally {
        references.length = 0;
        mask = undefined;
        markup = undefined;
      }
    },
  };
}
