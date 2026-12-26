import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { definePlugin } from '@qq-harness/plugin-sdk';
import { modelHttpHeadersSchema } from '@qq-harness/contracts';
import { firstGifFrame, configuredFetch } from '@qq-harness/files';
import type { ChatSettings } from '@qq-harness/contracts';
import { requestMessages, failureMetadata, errorBody } from './messages.js';
import { createOpenAiResponsesAdapter } from './responses.js';
import {
  configService,
  modelService,
  modelHttpService,
  modelMiddleware,
  traceService,
  networkProxyService,
  ModelProtocolError,
  ModelBudgetError,
  type ModelMessage,
  type ModelMiddleware,
} from '@qq-harness/domain';

const toolCall = z.object({
  id: z.string(),
  type: z.literal('function'),
  function: z.object({ name: z.string(), arguments: z.string() }),
});
const usageSchema = z
  .object({
    prompt_tokens: z.number().finite().nonnegative().optional(),
    completion_tokens: z.number().finite().nonnegative().optional(),
  })
  .passthrough();
const responseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          role: z.literal('assistant'),
          content: z.string().nullable().optional(),
          reasoning_content: z
            .string()
            .nullish()
            .transform((value) => value ?? undefined),
          tool_calls: z
            .array(toolCall)
            .nullish()
            .transform((value) => value ?? undefined),
        }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  usage: usageSchema.optional(),
});
class SkippedModelCandidateError extends Error {
  constructor(
    readonly reason: 'duplicate_candidate' | 'protocol_skip',
    readonly model: string,
  ) {
    super(reason === 'duplicate_candidate' ? '相同模型渠道已尝试' : '本批已排除该协议失败候选');
  }
}
/** Legacy middleware may ignore cancellation; late results must not resume this request. */
function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(
        (value) => {
          cleanup();
          if (signal.aborted) reject(signal.reason);
          else resolve(value);
        },
        (error) => {
          cleanup();
          reject(signal.aborted ? signal.reason : error);
        },
      );
  });
}
export const modelOpenai = definePlugin({
  id: 'model-openai',
  name: 'OpenAI 兼容模型',
  requires: [configService.id],
  setup(ctx) {
    const config = ctx.use(configService);
    const openAiResponses = createOpenAiResponsesAdapter();
    // Cooldowns belong to this plugin instance and endpoint/account, never to a chat.
    // A bounded map avoids retaining credentials or growing with transient channels.
    const cooldowns = new Map<string, number>();
    ctx.effect(() => {
      cooldowns.clear();
      openAiResponses.clear();
    });
    const cooldownKey = (url: URL, apiKey: string) =>
      createHash('sha256')
        .update(url.origin + url.pathname)
        .update('\0')
        .update(apiKey)
        .digest('hex');
    const deferChannel = (key: string, retryAfter: string | null) => {
      const now = Date.now();
      const numeric = retryAfter?.trim() ? Number(retryAfter) : NaN;
      const requested = Number.isFinite(numeric)
        ? numeric * 1000
        : retryAfter
          ? Date.parse(retryAfter) - now
          : NaN;
      const until = now + Math.max(1000, Math.min(300000, Number.isFinite(requested) ? requested : 30000));
      for (const [entry, expires] of cooldowns) if (expires <= now) cooldowns.delete(entry);
      if (!cooldowns.has(key) && cooldowns.size >= 256) cooldowns.delete(cooldowns.keys().next().value!);
      const retryAt = Math.max(until, cooldowns.get(key) ?? 0);
      cooldowns.set(key, retryAt);
      return retryAt;
    };
    ctx.definePoint({
      id: 'model.http.headers',
      kind: 'transform',
      schema: modelHttpHeadersSchema,
    });
    ctx.provide(modelHttpService, {
      ready: true,
      test: (api, signal) =>
        requestModel(
          [{ role: 'user', content: '你好，请简短回复一句话，确认你能正常回答。' }],
          [],
          signal,
          { ...api, retries: 0 },
          undefined,
          { chatKey: 'default', maxTokens: 256 },
          true,
        ),
    });
    const requestModel = async (
      messages: Parameters<import('@qq-harness/domain').ModelService['complete']>[0],
      tools: Parameters<import('@qq-harness/domain').ModelService['complete']>[1],
      signal: AbortSignal,
      base: ReturnType<typeof config.get>['model'] & { proxyUrl?: string } = config.get().model,
      selection?: ChatSettings['modelSelection'],
      capture?: import('@qq-harness/domain').ModelOptions,
      selectedProvider = false,
      candidates?: { seen: Set<string>; requested: Set<string> },
      reportUsage?: (result: import('@qq-harness/domain').ModelResponse) => void,
    ): Promise<import('@qq-harness/domain').ModelResponse> => {
      let combined = AbortSignal.any([signal, ctx.signal, AbortSignal.timeout(base.timeoutMs)]);
      combined.throwIfAborted();
      let middleware: ModelMiddleware | undefined;
      try {
        middleware = ctx.use(modelMiddleware);
      } catch {
        /* 可选的模型增强插件。 */
      }
      let request: import('@qq-harness/domain').ModelRequest = {
        api: base,
        context: {
          ...capture?.context,
          chatKey: capture?.chatKey,
          runId: capture?.runId,
          auxiliary: capture?.purpose === 'auxiliary',
          purpose: capture?.purpose,
          endpointOverride: Boolean(capture?.overrides || selectedProvider),
          thinkingMode: selection?.thinkingMode,
        },
        body: {
          model: base.model,
          messages,
          ...(selection?.temperature != null ? { temperature: selection.temperature } : {}),
          ...(capture?.maxTokens
            ? { max_tokens: Math.max(1, Math.min(1000000, Math.floor(capture.maxTokens))) }
            : {}),
          ...(selection?.thinkingBudget ? { thinking_budget: selection.thinkingBudget } : {}),
          ...(selection?.thinkingEffort ? { reasoning_effort: selection.thinkingEffort } : {}),
          ...(selection?.thinkingMode === 'off'
            ? { reasoning_effort: 'none', enable_thinking: false }
            : selection?.thinkingMode === 'on'
              ? { enable_thinking: true }
              : {}),
          ...(tools.length ? { tools, tool_choice: capture?.toolChoice ?? 'auto' } : {}),
        } as Record<string, unknown>,
      };
      if (middleware) request = await abortable(() => middleware!.request(request), combined);
      // Memory maintenance has a predictable output budget, including middleware rewrites.
      let memoryBudget: number | undefined;
      if (capture?.purpose === 'memory') {
        const requested = capture.maxTokens ?? request.body.max_tokens ?? 4096;
        memoryBudget =
          typeof requested === 'number' && Number.isFinite(requested)
            ? Math.max(1, Math.min(8192, Math.floor(requested)))
            : 4096;
      }
      const cfg = request.api;
      if (cfg.timeoutMs !== base.timeoutMs)
        combined = AbortSignal.any([combined, AbortSignal.timeout(cfg.timeoutMs)]);
      if (!cfg.model || !cfg.apiKey) throw new Error('请先配置模型与 API Key');
      const url = new URL(cfg.baseUrl);
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('模型 URL 协议无效');
      const path = url.pathname.replace(/\/$/, '');
      const official = url.origin === 'https://api.openai.com';
      const candidateModel = String(request.body.model ?? cfg.model);
      const usesResponses =
        official && !path.endsWith('/chat/completions') && candidateModel !== 'gpt-5-search-api';
      const endpoint = usesResponses ? '/responses' : '/chat/completions';
      if (!path.endsWith(endpoint)) {
        url.pathname = (official ? path.replace(/\/responses$/, '') : path) + endpoint;
      }
      const channelKey = cooldownKey(url, cfg.apiKey);
      const replayScope = channelKey + '\0' + (capture?.runId ?? capture?.chatKey ?? '');
      const proxyUrl = base.proxyUrl && new URL(base.baseUrl).origin === url.origin ? base.proxyUrl : undefined;
      const candidateKey = channelKey + '\0' + candidateModel;
      if (candidates?.seen.has(candidateKey))
        throw new SkippedModelCandidateError('duplicate_candidate', candidateModel);
      candidates?.seen.add(candidateKey);
      const retryAt = cooldowns.get(channelKey);
      let advised = false;
      let gifRetried = false;
      const record = (
        kind: import('@qq-harness/contracts').TraceKind,
        title: string,
        data: unknown,
        details?: Partial<import('@qq-harness/contracts').RunTraceEvent>,
      ) => {
        if (!capture?.runId) return;
        try {
          return ctx.use(traceService).record(capture.runId, kind, title, data, details);
        } catch {
          /* Trace plugin may be disabled. */
        }
      };
      if (capture?.recovery?.rejectedCandidates.has(candidateKey))
        throw new SkippedModelCandidateError('protocol_skip', candidateModel);
      if (retryAt && retryAt > Date.now()) {
        record('model.retry', '跳过仍在限流冷却中的模型渠道', { model: request.body.model, retryAt });
        throw new Error(`模型渠道限流冷却中，约 ${Math.ceil((retryAt - Date.now()) / 1000)} 秒后可重试`);
      }
      cooldowns.delete(channelKey);
      let retriedTruncation = false;
      let truncationRetryTokens: number | undefined;
      for (let attempt = 0; ; attempt++) {
        ctx.assertActive();
        combined.throwIfAborted();
        if (Array.isArray(request.body.messages))
          request.body.messages = requestMessages(request.body.messages as ModelMessage[]);
        if (memoryBudget !== undefined) {
          const limit = truncationRetryTokens ?? memoryBudget;
          truncationRetryTokens = undefined;
          request.body.max_tokens = Math.floor(
            Math.min(limit, capture?.budget?.remainingOutputTokens ?? limit),
          );
          // A parameter middleware/retry adviser must not reintroduce media to maintenance.
          if (Array.isArray(request.body.messages))
            request.body.messages = (request.body.messages as ModelMessage[]).map((message) => ({
              ...message,
              content: Array.isArray(message.content)
                ? message.content
                    .filter((part) => part.type === 'text')
                    .map((part) => part.text ?? '')
                    .join('\n')
                : message.content,
            }));
        }
        if (
          capture?.budget &&
          (capture.budget.remainingAttempts <= 0 || capture.budget.remainingOutputTokens < 128)
        )
          throw new ModelBudgetError();
        if (capture?.budget) {
          const requested = request.body.max_tokens;
          request.body.max_tokens = Math.floor(
            Math.min(
              typeof requested === 'number' && Number.isFinite(requested) && requested > 0
                ? requested
                : capture.budget.remainingOutputTokens,
              capture.budget.remainingOutputTokens,
            ),
          );
        }
        const started = Date.now();
        const requestId = record(
          'model.request',
          `模型请求 · ${String(request.body.model)} · 尝试 ${attempt + 1}`,
          { round: capture?.round, url: url.origin + url.pathname, body: request.body },
          { status: 'running' },
        );
        try {
          const { headers } = await ctx.points.transform(
            'model.http.headers',
            {
              url: url.href,
              model: String(request.body.model ?? cfg.model),
              headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' },
            },
            combined,
          );
          let transport;
          try {
            transport = ctx.use(networkProxyService);
          } catch {
            /* Optional proxy provider. */
          }
          if (capture?.budget) capture.budget.remainingAttempts--;
          candidates?.requested.add(candidateKey);
          let wireBody = request.body;
          if (usesResponses) {
            wireBody = openAiResponses.toOpenAiResponsesBody(wireBody, replayScope);
          } else if (official) {
            const { max_tokens, enable_thinking, thinking_budget, ...chatBody } = wireBody;
            wireBody = { ...chatBody, ...(max_tokens == null ? {} : { max_completion_tokens: max_tokens }) };
          }
          const response = await configuredFetch(
            url,
            {
              method: 'POST',
              headers,
              signal: combined,
              body: JSON.stringify(wireBody),
              ...(official ? { redirect: 'error' } : {}),
            },
            proxyUrl
              ? { url: proxyUrl, mode: 'always', bypass: [], directTimeoutMs: 1000, resolveThroughProxy: true }
              : transport?.get(capture?.chatKey),
          );
          if (!response.ok) {
            const detail = response.status === 429 ? '' : await errorBody(response);
            const metadata = failureMetadata(detail, response.headers);
            record(
              'model.retry',
              `模型返回 HTTP ${response.status}`,
              { attempt: attempt + 1, status: response.status, ...metadata },
              { parentId: requestId, durationMs: Date.now() - started, status: 'failed' },
            );
            middleware?.feedback(request, { ok: false, status: response.status });
            if (response.status === 429) {
              const retryAt = deferChannel(channelKey, response.headers.get('retry-after'));
              // Do not repeat a throttled request through retry advice or the normal retry loop.
              // The caller can immediately move to an independently configured channel.
              await response.body?.cancel().catch(() => {});
              record(
                'model.retry',
                '模型渠道进入限流冷却，尝试备用模型',
                { retryAt },
                { parentId: requestId },
              );
              throw Object.assign(new Error('模型接口 HTTP 429（渠道暂时限流）'), {
                retryable: false,
                status: 429,
              });
            }
            // 错误正文可能含请求凭据或聊天正文；对管理端只暴露状态码。
            if (!advised && middleware) {
              advised = true;
              const retry = await abortable(
                () => middleware!.retry(request, response.status, detail),
                combined,
              );
              if (retry) {
                request.body = retry;
                continue;
              }
            }
            if (
              !gifRetried &&
              [400, 415].includes(response.status) &&
              /image|gif|mime|base64|图片|格式/i.test(detail)
            ) {
              gifRetried = true;
              let changed = false;
              const next = await Promise.all(
                (request.body.messages as ModelMessage[]).map(async (message) => {
                  if (!Array.isArray(message.content)) return message;
                  const content = await Promise.all(
                    message.content.map(async (part) => {
                      if (part.type !== 'image_url' || !part.image_url?.url) return part;
                      const url = await firstGifFrame(part.image_url.url);
                      if (!url) return part;
                      changed = true;
                      return { ...part, image_url: { ...part.image_url, url } };
                    }),
                  );
                  return { ...message, content };
                }),
              );
              if (changed) {
                request.body = { ...request.body, messages: next };
                record(
                  'model.retry',
                  '模型拒绝 GIF，改用首帧重试',
                  { attempt: attempt + 1 },
                  { parentId: requestId },
                );
                continue;
              }
            }
            const error = Object.assign(new Error(`模型接口 HTTP ${response.status}`), {
              status: response.status,
              ...metadata,
              retryable: response.status >= 500,
            });
            throw error;
          }
          const json: unknown = await response.json();
          const wire = usesResponses
            ? openAiResponses.fromOpenAiResponsesBody(json, replayScope, candidateModel)
            : json;
          const parsed = responseSchema.safeParse(wire);
          if (!parsed.success) {
            const charged = z.object({ usage: usageSchema }).safeParse(wire);
            if (charged.success) {
              const usage = {
                input: charged.data.usage.prompt_tokens ?? 0,
                output: charged.data.usage.completion_tokens ?? 0,
              };
              if (capture?.budget) capture.budget.remainingOutputTokens -= usage.output;
              reportUsage?.({ message: { role: 'assistant', content: null }, usage });
              record(
                'model.retry',
                '模型响应结构无效，已记录用量',
                { category: 'response_schema', httpStatus: 200, usage },
                { parentId: requestId, status: 'failed' },
              );
            }
            throw parsed.error;
          }
          const data = parsed.data;
          const raw = data.choices[0]!.message;
          const message: ModelMessage = { ...raw, content: raw.content ?? null };
          middleware?.feedback(request, { ok: true, status: response.status });
          const extraUsage = Object.fromEntries(
            Object.entries({
              cached_tokens:
                Number(
                  (data.usage?.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens ??
                    data.usage?.prompt_cache_hit_tokens ??
                    0,
                ) || 0,
              reasoning_tokens:
                Number(
                  (data.usage?.completion_tokens_details as Record<string, unknown> | undefined)
                    ?.reasoning_tokens ?? 0,
                ) || 0,
            }).filter(([, value]) => value > 0),
          );
          const result = {
            message,
            ...(data.choices[0]!.finish_reason ? { finishReason: data.choices[0]!.finish_reason } : {}),
            ...(data.usage ? { rawUsage: data.usage as Record<string, unknown> } : {}),
            usage: { input: data.usage?.prompt_tokens ?? 0, output: data.usage?.completion_tokens ?? 0 },
            ...(Object.keys(extraUsage).length ? { extraUsage } : {}),
          };
          if (capture?.budget) capture.budget.remainingOutputTokens -= result.usage.output;
          reportUsage?.(result);
          record(
            'model.response',
            '模型接口响应',
            { usage: result.usage, message: result.message },
            { parentId: requestId, durationMs: Date.now() - started, status: 'completed' },
          );
          const retry = capture?.truncationRetry;
          const budget = capture?.budget;
          if (
            result.finishReason === 'length' &&
            memoryBudget !== undefined &&
            capture?.validateResponse &&
            retry?.available &&
            budget &&
            budget.remainingAttempts > 0
          ) {
            const nextMaxTokens = Math.floor(Math.min(retry.maxTokens, budget.remainingOutputTokens, 8192));
            // A nearly exhausted task must not pay for another equivalent truncated result.
            if (nextMaxTokens >= memoryBudget + 512) {
              retry.available = false;
              retriedTruncation = true;
              record(
                'model.retry',
                '短期记忆输出截断，增加本次输出上限后重试',
                {
                  category: 'truncated_output_retry',
                  model: request.body.model,
                  round: capture.round,
                  previousMaxTokens: memoryBudget,
                  nextMaxTokens,
                },
                { parentId: requestId },
              );
              truncationRetryTokens = nextMaxTokens;
              continue;
            }
          }
          const transformed = middleware
            ? await abortable(() => middleware!.response(result, data.usage ?? {}, request), combined)
            : result;
          return capture?.validateResponse && result.finishReason === 'length'
            ? { ...transformed, finishReason: 'length' }
            : transformed;
        } catch (error) {
          combined.throwIfAborted();
          const retryAttempt = attempt - Number(retriedTruncation);
          if (
            retryAttempt >= cfg.retries ||
            (error instanceof Error && 'retryable' in error && !error.retryable) ||
            error instanceof ModelBudgetError ||
            error instanceof z.ZodError
          )
            throw error;
          await delay(Math.min(3000, 250 * 2 ** retryAttempt), undefined, { signal: combined });
        }
      }
    };
    ctx.provide(modelService, {
      complete: async (messages, tools, signal, options) => {
        const cfg = config.get();
        const settings = options ? config.effective(options.chatKey) : cfg.defaults,
          selection = { ...settings.modelSelection };
        if (options?.temperature != null) selection.temperature = options.temperature;
        if (options?.thinkingMode) selection.thinkingMode = options.thinkingMode;
        const mediaApi = (settings.legacySession.api ?? {}) as Record<string, unknown>;
        const hasVideo = messages.some(
          (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'video_url'),
        );
        const hasImage = messages.some(
          (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'),
        );
        const mediaModel = hasVideo
          ? mediaApi.videoModel || mediaApi.visionModel
          : hasImage
            ? mediaApi.visionModel
            : undefined;
        if (!options?.overrides && typeof mediaModel === 'string' && mediaModel.trim())
          selection.model = mediaModel.trim();
        if (options?.purpose === 'memory' && !settings.memoryModel.useChatModel) {
          selection.providerId = settings.memoryModel.providerId || settings.modelSelection.providerId;
          selection.model = settings.memoryModel.model;
          if (settings.memoryModel.fallbackMode === 'override')
            selection.fallbacks = settings.memoryModel.fallbacks;
          if (!selection.model) throw new Error('记忆整理的专用模型尚未配置');
        }
        const choices = [
          { providerId: selection.providerId, model: selection.model },
          ...(options?.overrides ? [] : selection.fallbacks),
        ];
        const candidates = { seen: new Set<string>(), requested: new Set<string>() };
        const skipped = { duplicate_candidate: 0, protocol_skip: 0, missing_provider: 0 };
        const recordRetry = (title: string, data: unknown) => {
          if (!options?.runId) return;
          try {
            ctx.use(traceService).record(options.runId, 'model.retry', title, data);
          } catch {
            /* Diagnostics never block fallback. */
          }
        };
        let last: unknown;
        for (const choice of choices) {
          signal.throwIfAborted();
          const providerId = choice.providerId || cfg.defaults.modelSelection.providerId;
          const provider = providerId ? cfg.providers.find((p) => p.id === providerId) : undefined;
          if (providerId && !provider) {
            skipped.missing_provider++;
            last ??= new Error('会话选择的模型渠道不存在');
            recordRetry('跳过不存在的模型渠道', {
              category: 'missing_provider',
              providerId,
              model: choice.model,
              round: options?.round,
            });
            continue;
          }
          const api = {
            ...cfg.model,
            ...(provider
              ? {
                  baseUrl: provider.baseUrl,
                  apiKey: provider.apiKey,
                  proxyUrl: options?.overrides ? undefined : provider.proxyUrl,
                }
              : {}),
            model: choice.model || cfg.defaults.modelSelection.model || cfg.model.model,
            timeoutMs: options ? selection.timeoutMs : cfg.model.timeoutMs,
            ...options?.overrides,
          };
          const billing = (usage: import('@qq-harness/domain').ModelResponse['usage']) => ({
            providerId: options?.overrides ? '' : providerId,
            model: api.model,
            currency: provider?.currency ?? 'USD',
            cost:
              !options?.overrides && provider?.priceInputPerM != null && provider.priceOutputPerM != null
                ? (usage.input * provider.priceInputPerM + usage.output * provider.priceOutputPerM) / 1000000
                : null,
          });
          const candidatesBefore = candidates.seen.size;
          try {
            const explicitEndpoint =
              Boolean(provider) ||
              choice !== choices[0] ||
              (options?.purpose === 'memory' && !settings.memoryModel.useChatModel);
            const result = await requestModel(
              messages,
              tools,
              signal,
              api,
              selection,
              options,
              explicitEndpoint,
              candidates,
              (response) => {
                try {
                  options?.onUsage?.({
                    usage: response.usage,
                    billing: billing(response.usage),
                    extraUsage: response.extraUsage,
                  });
                } catch {
                  /* Accounting observers must not cause additional model requests. */
                }
              },
            );
            const issue = options?.validateResponse?.(result);
            if (issue) throw new ModelProtocolError(issue);
            return {
              ...result,
              billing: billing(result.usage),
            };
          } catch (error) {
            signal.throwIfAborted();
            ctx.signal.throwIfAborted();
            if (error instanceof SkippedModelCandidateError) {
              skipped[error.reason]++;
              recordRetry(
                error.reason === 'duplicate_candidate' ? '跳过重复的模型渠道' : '本批跳过协议失败的模型候选',
                { category: error.reason, providerId, model: error.model, round: options?.round },
              );
              continue;
            }
            if (error instanceof ModelBudgetError) throw error;
            if (
              (error instanceof ModelProtocolError || error instanceof z.ZodError) &&
              candidates.seen.size > candidatesBefore
            ) {
              const candidate = [...candidates.seen].at(-1);
              if (candidate) options?.recovery?.rejectedCandidates.add(candidate);
            }
            const detail = error as
              | {
                  status?: number;
                  errorCode?: string;
                  errorParam?: string;
                  requestId?: string;
                }
              | null
              | undefined;
            recordRetry('模型渠道失败，检查备用渠道', {
              providerId,
              model: api.model,
              category:
                error instanceof ModelProtocolError
                  ? 'response_protocol'
                  : error instanceof z.ZodError
                    ? 'response_schema'
                    : detail?.status
                      ? 'http'
                      : error instanceof Error && /timeout/i.test(error.name)
                        ? 'timeout'
                        : 'transport_or_configuration',
              httpStatus: detail?.status,
              errorCode: detail?.errorCode,
              errorParam: detail?.errorParam,
              requestId: detail?.requestId,
              hasNextConfigured: choice !== choices.at(-1),
              round: options?.round,
              protocolIssue: error instanceof ModelProtocolError ? error.issue : undefined,
            });
            last = error;
          }
        }
        if (choices.length > 1) {
          recordRetry('模型候选已用尽', {
            category: 'fallback_exhausted',
            configuredCandidates: choices.length,
            requestedCandidates: candidates.requested.size,
            skippedDuplicates: skipped.duplicate_candidate,
            skippedProtocol: skipped.protocol_skip,
            missingProviders: skipped.missing_provider,
            round: options?.round,
          });
        }
        throw last ?? new Error('没有可用的模型');
      },
    });
  },
});
