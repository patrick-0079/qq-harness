import { z } from 'zod';
import { textContent } from '@qq-harness/contracts';
import type { ModelResponse, ModelResponseIssue } from '@qq-harness/domain';

// Legacy adapters retain their extraction envelope; it still enters the same source/quality checks.
export const legacyMemoryEnvelope = z.object({
  candidates: z
    .array(
      z.object({
        scope: z.enum(['chat', 'chat_person', 'person']),
        key: z.string(),
        text: z.string(),
        personId: z
          .union([z.string(), z.number().int().safe().positive().transform(String)])
          .nullable()
          .optional(),
        sourceIds: z.array(z.number().int().positive()),
        sensitive: z.boolean().default(false),
        direct: z.boolean().default(false),
        importance: z.number().default(0.5),
      }),
    )
    .max(30),
});

/** This checks syntax/declared tool schemas only. It cannot approve sources, scope or a write. */
export function memoryResponseIssue(
  response: ModelResponse,
  schemas: ReadonlyMap<string, z.ZodType>,
  maxCalls: number,
  onInvalidArguments?: (details: { tool: string; code: string }) => void,
): ModelResponseIssue | undefined {
  if (response.finishReason === 'length') return 'truncated_output';
  const calls = response.message.tool_calls ?? [];
  if (!calls.length) {
    const text = textContent(response.message.content).trim();
    if (!text.startsWith('{')) return 'missing_tool_calls';
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return 'invalid_json';
    }
    const envelope = legacyMemoryEnvelope.safeParse(raw);
    if (!envelope.success) return 'invalid_tool_arguments';
    if (!schemas.has('memory_finish') || (envelope.data.candidates.length && !schemas.has('memory_write')))
      return 'unexpected_tool';
    if (envelope.data.candidates.length + 1 > maxCalls) return 'tool_call_budget';
    return;
  }
  if (calls.length > maxCalls) return 'tool_call_budget';
  const ids = new Set<string>();
  for (const call of calls) {
    if (!call.id || ids.has(call.id)) return 'invalid_tool_arguments';
    ids.add(call.id);
    const schema = schemas.get(call.function.name);
    if (!schema) return 'unexpected_tool';
    let raw: unknown;
    try {
      raw = JSON.parse(call.function.arguments);
    } catch {
      return 'invalid_json';
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      onInvalidArguments?.({ tool: call.function.name, code: parsed.error.issues[0]!.code });
      return 'invalid_tool_arguments';
    }
  }
}
