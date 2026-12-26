import type { ModelMessage } from '@qq-harness/domain';

/** Responses and legacy middleware can carry provider-only fields (including name:null).
 * Reconstruct the request wire shape for every attempt, without losing reasoning/tool history. */
export function requestMessages(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((message) => {
    const name = (message as ModelMessage & { name?: unknown }).name;
    return {
      role: message.role,
      content: message.content,
      ...(typeof name === 'string' && name ? { name } : {}),
      ...(typeof message.reasoning_content === 'string'
        ? { reasoning_content: message.reasoning_content }
        : {}),
      ...(typeof message.tool_call_id === 'string' ? { tool_call_id: message.tool_call_id } : {}),
      ...(message.tool_calls
        ? {
            tool_calls: message.tool_calls.map((call) => ({
              id: call.id,
              type: call.type,
              function: { name: call.function.name, arguments: call.function.arguments },
            })),
          }
        : {}),
    };
  });
}

/** Diagnostics contain protocol identifiers only, never the upstream message/body. */
export function failureMetadata(body: string, headers: Headers) {
  let code: unknown, param: unknown;
  try {
    const parsed = JSON.parse(body);
    code = parsed?.error?.code ?? parsed?.error?.type;
    param = parsed?.error?.param;
  } catch {}
  const requestId = headers.get('x-request-id') ?? headers.get('request-id');
  return {
    ...(typeof code === 'string' &&
    /^(invalid_request_error|validation_error|invalid_value|invalid_type|unsupported_parameter|context_length_exceeded|insufficient_quota|rate_limit_exceeded|authentication_error|permission_error|server_error|bad_request)$/.test(
      code,
    )
      ? { errorCode: code }
      : {}),
    ...(typeof param === 'string' &&
    /^(messages|input|tools|tool_choice|max_tokens|max_completion_tokens|max_output_tokens|model|temperature|reasoning|reasoning_effort|enable_thinking)(?:\[\d+\]|\.(?:role|content|name|tool_calls|function|arguments|id|type|call_id|tool_call_id|reasoning_content|effort|parameters|properties|description))*$/.test(
      param,
    )
      ? { errorParam: param }
      : {}),
    ...(requestId && /^(?:req[_-][a-zA-Z0-9_-]{1,100}|[0-9a-f-]{16,64})$/.test(requestId)
      ? { requestId }
      : {}),
  };
}

export async function errorBody(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (bytes < 16000) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, 16000 - bytes);
      chunks.push(chunk);
      bytes += chunk.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const result = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(result);
}
