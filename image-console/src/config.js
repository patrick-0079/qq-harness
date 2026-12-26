import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { normalizeProxy } from "./transport.js";

export const projectDir = fileURLToPath(new URL("../", import.meta.url));
export const dataDir = resolve(projectDir, "data");
export const defaults = {
  maxConcurrency: 3,
  submitIntervalMs: 3500,
  pollIntervalMs: 3000,
  requestTimeoutMs: 30000,
  taskTimeoutMs: 1200000,
  generationTimeoutMs: 600000,
  paused: false,
  accessKey: "",
  secretKey: "",
  callbackSecret: "",
  openaiApiKey: "",
  openaiTimeoutMs: 600000,
  openaiProxy: "",
  liblibProxy: "",
};

export class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function validateSettings(settings) {
  for (const provider of ["liblib", "openai"])
    try {
      settings[provider + "Proxy"] = normalizeProxy(
        settings[provider + "Proxy"] ?? "",
      );
    } catch (error) {
      throw new AppError(error.message);
    }
  const ranges = {
    maxConcurrency: [1, 100],
    submitIntervalMs: [1000, 60000],
    pollIntervalMs: [1000, 60000],
    requestTimeoutMs: [1000, 120000],
    taskTimeoutMs: [10000, 86400000],
    generationTimeoutMs: [10000, 86400000],
    openaiTimeoutMs: [10000, 3600000],
  };
  if (Object.keys(settings).some((key) => !Object.hasOwn(defaults, key)))
    throw new AppError(
      "包含未知设置项；端口、监听地址、数据目录只能通过启动参数配置",
    );
  if (typeof settings.paused !== "boolean")
    throw new AppError("paused 必须为布尔值");
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (
      !Number.isInteger(settings[key]) ||
      settings[key] < min ||
      settings[key] > max
    ) {
      throw new AppError(`${key} 必须为 ${min}–${max} 之间的整数`);
    }
  }
  for (const key of [
    "accessKey",
    "secretKey",
    "callbackSecret",
    "openaiApiKey",
  ]) {
    if (typeof settings[key] !== "string" || settings[key].length > 1000)
      throw new AppError(`${key} 格式不正确`);
  }
  return settings;
}

export function effectiveSettings(
  settings,
  env = process.env,
  credentials = {},
) {
  return {
    ...settings,
    accessKey:
      credentials.accessKey || env.LIBLIB_ACCESS_KEY || settings.accessKey,
    secretKey:
      credentials.secretKey || env.LIBLIB_SECRET_KEY || settings.secretKey,
    callbackSecret:
      credentials.callbackSecret ||
      env.LIBLIB_CALLBACK_SECRET ||
      settings.callbackSecret,
    openaiApiKey:
      credentials.openaiApiKey || env.OPENAI_API_KEY || settings.openaiApiKey,
  };
}

export function publicSettings(settings, env = process.env, credentials = {}) {
  const effective = effectiveSettings(settings, env, credentials);
  const { accessKey, secretKey, callbackSecret, openaiApiKey, ...rest } =
    effective;
  return {
    ...rest,
    hasAccessKey: !!accessKey,
    hasSecretKey: !!secretKey,
    hasCallbackSecret: !!callbackSecret,
    hasOpenaiApiKey: !!openaiApiKey,
    credentialSource:
      credentials.accessKey || credentials.secretKey
        ? "startup"
        : env.LIBLIB_ACCESS_KEY || env.LIBLIB_SECRET_KEY
          ? "environment"
          : "file",
  };
}

export function validateRuntime({ port, host, directory }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new AppError("端口必须为 0–65535 之间的整数（0 表示自动分配）");
  if (!["127.0.0.1", "localhost", "::1"].includes(host))
    throw new AppError("监听地址仅支持 127.0.0.1、localhost 或 ::1");
  if (typeof directory !== "string" || !directory.trim())
    throw new AppError("数据目录不能为空");
}

const numericOptions = {
  "max-concurrency": ["maxConcurrency", "LIBLIB_MAX_CONCURRENCY"],
  "submit-interval-ms": ["submitIntervalMs", "LIBLIB_SUBMIT_INTERVAL_MS"],
  "poll-interval-ms": ["pollIntervalMs", "LIBLIB_POLL_INTERVAL_MS"],
  "request-timeout-ms": ["requestTimeoutMs", "LIBLIB_REQUEST_TIMEOUT_MS"],
  "task-timeout-ms": ["taskTimeoutMs", "LIBLIB_TASK_TIMEOUT_MS"],
  "generation-timeout-ms": ["generationTimeoutMs", "IMAGE_CONSOLE_GENERATION_TIMEOUT_MS"],
  "openai-timeout-ms": ["openaiTimeoutMs", "IMAGE_CONSOLE_OPENAI_TIMEOUT_MS"],
};
function integer(value, name) {
  if (!/^\d+$/.test(String(value)))
    throw new AppError(`${name} 必须为非负整数`);
  return Number(value);
}

export function parseStartup(argv = process.argv.slice(2), env = process.env) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      allowNegative: true,
      options: {
        help: { type: "boolean", short: "h" },
        port: { type: "string", short: "p" },
        host: { type: "string" },
        "data-dir": { type: "string" },
        ...Object.fromEntries(
          Object.keys(numericOptions).map((name) => [name, { type: "string" }]),
        ),
        paused: { type: "boolean" },
        "access-key": { type: "string" },
        "secret-key": { type: "string" },
        "callback-secret": { type: "string" },
        "openai-api-key": { type: "string" },
      },
    }));
  } catch {
    throw new AppError(
      "启动参数无效，请运行 npm start -- --help 查看支持的参数",
    );
  }
  if (values.help) return { help: true };
  const runtime = {
    port: integer(values.port ?? env.PORT ?? 3328, "--port / PORT"),
    host: values.host ?? env.LIBLIB_HOST ?? "127.0.0.1",
    directory: values["data-dir"] ?? env.LIBLIB_DATA_DIR ?? "data",
  };
  validateRuntime(runtime);
  runtime.directory = resolve(projectDir, runtime.directory);
  const settingsOverrides = {};
  for (const [flag, [key, variable]] of Object.entries(numericOptions)) {
    const value = values[flag] ?? env[variable];
    if (value !== undefined)
      settingsOverrides[key] = integer(value, `--${flag} / ${variable}`);
  }
  if (values.paused !== undefined) settingsOverrides.paused = values.paused;
  else if (env.LIBLIB_PAUSED !== undefined) {
    if (!["true", "false", "1", "0"].includes(env.LIBLIB_PAUSED))
      throw new AppError("LIBLIB_PAUSED 必须为 true、false、1 或 0");
    settingsOverrides.paused = ["true", "1"].includes(env.LIBLIB_PAUSED);
  }
  validateSettings({ ...defaults, ...settingsOverrides });
  const credentials = {};
  for (const [flag, key] of [
    ["access-key", "accessKey"],
    ["secret-key", "secretKey"],
    ["callback-secret", "callbackSecret"],
    ["openai-api-key", "openaiApiKey"],
  ]) {
    if (values[flag] !== undefined) {
      if (!values[flag].trim() || values[flag].length > 1000)
        throw new AppError(`--${flag} 不能为空且不能超过 1000 个字符`);
      credentials[key] = values[flag].trim();
    }
  }
  return { help: false, runtime, settingsOverrides, credentials };
}

export const startupHelp = `Image Console — 本地多供应商图片生成队列与监控

用法：npm start -- [参数]
      node src/server.js [参数]

仅启动时可配置：
  -p, --port <数字>               HTTP 端口，默认 3328；0 自动分配
      --host <地址>              127.0.0.1（默认）、localhost 或 ::1
      --data-dir <路径>          SQLite 数据目录，默认 ./data（相对项目目录）

启动时覆盖，运行后也可在页面修改：
      --max-concurrency <数字>   最大并发，默认 3
      --submit-interval-ms <毫秒> 提交间隔，默认 3500
      --poll-interval-ms <毫秒>   查询间隔，默认 3000
      --request-timeout-ms <毫秒> 请求超时，默认 30000
      --task-timeout-ms <毫秒>    监控提醒阈值，默认 1200000
      --generation-timeout-ms <毫秒> 任务执行硬超时，默认 600000（十分钟）
      --paused / --no-paused     暂停 / 恢复新任务调度

API 凭证（也可使用 LIBLIB_ACCESS_KEY / LIBLIB_SECRET_KEY 或页面配置）：
      --access-key <值>          AccessKey
      --secret-key <值>          SecretKey（建议放在 data/config.json）
      --callback-secret <值>     可选的任务完成回调 HMAC-SHA256 签名密钥
  -h, --help                     显示帮助并退出

优先级：命令行 > 环境变量 > 已保存设置 > 默认值。
支持 LiblibAI 与 OpenAI GPT Image；只有对应供应商密钥已配置时才能创建任务。
OpenAI 可通过 OPENAI_API_KEY 或 --openai-api-key 配置，--openai-timeout-ms 控制后台请求超时。
`;

// Keep request/response traces useful without exposing API credentials or signed API URLs.
export function redact(value, credentials = {}) {
  const secrets = [
    credentials.accessKey,
    credentials.secretKey,
    credentials.callbackSecret,
    credentials.openaiApiKey,
  ].filter(Boolean);
  function visit(v) {
    if (typeof v === "string") {
      for (const secret of secrets) v = v.split(secret).join("[REDACTED]");
      return v
        .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, "[REDACTED]")
        .replace(/https:\/\/openapi\.liblibai\.cloud\/[^\s"<>]*/gi, (url) =>
          url.replace(
            /([?&](?:AccessKey|Signature|SignatureNonce)=)[^&\s"<>]*/gi,
            "$1[REDACTED]",
          ),
        );
    }
    if (Array.isArray(v)) return v.map(visit);
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [
          k,
          /^(accesskey|secretkey|callbacksecret|openaiapikey|api[_-]?key|signature|signaturenonce|authorization|policy|xoss.*|x-oss-.*)$/i.test(
            k,
          )
            ? "[REDACTED]"
            : visit(x),
        ]),
      );
    return v;
  }
  return visit(value);
}
