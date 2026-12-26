import { textContent } from '@qq-harness/contracts';
import type { ModelMessage, ToolCall } from '@qq-harness/domain';

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function contentParts(content: ModelMessage['content']): JsonObject[] {
  const text = (value: string) => ({ type: 'input_text', text: value });
  if (typeof content === 'string') return content.length ? [text(content)] : [];
  const parts: JsonObject[] = [];
  for (const part of content ?? []) {
    if (part.type === 'text' && part.text) parts.push(text(part.text));
    if (part.type === 'image_url' && part.image_url?.url) {
      const { url, detail } = part.image_url;
      parts.push({ type: 'input_image', image_url: url, detail: detail ?? 'auto' });
    }
    if (part.type === 'video_url') parts.push(text('[当前模型无法读取视频]'));
  }
  return parts;
}

function reasoningEffort(model: string, effort: unknown): string | undefined {
  if (typeof effort !== 'string' || !/^(none|minimal|low|medium|high|xhigh|max)$/.test(effort))
    return undefined;
  const family = model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  if (/^gpt-6[.-]/.test(family)) {
    const requiresReasoning = /^(gpt-6\.2-|gpt-6\.1-sol|gpt-6-astra)/.test(family);
    return effort === 'minimal' || (effort === 'none' && requiresReasoning) ? 'low' : effort;
  }
  if (family === 'gpt-5-pro') return 'high';
  if (/^gpt-5\.(2|4|5)-pro$/.test(family)) {
    if (['none', 'minimal', 'low'].includes(effort)) return 'medium';
    return effort === 'max' ? 'xhigh' : effort;
  }
  if (family === 'gpt-5.3-codex') {
    if (['none', 'minimal'].includes(effort)) return 'low';
    return effort === 'max' ? 'xhigh' : effort;
  }
  if (/^gpt-5\.[2456](?:-|$)/.test(family)) {
    if (effort === 'minimal') return 'low';
    return effort === 'max' ? 'xhigh' : effort;
  }
  if (family === 'gpt-5.1' || /^gpt-5(?:-(mini|nano))?$/.test(family)) {
    if (effort === 'max' || effort === 'xhigh') return 'high';
    if (family === 'gpt-5.1') return effort === 'minimal' ? 'low' : effort;
    return effort === 'none' ? 'minimal' : effort;
  }
  if (/^o[134](?:-|$)/.test(family)) {
    if (effort === 'none' || effort === 'minimal') return 'low';
    return effort === 'max' || effort === 'xhigh' ? 'high' : effort;
  }
  return undefined;
}

type Replay = (model: string, message: ModelMessage) => JsonObject[] | undefined;

function requestBody(body: JsonObject, replay?: Replay): JsonObject {
  const model = typeof body.model === 'string' ? body.model : '';
  const messages = Array.isArray(body.messages) ? (body.messages as ModelMessage[]) : [];
  const input: JsonObject[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.tool_call_id,
        output: typeof message.content === 'string' ? message.content : contentParts(message.content),
      });
      continue;
    }
    const items = message.role === 'assistant' ? replay?.(model, message) : undefined;
    if (items) {
      input.push(...items);
      continue;
    }
    if (message.role === 'assistant') {
      const content = textContent(message.content);
      if (content) input.push({ type: 'message', role: 'assistant', content });
    } else {
      const parts = contentParts(message.content);
      if (parts.length) input.push({ type: 'message', role: message.role, content: parts });
    }
    for (const call of message.tool_calls ?? []) {
      input.push({
        type: 'function_call',
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      });
    }
  }
  const tools: JsonObject[] = [];
  if (Array.isArray(body.tools)) {
    for (const item of body.tools) {
      const tool = object(item);
      const spec = object(tool?.function);
      if (tool?.type === 'function' && spec)
        tools.push({ ...spec, type: 'function', strict: spec.strict ?? false });
    }
  }
  const choice = object(body.tool_choice);
  const functionName = choice?.type === 'function' ? object(choice.function)?.name : undefined;
  const toolChoice =
    typeof functionName === 'string' ? { type: 'function', name: functionName } : body.tool_choice;
  const effort = reasoningEffort(model, body.reasoning_effort);
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  return {
    model,
    input,
    store: false,
    ...(typeof maxTokens === 'number' ? { max_output_tokens: maxTokens } : {}),
    ...(effort ? { reasoning: { effort } } : {}),
    ...(/^gpt-4[.o-]/.test(model) && typeof body.temperature === 'number'
      ? { temperature: body.temperature }
      : {}),
    ...(tools.length ? { tools, ...(toolChoice ? { tool_choice: toolChoice } : {}) } : {}),
  };
}

function usageFromResponse(value: unknown) {
  const usage = object(value);
  if (!usage) return undefined;
  return {
    ...usage,
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    prompt_tokens_details: usage.input_tokens_details,
    completion_tokens_details: usage.output_tokens_details,
  };
}

type ResponseMessage = { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] };
type ReplaySave = (model: string, message: ResponseMessage, items: JsonObject[]) => void;

function responseBody(value: unknown, saveReplay?: ReplaySave): unknown {
  const response = object(value);
  const usage = usageFromResponse(response?.usage);
  const invalid = usage ? { usage } : {};
  if (!Array.isArray(response?.output) || !['completed', 'incomplete'].includes(String(response.status)))
    return invalid;

  const incomplete = response.status === 'incomplete';
  const incompleteReason = object(response.incomplete_details)?.reason;
  if (incomplete && incompleteReason !== 'max_output_tokens' && incompleteReason !== 'content_filter')
    return invalid;

  const text: string[] = [],
    calls: ToolCall[] = [],
    replay: JsonObject[] = [];
  for (const part of response.output) {
    const item = object(part);
    if (!item || typeof item.type !== 'string') return invalid;
    if (item.type === 'reasoning' && typeof item.encrypted_content === 'string') replay.push(item);
    if (item.type === 'message') {
      if (item.role !== 'assistant' || !Array.isArray(item.content)) return invalid;
      for (const part of item.content) {
        const chunk = object(part);
        if (chunk?.type === 'output_text' && typeof chunk.text === 'string') text.push(chunk.text);
        else if (chunk?.type === 'refusal' && typeof chunk.refusal === 'string') text.push(chunk.refusal);
        else return invalid;
      }
      replay.push(item);
    }
    if (item.type === 'function_call' && (!incomplete || item.status === 'completed')) {
      if (
        typeof item.call_id !== 'string' ||
        !item.call_id ||
        typeof item.name !== 'string' ||
        !item.name ||
        typeof item.arguments !== 'string'
      )
        return invalid;
      calls.push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      });
      replay.push(item);
    }
  }
  const content = text.join('') || null;
  if (!incomplete && !content && !calls.length) return invalid;
  const message: ResponseMessage = {
    role: 'assistant',
    content,
    ...(calls.length ? { tool_calls: calls } : {}),
  };
  const finishReason = incomplete
    ? incompleteReason === 'max_output_tokens'
      ? 'length'
      : 'content_filter'
    : calls.length
      ? 'tool_calls'
      : 'stop';
  if (!incomplete && calls.length) saveReplay?.(String(response.model ?? ''), message, replay);
  return { choices: [{ message, finish_reason: finishReason }], ...(usage ? { usage } : {}) };
}

export function toOpenAiResponsesBody(body: JsonObject): JsonObject {
  return requestBody(body);
}

export function fromOpenAiResponsesBody(value: unknown): unknown {
  return responseBody(value);
}

export function createOpenAiResponsesAdapter() {
  const cache = new Map<string, { message: ResponseMessage; items: JsonObject[]; expires: number }>();
  return {
    toOpenAiResponsesBody(body: JsonObject, replayScope?: string): JsonObject {
      return requestBody(body, (model, message) => {
        const calls = message.tool_calls;
        if (!replayScope || !calls?.length) return undefined;
        const key = JSON.stringify([replayScope, model, calls[0]!.id]);
        const cached = cache.get(key);
        if (
          !cached ||
          cached.expires <= Date.now() ||
          cached.message.content !== message.content ||
          JSON.stringify(cached.message.tool_calls) !== JSON.stringify(calls)
        )
          return undefined;
        return cached.items;
      });
    },
    fromOpenAiResponsesBody(value: unknown, replayScope?: string, requestedModel?: string): unknown {
      return responseBody(value, (model, message, items) => {
        const call = message.tool_calls?.[0];
        const replayModel = requestedModel || model;
        if (!replayScope || !replayModel || !call) return;
        // Encrypted reasoning is needed for stateless tool continuations. Keep it in the
        // adapter rather than passing it through middleware, traces or conversation state.
        while (cache.size >= 128) cache.delete(cache.keys().next().value!);
        cache.set(JSON.stringify([replayScope, replayModel, call.id]), {
          message,
          items,
          expires: Date.now() + 30 * 60 * 1000,
        });
      });
    },
    clear: () => cache.clear(),
  };
}
