# AI 生图：独立 Console 与 QQ 适配

Image Console（原 liblib-console）是独立服务，支持 LiblibAI 与 OpenAI，只管理供应商密钥、模型目录与价格、生成默认值、生成请求提示词、并发队列、通用额度约束、任务与图片归档。QQ 插件管理 QQ 业务策略、会话权限、参考图取材、上下文注入和 QQ 出站，不保存第二份生成历史。

## 配置归属

| 位置                          | 配置                                                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Console 的 /settings 独立页面 | AK/SK、回调签名密钥、并发、提交间隔、轮询与超时、默认文生图/图生图模型、模型价格、生成请求提示词注入             |
| QQ 设置 → 模型接入 → AI生图   | 全局开关、QQ 全局分钟额度、默认会话分钟额度、默认 Agent 生图/查询提示词、Console 托管目录/数据目录/端口/自动启动 |
| QQ 会话 → 设置 → AI生图       | 会话开关、默认额度或独立额度、默认 Agent 提示词或会话覆盖                                                        |
| QQ 会话 → AI生图              | 只读任务、提交时间、进度、失败原因、归档与 QQ 发送状态                                                           |

新会话与已有会话默认关闭，不允许默认批量开启。启用前必须配置有效全局和会话额度；总开关还检查 Console 的供应商凭据。开关与配置修改不会清除历史。

在仓库根目录运行 `npm ci --prefix image-console`。旧版若使用仓库外的数据，请在升级前显式指定原数据目录。Console 可通过 npm start 独立运行，也可由插件托管。默认工程目录为仓库内的 image-console，端口 3328，数据目录为工程的 data。插件只停止自己启动的实例；复用实例时核对应用、API 版本和目录。托管配置在 QQ Harness 本地保存，下次重启生效，修改前要求队列空闲。Console 不注册 QQ 实例，不接收 QQ 配置，不反向调用 QQ 配置接口。

启用自动启动时，托管进程异常退出或启动失败会自动重试，间隔从 2 秒逐步增加到最多 1 分钟。Windows 下遇到数据目录旧锁，会核对进程启动时间，确认 PID 被复用后自动清理旧锁。

## 任务和额度

Agent 工具保留 generate_image 和 get_image_generation_result。每次生成一张，支持原有 12 个 LiblibAI 模型/档位，以及 OpenAI GPT Image 的可用模型、官方快照和滚动别名。画幅不设全局默认：用户明确指定优先，其次读取参考图朝向（含 EXIF 旋转），都未提供时每个任务随机选择横版或竖版；首次选定即归档，查询、重试或重启不重新随机。参考图只能取自当前运行绑定的会话；插件传送图片字节，Console 完成转码、尺寸检查、上传和生成。参考图方向符合请求时保留原比例且不放大，过大的图片等比缩小；明确指定的方向与参考图冲突时居中裁切适配，不填充白边。

插件使用 Console 的通用 /api/generation/ 接口，传入 clientId、instanceId、requestId、scope、correlationId、tags 和 limits。scope 为当前 chatKey，tags 包含 qqharness 及 group:群号 / private:QQ号。Console 将这些标识当作不透明数据，不识别 QQ 号码或会话权限。原 UUID 保持稳定；标签支持精确筛选，q 支持号码和标签模糊搜索。

额度配置只保存在 QQ Harness。每次提交携带全局、会话两份分钟滚动约束，由 Console 根据唯一任务记录原子校验并预占。待提交任务的约束在 QQ 配置变化时同步更新；服务不维护第二份应用设置。全局 QQ 额度不统计 Console 手工任务，但所有任务共享供应商并发和提交间隔。

排队预占不会因等待过期。实际提交后按提交时间记账。确定未接单、取消未提交任务或供应商终态明确返回 pointsCost=0 才释放；未知扣费保留窗口占用。未知提交只在任务执行截止前占用并发；默认开始执行十分钟后判定本地超时失败、释放并发并发送固定失败通知，但不释放未知费用额度，不自动重提。排队不计入执行超时，截止时间随任务保存，重启不重新计时。

## 提示词、回调与观测

### 连续失败保护与运维报警

「设置 → 模型接入」的连续生图失败自动下线阈值默认5，0为关闭。生图插件按本实例跨会话任务的完成顺序计数：成功清零、取消不计失败，达到阈值自动下线；同一故障周期只触发一次。手动上线清零。计数与完成游标持久化，重复回调、轮询和重启不重复累计，升级前的历史失败不计入。QQ 只保存游标与计数，不复制 Console 任务账本。

生图插件只弱依赖 `harness.operations.alerts`：接口可用时发送通用报警，不可用时跳过并记运维日志，仍然执行下线。运维插件不包含生图失败统计逻辑。运维控制台「设置」可开启报警并指定主人 QQ；「报警记录」显示待发、已发、失败或送达未知。报警使用独立控制通道和 outbound，下线时仍可发，不能绕过启动边界、黑名单或改发其他收件人。已确认未发送时最多尝试三次，送达未知停止自动重发；待发报警重启后恢复。

Console 请求失败日志增加脱敏诊断元数据：连接/响应读取/归档阶段、允许列表中的网络错误码、进程 ID、服务停止/本地任务超时/供应商 HTTP 超时等原因。不会记录异常原文、签名 URL、代理凭据、请求图片或密钥；失败列表保留请求故障原因，不仅显示最后的超时收尾。

生成请求提示词注入属于 Console 的供应商请求策略。标准接口强制追加并归档，工具参数不能覆盖。原始、注入和最终提示词保存在 Console 的 tasks/<UUID>/；图片原文件保存在 picture/。

Agent 生图/查询提示词属于 QQ 策略，只保存在 QQ 配置。会话可以继承默认说明或单独覆盖，清空对应说明停止注入；只向当前会话已开启、对应工具可用的轮次注入。没有从 Console 获取 Agent 上下文的接口。

工具受理后立即返回 taskId，Agent 可结束本轮。Console 保存审核通过的图片后发送通用 HMAC-SHA256 完成通知，QQ 插件按持久化绑定路由到原会话并去重，在独立运行中通过 outbound 发送。继续遵守准入、暂停、会话开关、取消与发送限流。源运行正常结束不取消生成；取消或关闭能力撤销自动发送，并尝试取消未提交任务。

Console 暂时断连、凭据暂不可用或插件启动时尚未取得状态，只延迟发送，不撤销已有任务的自动发送授权。连接及服务可用性恢复后继续发送原归档文件。关闭会话能力、撤销准入或下线仍撤销自动发送；发送结果未知仍不自动重发。

新受理任务生成失败时向原会话发送一次「生图失败了 QAQ（简短原因）」，例如网络错误、等待超时、NSFW 内容限制、内容审核未通过或额度或余额不足。不附任务 ID、费用、供应商原文或敏感信息。Console 提供结构化失败类别，QQ 只发送固定短语；已确认的网络中断或服务停止优先于最后的超时收尾，未知原因不猜测为网络或 NSFW。详细诊断保留在会话 AI生图 页面及 Image Console。通知继续遵守原有权限、取消、限流和回执去重，不重新生成，也不批量补发升级前的旧失败。

QQ 只保存实例、会话、运行、任务 ID、回调去重和发送回执。任务状态、进度、扣费、失败原因和归档状态每次从 Console 拉取，仅做内存缓存。发送失败重试只取已有文件，不重新生成；发送结果未知停止自动重发。

## 管理接口

| QQ 接口                                       | 用途                                      |
| --------------------------------------------- | ----------------------------------------- |
| GET/PATCH /api/image-generation/settings      | 本地 QQ 全局开关、额度和默认 Agent 提示词 |
| GET/PATCH /api/image-generation/chat/:chatKey | 本地会话开关、额度及提示词覆盖            |
| GET/PATCH /api/image-generation/service       | 托管状态、启动参数和独立设置页链接        |
| GET /api/image-generation/status?chatKey=...  | 拉取 Console 观测数据，合并 QQ 发送回执   |
| GET /api/image-generation/models              | 转发通用模型目录                          |
| POST /hooks/image-generation                  | 签名完成回调                              |

Console 的运行源码、前端和数据结构没有 QQ 专用配置或接口。旧 /api/qqharness/* 与反向配置钩子已经移除。通用接口见 Console README。

## 迁移与验证

从上一版 Console 托管 QQ 配置的部署升级时，使用 QQ 工程的离线迁移工具：

```powershell
node --import tsx tools/migrate-image-console-boundary.ts
node manage.mjs stop
node --import tsx tools/snapshot-release.ts --offline
node --import tsx tools/migrate-image-console-boundary.ts --apply --offline
```

迁移同时持有两边锁并备份，将 QQ 策略和会话额度移回本地，删除 Console 的 QQ 配置及实例注册元数据，改写任务的不透明 scope 与额度关联。任务 ID、供应商 ID、原提交时间、扣费状态、图片和提示词档案不变，不提交或补发任务。重复执行不会重置计数。更早的旧插件账本迁移工具仍在 QQ 工程 tools 中，不属于独立 Console。

发布验收包含 QQ typecheck、单元测试、架构/依赖/引用检查、Console 语法与协议/队列测试、消费方迁移测试、构建及浏览器 E2E。自动化只使用隔离数据和 mock 网络，不读取真实密钥或调用收费模型。

### 验收版本中的图片服务

在仓库根执行 `node --import tsx tools/verify-release.ts` 会在独立构建目录生成候选版本。验收工具复制图片服务运行源码、静态页面、依赖清单和锁文件，在候选目录单独安装生产依赖。机器已有完整 npm 缓存时可设置 `npm_config_offline=true`。原生依赖与操作系统和处理器架构有关，请在目标平台构建和验收。

| 启动配置 | 使用的代码 | 使用的数据 |
| --- | --- | --- |
| 服务目录留空，版本包含图片服务 | 当前版本内的 `image-console/` | 默认仍是仓库根下的 `image-console/data/` |
| 服务目录留空，开发模式或旧版没有图片服务包 | 仓库根下的 `image-console/` | 同上 |
| 显式指定服务目录 | 指定目录，优先于版本内副本 | 默认是指定目录下的 `data/` |
| 演示模式 | 遵循同样的代码选择规则 | 演示数据目录下的 `image-generation/mock-console/` |

常规运行时，显式指定的绝对数据目录保持不变，相对数据目录按上表的默认数据目录所在的父目录解析。已有独立安装若要随主服务切换版本，请先核对并保存原数据目录的绝对路径，再清空服务目录设置，等队列结束后在维护窗口切换。保留原来的显式服务目录会继续使用对应的独立版本。版本切换和回退只处理代码与启动配置，图片数据库、凭据和归档需单独备份。

## GPT Image 与项目改名

### GPT Image 2.6 与 GIF

模型目录新增 `gpt-image-2.6-flare` 和 `gpt-image-2.6-sunburst`，均支持文生图、参考图编辑及 `auto/low/medium/high/xhigh/max` 质量档位。定价按官方每百万 token：文本输入 $5、图片输入 $8、图片输出 $30，实际费用取供应商 usage 估算。QQ 仍不能指定模型，分别使用 Image Console 的文生图与图生图默认模型。`complexity`（`low/medium/high`）控制2.6画面规划复杂度，省略使用模型默认。

工作台和 QQ `generate_image` 支持 `outputFormat=gif`，以及 `frameCount`（2–16，供应商默认9）、`frameDurationMs`（20–2000毫秒，供应商默认200，编码按10毫秒取整）。每个GIF占一张任务额度；帧数不增加任务数。用户明确要求动态图片时才用GIF，其他请求仍生成静态图。帧间隔与帧数只允许用于GIF；GIF不与流式预览、压缩、透明背景、蒙版或标注图组合，但支持静态参考图和会话人设图。

GIF需要账号具备供应商的预览权限。尺寸指每帧大小，像素预算由供应商决定；显式 `size=auto` 交给模型选择。未指定尺寸时仍根据用户方向、主图朝向或随机方向选择小尺寸帧（512×512、512×768或768×512）。过大时可减少帧数或尺寸。输出归档保留原始 GIF 字节、帧数、时长和循环信息，并校验所有帧，总像素上限4000万；QQ继续使用20MB发图上限。重启恢复回执和查询已有任务只重用归档，不重新提交收费任务。输入GIF仅取首帧作为静态参考，不把输入动画当作视频理解。

依据：[官方GIF说明](https://developers.openai.com/api/docs/guides/image-generation#generate-animated-gif-output)、[2.6 Flare](https://developers.openai.com/api/docs/models/gpt-image-2.6-flare)。

独立服务目录已改为仓库内的 image-console，端口和 /settings 链接保持不变。模型目录包含 GPT Image 2.5 Sunburst / Flare、GPT Image 2、1.5、1 Mini 及官方版本快照、chatgpt-image-latest；已下线型号不接受调用。设置页管理 OpenAI API Key 和默认质量，generate_image 可用 quality 覆盖受支持的档位。QQHarness 不允许指定模型：工具 schema 和服务入口拒绝 model 字段，向 Console 提交的请求不包含模型选择，只使用 Console 分别配置的文生图、图生图模型。独立 Console 生图工作台仍可选模型。

OpenAI 文生图使用 JSON generations，图生图直接 JSON 字节引用提交当前会话参考图，不走 Liblib OSS。任务仍立即返回本地 taskId，由共享并发队列后台生成、归档与回调。OpenAI 同步请求结果未知时在执行截止前保留并发，费用未知的额度持续按窗口保留；不通过请求 ID 虚构轮询或自动重提。任务超时与提交速率统一在 Console 运行设置管理。

任务显示 OpenAI 美元估算费用及 token 用量，Liblib 仍显示积分；两者不混算。密钥只写在 image-console 数据目录 config.json，QQ 不保存 OpenAI Key。旧数据迁移使用 tools/rename-image-console.ts：先预览，停机备份后 --apply --offline；保留旧工程备份，并校验任务 ID、供应商 ID、额度、扣费和图片字节，仅改写必要的本地文件路径。

官方依据：[生图文档](https://developers.openai.com/api/docs/guides/image-generation)、[Images API](https://developers.openai.com/api/reference/resources/images/methods/generate)、[价格](https://developers.openai.com/api/docs/pricing)。自动化测试仅使用 mock，不消耗真实生图额度。

QQ 工具额外支持 count（1–10，逐张独立排队）、size、background、outputFormat、outputCompression、inputFidelity、moderation、stream、partialImages、references（最多16个当前会话图片选择器）、mask、markup。蒙版/标注图同样只能取自当前会话，并由 Console 校验透明 PNG、尺寸与模型支持范围。批量请求逐张检查额度，部分受理时返回已入队 taskId，不重提已受理部分。用户未指定尺寸和方向时仍遵循主图朝向 / 随机横竖规则。

独立 Console 新增 /generate 生图工作台，QQ 设置中可跳转打开，不携带 QQ 会话配置。供应商代理只在 Console 运行设置配置，OpenAI 使用 http://127.0.0.1:7897，Liblib 留空直连；每个供应商独立生效。QQ 只接收生成结果与用量，仍不保存第二份任务观测记录。

## 会话图片与头像复用

### 机器人自己的形象

在具体会话的「设置 → AI生图 → 机器人人设图」上传 PNG、JPEG、WebP 或 GIF（最大10MB），也可从本会话已保存的图片选择。预览后点击「保存本会话生图」；可替换、清除并编辑人设图使用提示词。该图与使用说明只存在 QQ 会话配置中，不写入独立 Image Console，也不设为新会话默认值。图片原始字节复用媒体资源库，重启后仍可读取；清除配置不删除历史图片档案。

生图开启且配置了人设图时，插件每轮向 Agent 注入本会话的使用说明。用户明确要求机器人自拍、自己的形象或正在做某事的图片时，Agent 可设置 `generate_image.usePersonaImage=true`；服务端读取当前会话的人设图原图作为参考，普通生成省略此参数，不自动带入人设。未配置或原图不可读时明确失败，不降级为没有参考图的生成。清空使用提示词停止该段上下文注入，清除人设图后不再注入其资源 ID。

人设图与用户提供的参考图组合时保留用户图片在前、人设图追加在后，总计最多16张，不重复追加同一原图；蒙版仍对应第一张参考图。单图模型可单独使用人设图，多图组合必须由当前默认图生图模型支持，QQ 不能覆盖模型。所有原图读取仍按当前会话及来源用户重新检查准入，额度、关闭开关、异步队列、回调与出站去重规则保持一致。

媒体插件将新收到与实际发送的会话图片原始字节保存至 QQ 数据目录的 `media-assets/objects`，内容相同的图片在磁盘去重，资源 ID 和准入仍按会话隔离。后台最多同时归档两份消息；升级前的历史图片在读取时补存，不自动下载整个聊天历史。链接失效后优先读取已保存原图，不使用模型预览的缩略图代替参考图。

`fetch_avatar` 保存当前会话中获取的公开头像并返回 `assetId`，即使关闭图片识别也能获取资源信息；开启图片识别时额外提供预览。`get_message_images`、网图预览与图片工坊也返回资源 ID，工坊的预览 token 仍只用于原有发送确认，不替代持久资源。视频抽帧在实际读取时存为图片资源。未成功下载或权限被撤销的图片不能凭空恢复；未展开的转发需先展开。

`list_image_assets` 和 `get_image_asset` 查询当前会话保存的图片。`generate_image` 可提供单个 `assetId`，或在 GPT Image 的 `references`、`mask`、`markup` 中使用 `{assetId}`；旧的消息 ID 选择器继续可用。所有资源读取重新检查当前准入和来源用户权限，不允许跨会话引用。生图工具仍受全局与会话开关、滚动额度约束。原始会话图片由 QQ 媒体插件持久化，生成任务、生成图片和提示词档案仍由独立 Image Console 管理。

Console `/balance` 显示 Liblib 积分余额；无法读取余额时显示本控制台当前凭据的累计消耗，OpenAI 为美元估算。页面可见时每分钟刷新，费用未确认任务另行提示。所有 Console 页面侧栏的生成任务数字只计算排队、执行和结果待确认任务。
