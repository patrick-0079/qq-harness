import { expect, test } from 'vitest';
import { z } from 'zod';
import { memoryResponseIssue } from '../plugins/agent-memory/src/protocol.js';
import type { ModelResponse } from '@qq-harness/domain';
const schemas = new Map<string, z.ZodType>([
  [
    'memory_finish',
    z
      .object({ summary: z.string().max(240), outcome: z.enum(['complete', 'no_change']).optional() })
      .strict(),
  ],
]);
const result = (args = '{"summary":"done"}'): ModelResponse => ({
  message: {
    role: 'assistant',
    content: null,
    tool_calls: [{ id: '1', type: 'function', function: { name: 'memory_finish', arguments: args } }],
  },
  usage: { input: 1, output: 1 },
});
test('wire checks accept valid JSON but reject broken, oversized summary, invalid enum, duplicate IDs and unknown tools', () => {
  expect(memoryResponseIssue(result(), schemas, 8)).toBeUndefined();
  expect(memoryResponseIssue(result('{broken'), schemas, 8)).toBe('invalid_json');
  expect(memoryResponseIssue(result(JSON.stringify({ summary: 'x'.repeat(241) })), schemas, 8)).toBe(
    'invalid_tool_arguments',
  );
  expect(memoryResponseIssue(result('{"summary":"done","outcome":"guess"}'), schemas, 8)).toBe(
    'invalid_tool_arguments',
  );
  const duplicate = result();
  duplicate.message.tool_calls!.push(duplicate.message.tool_calls![0]!);
  expect(memoryResponseIssue(duplicate, schemas, 8)).toBe('invalid_tool_arguments');
  const unknown = result();
  unknown.message.tool_calls![0]!.function.name = 'send_message';
  expect(memoryResponseIssue(unknown, schemas, 8)).toBe('unexpected_tool');
});
test('a length-terminated response is rejected as a whole even if its visible JSON parses', () => {
  expect(memoryResponseIssue({ ...result(), finishReason: 'length' }, schemas, 8)).toBe('truncated_output');
  const many = result();
  many.message.tool_calls = Array.from({ length: 9 }, (_, i) => ({
    ...many.message.tool_calls![0]!,
    id: String(i),
  }));
  expect(memoryResponseIssue(many, schemas, 8)).toBe('tool_call_budget');
});
test('legacy envelopes remain supported only when allowed by tools and batch limits', () => {
  const legacy: ModelResponse = {
    message: { role: 'assistant', content: '{"candidates":[]}' },
    usage: { input: 1, output: 1 },
  };
  expect(memoryResponseIssue(legacy, schemas, 8)).toBeUndefined();
  expect(
    memoryResponseIssue({ ...legacy, message: { role: 'assistant', content: 'plain text' } }, schemas, 8),
  ).toBe('missing_tool_calls');
  expect(
    memoryResponseIssue({ ...legacy, message: { role: 'assistant', content: '{bad' } }, schemas, 8),
  ).toBe('invalid_json');
});
