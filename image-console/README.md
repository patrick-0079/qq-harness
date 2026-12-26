# Image Console

GPT Image 2.6 Sunburst / Flare 已接入，价格随模型目录显示。生图工作台支持 `outputFormat=gif`、`frameCount`（2–16）、`frameDurationMs`（20–2000毫秒）和2.6的 `complexity`。GIF按一张任务计数，原始多帧字节保存在 picture/，可下载和预览；需要账号开通对应GIF预览权限。GIF不支持流式预览、蒙版、标注、透明背景或压缩质量参数，静态参考图仍可使用。GIF输入仅取首帧。详见[官方说明](https://developers.openai.com/api/docs/guides/image-generation#generate-animated-gif-output)。

本地多供应商图片生成控制台，支持 LiblibAI 和 OpenAI GPT Image。使用 Node.js，提供持久化并发队列、中文页面、HTTP API、本地文件保存与任务完成回调。独立运行与 QQ Harness 无关，生产任务使用真实供应商接口；测试可注入 mock 网络。

## 启动与配置

需要 Node.js 22.13+。四个页面均使用 React 19 和 TypeScript。首次安装时请保留开发依赖，源码目录执行 `npm start`、`npm run dev` 或 `npm test` 会先编译前端。QQ Harness 的发行包已包含构建结果，运行时无需安装 React 或编译工具。

```powershell
cd D:\QQAgent\qq-harness\image-console
npm ci
npm start -- --port 8080
```

前端源码位于 `client/`，样式位于 `public/`。修改组件后执行 `npm run typecheck` 和 `npm run build`，刷新页面即可。构建会在 `dist/client/` 生成预渲染页面与共享脚本。预渲染只生成页面结构，实际任务和配置由浏览器连接本地服务后读取。

打开 http://127.0.0.1:8080。在独立的「运行设置」页面填写对应供应商密钥，或者直接编辑自动创建的 `data/config.json`：

```json
{
  "accessKey": "填写你的 AccessKey",
  "secretKey": "填写你的 SecretKey",
  "openaiApiKey": "填写你的 OpenAI API Key",
  "callbackSecret": "可选的完成回调签名密钥"
}
```

未配置对应供应商密钥时可以打开页面，但不能创建该供应商任务。页面保存的密钥只写入 `config.json`，不写入 SQLite 或 API 响应；留空保留原值。两家供应商密钥可独立配置与清除。也支持 `OPENAI_API_KEY` 或 `--openai-api-key`，`--openai-timeout-ms` 控制 OpenAI 后台请求超时。旧版 SQLite 中的凭证会在启动时迁移到此文件，已有文件中的非空凭证优先保留。

## OpenAI GPT Image

接入官方 Images API：文生图为 `POST /v1/images/generations`（JSON），图生图为 `POST /v1/images/edits`（JSON 本地图片字节），直接连接 `https://api.openai.com`。参考图不经过 Liblib OSS。支持：

- `gpt-image-2.5-sunburst`、`gpt-image-2.5-flare` 及 `2026-09-08` 快照；质量支持 auto / low / medium / high / xhigh / max。
- `gpt-image-2` 及 `2026-04-21` 快照、`gpt-image-1.5`、`gpt-image-1-mini`、`chatgpt-image-latest`；质量支持 auto / low / medium / high。
- 官方已下线的 `gpt-image-1` 和 DALL·E 不作为可调用模型。

每个任务一张图片。所有供应商共享 FIFO 队列、并发和提交间隔；后台异步执行，不要求调用方一直等待。OpenAI API 本身在请求中等待生成，服务不虚构云端百分比。网络中断或请求超时的结果未知时不自动重提；达到任务执行截止后判失败并释放本地并发，费用未知的额度仍按滚动窗口保留。落盘成功的结果可在重启后恢复。图片、原始与注入后的提示词、用量和结果保存在数据目录。历史 SQLite 文件名 `liblib.sqlite` 保持兼容。

「运行设置」可选择默认模型和 GPT Image 默认质量；原有默认模型不会因接入而改变。任务列表将 Liblib 积分与 OpenAI 美元费用分开显示，包含输入 / 输出 token。OpenAI 费用是按返回用量及公开费率计算的估算值，实际账单为准；滚动别名没有确定费率时显示待确认。

「渠道余额」位于 `/balance`，打开立即查询，在页面可见期间每 60 秒刷新，也可手动刷新。Liblib 使用当前凭据所属的已有任务查询状态，展示官方 `accountBalance` 字段；该字段可能为任务结算时余额，页面保留来源和查询时间，实时余额以供应商控制台为准。没有有效余额时显示本地记录的消耗，查询失败保留有明确日期的上次记录，不创建新生图任务。

OpenAI 当前接入没有公开余额查询能力，因此显示本控制台中当前凭据的美元消耗估算（包含归档任务），并提供官方账单入口。该合计不包含其他应用的支出；未确认费用和没有公开费率的任务单独计数，不将其当作免费，也不把消耗当作剩余余额。接口 `GET /api/balance` 只读，查询复用 Liblib 独立代理，不持久化另一份任务账本。官方依据：[Liblib 状态字段](https://resonate.feishu.cn/wiki/UAMVw67NcifQHukf8fpccgS5n6d#Pg8Od4G5hooKdFxP5r3c3Jpxn4d)、[OpenAI 预付费余额与账单](https://help.openai.com/en/articles/8264644-setting-up-and-managing-prepaid-api-billing)。

标准费率（美元 / 百万 token，按 2026-11-03 官方文档核对）：

| 模型                                        | 文本输入 | 图片输入 | 图片输出 |
| ------------------------------------------- | -------- | -------- | -------- |
| GPT Image 2.5 Sunburst / Flare、GPT Image 2 | 5        | 8        | 30       |
| GPT Image 1.5                               | 5        | 8        | 32       |
| GPT Image 1 Mini                            | 2        | 2.5      | 8        |

尺寸和质量会改变 token 数；直接 Images API 不计缓存折扣。见 [官方生图文档](https://developers.openai.com/api/docs/guides/image-generation)、[Images API 参数](https://developers.openai.com/api/reference/resources/images/methods/generate)、[官方价格](https://developers.openai.com/api/docs/pricing)。

```powershell
npm start -- --help
npm start -- --port 9080 --data-dir D:\LiblibData --max-concurrency 3 --poll-interval-ms 5000
```

| 启动参数                   | 环境变量                    | 默认值               | 运行中是否可修改 |
| -------------------------- | --------------------------- | -------------------- | ---------------- |
| `--port` / `-p`            | `PORT`                      | `3328`，`0` 自动分配 | 否，需重启       |
| `--host`                   | `LIBLIB_HOST`               | `127.0.0.1`          | 否，需重启       |
| `--data-dir`               | `LIBLIB_DATA_DIR`           | 项目目录下 `data`    | 否，需重启       |
| `--max-concurrency`        | `LIBLIB_MAX_CONCURRENCY`    | `3`                  | 页面/API         |
| `--submit-interval-ms`     | `LIBLIB_SUBMIT_INTERVAL_MS` | `3500`               | 页面/API         |
| `--poll-interval-ms`       | `LIBLIB_POLL_INTERVAL_MS`   | `3000`               | 页面/API         |
| `--request-timeout-ms`     | `LIBLIB_REQUEST_TIMEOUT_MS` | `30000`              | 页面/API         |
| `--task-timeout-ms`        | `LIBLIB_TASK_TIMEOUT_MS`    | `1200000`            | 页面/API         |
| `--generation-timeout-ms` | `IMAGE_CONSOLE_GENERATION_TIMEOUT_MS` | `600000`（十分钟） | 页面/API |
| `--paused` / `--no-paused` | `LIBLIB_PAUSED`             | `false`              | 页面/API         |
| `--access-key`             | `LIBLIB_ACCESS_KEY`         | config.json          | 启动值优先       |
| `--secret-key`             | `LIBLIB_SECRET_KEY`         | config.json          | 启动值优先       |
| `--callback-secret`        | `LIBLIB_CALLBACK_SECRET`    | config.json，可为空  | 启动值优先       |
| `--help` / `-h`            | —                           | 显示帮助并退出       | —                |

调度参数启动优先级：**命令行 > 环境变量 > 已保存设置 > 内置默认值**。明确提供的启动参数/环境变量会覆盖并保存调度设置，启动后仍可在页面修改；下次启动再次提供时再次覆盖。未提供则保留上次保存值。

凭证优先级：**命令行 > 环境变量 > 数据目录的 config.json**。启动凭证不自动写入 SQLite；页面不回显凭证或签名。密钥建议存放在 `config.json`，避免出现在进程参数或命令历史中。

监听地址支持 `127.0.0.1`、`localhost` 和 `::1`，只供本机访问。端口、监听地址与数据目录在页面中只读，设置 API 拒绝修改。数据目录的相对路径始终相对项目目录。

`npm start` / `npm run dev` 支持读取项目 `.env`。直接运行入口时可使用：

```powershell
node --env-file-if-exists=.env src/server.js --port 8080
```

## 本地文件

默认目录结构：

```text
data/
  config.json        # AccessKey、SecretKey、可选 callbackSecret
  liblib.sqlite      # 任务、调度设置与事件
  tasks/             # 标准任务的原始/注入/最终提示词与结果快照
  references/        # 等待上传的参考图片原文件
  picture/           # 图片原文件
  vide/              # 视频原文件（按要求使用此目录名）
```

`/data/` 和 `.env` 已加入 `.gitignore`，不会提交配置、密钥、数据库和生成文件。自定义 `--data-dir` 时，上述文件都位于指定目录。

云端任务成功后自动下载审核通过的图片和视频；先写临时文件，再原子替换，避免出现不完整文件。支持 PNG/JPEG/WebP/GIF/AVIF、MP4/WebM/MOV；图片最大 50MB，视频最大 512MB，单个文件下载超时 120 秒。保存文件名包含本地任务 UUID 和输出序号，记录原地址、本地路径、大小和 SHA-256。

`GET /api/tasks/:id` 的 `files` 包含本地文件信息；`images[].imageUrl` 和 `videos[].videoUrl` 在保存后指向 `/files/picture/...`、`/files/vide/...`。页面直接预览本地图片/视频，视频支持 HTTP Range 分段读取。`output` 保留 Liblib 原始返回 JSON。

生成状态与保存状态分别记录。云端生成成功但下载失败时，`status` 仍为 `succeeded`，`archiveStatus` 为 `partial` 或 `failed`，`archiveErrors` 记录失败信息。可在页面点击「重试保存」或调用 `POST /api/tasks/:id/archive`，只重试未完成的下载，不重新生成、不重复扣生图积分。重启会恢复中断的保存。旧输出链接已过期时可能无法补存。

任务列表设有「失败原因」列，直接显示原因和已知供应商错误码，生图工作台也显示同样的说明。历史错误在读取时补充可读解释，不改写原始任务或重新提交；详情保留原始脱敏错误。例如 `unsupported_country_region_territory` 显示为「OpenAI 拒绝请求：当前访问地区不受支持」。

## HTTP API 与完成回调

所有写请求使用 `Content-Type: application/json`。在服务端配置好 Liblib 密钥后，通过本地 HTTP API 提交任务，无需打开页面或再次传供应商密钥。

创建任务示例；`callbackUrl` 可省略，每个任务会单独回调：

```json
{
  "title": "秋日森林",
  "preset": "star3",
  "callbackUrl": "http://127.0.0.1:9000/liblib/completed",
  "body": {
    "templateUuid": "5d7e67009b344550bc1aa6ccbfa1d7f4",
    "generateParams": {
      "prompt": "秋日森林，晨光，电影质感",
      "aspectRatio": "square",
      "imgCount": 1
    }
  }
}
```

```powershell
$liblibBaseUrl = 'http://127.0.0.1:8080'
$liblibRequest = Get-Content -Raw -LiteralPath .\request.json
$liblibCreated = Invoke-RestMethod -Uri "$liblibBaseUrl/api/tasks" -Method Post -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($liblibRequest))
$liblibTaskId = $liblibCreated.tasks[0].id
Invoke-RestMethod -Uri "$liblibBaseUrl/api/tasks/$liblibTaskId"
```

完成通知为 `POST callbackUrl`，HTTP(S) 均可，包括本机接收服务。成功任务完成本地保存尝试后发送通知；失败、取消的任务也会通知。提交结果待确认时尚未结束，不发送完成通知。保存部分失败时回调中包含错误与已经保存的文件。

回调 Body 示例（字段已精简）：

```json
{
  "event": "task.completed",
  "deliveryId": "稳定的通知 UUID",
  "taskId": "本地任务 UUID",
  "remoteId": "Liblib generateUuid",
  "status": "succeeded",
  "input": {},
  "output": {},
  "files": [
    {
      "kind": "image",
      "path": "D:\\QQAgent\\image-console\\data\\picture\\任务UUID-1.png",
      "url": "/files/picture/任务UUID-1.png",
      "size": 12345,
      "sha256": "..."
    }
  ],
  "archiveStatus": "complete",
  "archiveErrors": [],
  "finishedAt": 1793620000000,
  "timing": { "queueMs": 1000, "runMs": 9000, "totalMs": 10000 }
}
```

接收方返回任意 2xx 即确认送达。单次超时 10 秒，最多自动尝试 5 次，按 1、2、4、8 秒退避；每次尝试会记录事件。通知状态持久化，重启后恢复未确认发送。同一通知重试时 `deliveryId` 和 Body 保持不变，可能重复投递，接收方应按 `deliveryId` 去重。全部失败后可调用重试接口或在页面点击「重试回调」。回调重试不会重新生成或重新下载。

回调头：

- `X-Liblib-Event: task.completed`
- `X-Liblib-Delivery: <deliveryId>`
- 配置 `callbackSecret` 后增加 `X-Liblib-Signature: sha256=<hex>`，值为对**原始 HTTP Body 字节**使用该密钥计算的 HMAC-SHA256。接收方应在 JSON 解析前按原始字节验签。未配置时不发送签名头。

| 接口                                                        | 用途                                                                                             |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `POST /api/tasks`                                           | 创建任务；批量使用 `{ "tasks": [...] }`，最多 50 个                                              |
| `GET /api/state?status=queued&q=关键词&offset=0&limit=30`   | 列表与统计，`status=active` 查询全部并发占位任务                                                 |
| `GET /api/tasks/:id`                                        | 状态、输入、输出、本地文件、回调状态和最近 200 个事件                                            |
| `GET /api/tasks/:id/export`                                 | 导出含全部事件的 JSON                                                                            |
| `POST /api/tasks/:id/cancel`                                | 取消尚未提交的排队任务，Body `{}`                                                                |
| `POST /api/tasks/:id/retry`                                 | 从结束任务创建新的生图任务，Body `{}`                                                            |
| `POST /api/tasks/:id/archive`                               | 重试本地保存，Body `{}`                                                                          |
| `POST /api/tasks/:id/callback/retry`                        | 手动重试完成通知，Body `{}`                                                                      |
| `POST /api/tasks/:id/reconcile`                             | 绑定未知提交的 `{ "remoteId": "云端UUID" }`；或 `{ "confirmRemoteFinished": true }` 明确释放占位 |
| `GET /api/settings`                                         | 脱敏设置和只读启动信息                                                                           |
| `PATCH /api/settings`                                       | 修改调度参数和 config.json 中的密钥，如 `{ "maxConcurrency": 3 }`                                |
| `GET /api/presets`                                          | 可用模板和接口路径                                                                               |
| `GET /api/events`                                           | SSE 变化通知                                                                                     |
| `GET /api/health`                                           | 健康检查                                                                                         |
| `GET /files/picture/:filename`、`GET /files/vide/:filename` | 读取本地输出文件，视频支持 Range                                                                 |

任务和设置接口均不再接受旧版 `mode` 字段。服务只接受本机 Host 和同源浏览器请求；没有远程登录系统。

## 队列与异常恢复

- FIFO 队列分别控制最大并发与提交间隔。降低并发后等待现有云端任务结束，不会中止它们。
- 暂停调度仍会查询已有任务，也会继续保存文件和发送完成通知。
- 提交超时、中断、缺失 UUID 时进入「结果待确认」，只在执行截止前保留并发，不自动重复提交。任务执行硬超时默认十分钟，从开始准备/提交时算起，不包括排队和 QQ 发送。截止后中止本地请求或轮询，标为 `failed / TASK_TIMEOUT` 并释放并发，后续队列继续。尚未提交时退还额度；已提交但费用未知时保留额度，不把本地超时当作供应商取消或免费。迟到响应不会覆盖失败状态或自动发送图片。截止时间随任务保存，重启不重新计时。
- 查询失败退避重试；本地监控阈值只触发提醒，仍持续查询并保留占位。运行中的远端任务不支持本地取消。
- 任务绑定原账号 AccessKey 指纹，换账号后等待恢复原账号密钥；不同账号建议使用不同数据目录。
- 旧版模拟任务在升级时归档并退出调度，数据库中保留历史及事件，不会转换为收费 API 任务。真实 API 记录继续恢复。

## 模型与接口

签名与限流实现参考 [LiblibAI API 文档](https://resonate.feishu.cn/wiki/UAMVw67NcifQHukf8fpccgS5n6d) 可读取部分，部分后续正文需要登录。Star-3 和自定义模型模板也参考工作区已有适配器，ComfyUI 状态语义参考 [Liblib 官方 API 页面](https://www.liblib.art/apis/workflow?modelInfoPath=8b058f153fb74e818edf32ba2d6fc1a7&uuid=742dbd5f55b64e78be3e22b009fc9c8c)。

服务端以 HMAC-SHA1 和无填充 Base64URL 对 `https://openapi.liblibai.cloud` 的请求签名，不跟随 API 重定向。默认本地 3 并发、3500 毫秒提交间隔，可按账号权益配置。OpenAI 的 IPM/TPM 配额不等于本地并发数；当前 GPT Image 2 官方 Build 档为每分钟 20 张、250000 TPM，因此默认提交速率保守限制在约每分钟 18 次以内。实际组织/项目配额以官方 Limits 页面或生图响应中的限流头为准，不把最低档配额当作当前账号实测值。供应商返回可读限流头时，保存在该任务请求记录及输出中；不返回时不推测。[官方模型限额](https://developers.openai.com/api/docs/models/gpt-image-2)、[限流说明](https://developers.openai.com/api/docs/guides/rate-limits)。

提供 Star-3 文生图/图生图、自定义模型、ComfyUI 和高级 JSON 入口。ComfyUI 需要粘贴相应工作流的完整请求 Body；自定义模型需要 checkPointId。图生图使用可被 Liblib 访问的参考图 URL，标准生图接口支持本地参考图片上传。高级模式需填写对应接口的最新参数；只有云端审核通过的图片/视频会下载。

## 维护与验证

```powershell
npm run check
npm test
```

测试使用系统临时目录、替代网络响应和本机回调接收服务，不读取生产任务、不调用付费生图。覆盖队列、签名适配器、配置优先级、旧数据迁移、密钥文件、本地图片/视频保存、分段读取、完成回调、签名与重试。

数据使用 SQLite WAL 与事务，目录锁避免多个服务同时调度相同任务。历史数据不自动清理。备份前停止服务，复制整个数据目录；其中包含本地明文密钥，请限制目录访问。开发可运行 `npm run dev -- --port 8080`，日常使用建议 `npm start`，避免代码改变触发重启而中断提交。

任务列表单独展示实际调用模型/档位和消耗积分；0 分按 0 显示，尚未确认扣费时显示“待确认”。标准任务使用提交时记录的模型，历史高级 JSON 任务按接口模板和档位参数识别，无法识别时明确标记。

## 通用生图服务接口

本项目可独立启动，不依赖外部应用、会话管理或 Agent。运行设置是独立页面 /settings，可直接访问、刷新和收藏。凭据、并发、提交间隔、默认模型、模型价格及生成请求提示词在这里管理。

- GET /api/models：12 个官方生图模型和档位、支持能力与价格。
- GET/PATCH /api/generation/settings：默认文生图/图生图模型、生成请求提示词注入。
- POST /api/generation/tasks：标准化单张文生图/图生图。参数包括 prompt、可选 model/aspect/reference（最多 10MB 的 base64 图片）、callbackUrl、title、tags。
- clientId、instanceId、requestId 是幂等命名空间；scope、correlationId 是调用方的通用关联标识。相同请求返回已有任务，不同内容复用同一标识会返回冲突。
- POST /api/generation/status：按 clientId、instanceId、可选 scope 查询任务、共享队列及传入 limits 的使用量。
- GET /api/generation/request：按同一命名空间和 requestId 找回受理结果。
- GET /api/generation/tasks/:id 及其 cancel/archive 操作：同样携带 clientId、instanceId、scope。
- GET /api/state?tag=project:demo&q=demo：任务标签精确筛选与模糊搜索，可组合。

调用方可以在任务提交时传入 limits 数组，每项为 { key, label, windowMinutes, maxImages }。这是任务的额度约束；服务不保存调用方的业务配置。相同 key 的任务共享任意连续 X 分钟内最多 Y 张的额度。检查、预占、任务保存处于同一 SQLite 事务；排队预占不因等待过期，提交后按提交时间计数。明确未接单或 pointsCost=0 才退还；未知扣费保留到窗口结束。PATCH /api/generation/constraints 可更新指定命名空间及 scope 中尚未提交任务的约束，保留全部历史。

调用方自行管理开关、权限、额度配置、Agent 提示词、发送与回调路由。服务只执行通用生成、调度、标签检索、额度校验、归档和签名完成通知。任务观测与计费记录只保存在服务端，消费方无需再保存副本。

画幅按任务选择：明确提供 aspect（square/portrait/landscape）优先；否则读取参考图的实际朝向（考虑 EXIF），无图时在横版/竖版中随机选择。没有全局默认画幅配置。任务归档 aspect、aspectSource、referenceSize，重复请求返回同一方向。参考图方向一致时不放大、不补边，过大时等比限制到 1536 像素；方向明确冲突时按目标方向居中裁切。高级 JSON 中已有的显式参数保持原值。

## 生图工作台与高级参数

独立页面 `/generate` 提供提示词、模型与价格、多参考图、质量、精确尺寸、透明背景、PNG/JPEG/WebP、压缩质量、输入保真度、透明 PNG 蒙版、GPT Image 2.5 标注图，以及流式中间预览。数量 1–10 拆成逐张排队任务，每个请求的 n 固定为 1，额度和并发按张记账。匿名 safety_identifier 由服务端生成；过时的 user、response_format 和 DALL·E 专用 style 不透传。

GPT Image 参考图最多 16 张，每张 10MB、合计 40MB；保留完整构图并按 EXIF 校正，不为输出方向裁掉参考内容。蒙版/标注图须为含透明像素的 PNG，与主图方向校正后的尺寸相同，两者互斥。2 / 2.5 自动处理输入保真度，1.5 可选 Low/High，Mini 仅 Low。高级参数被原样归档到任务 options；不支持的组合在提交供应商前拒绝。

流式预览不会发送到 QQ。最终完成事件归档成功后才进入回调发送；每幅预览另计 100 个图片输出 token。中间预览与最终文件分开存储，重启不重新生成。

运行设置可为 OpenAI 和 LiblibAI 独立设置 HTTP(S) 流量代理，留空直连，地址也可填写 `127.0.0.1:7897`。OpenAI 代理用于其 API；Liblib 代理用于 API、OSS 上传和结果下载。代理不会改变其他供应商、回调或调用方的网络设置；媒体下载仍校验公网 IP 和每次跳转。
