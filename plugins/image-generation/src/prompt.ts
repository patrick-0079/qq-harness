import type { ModelMessage } from '@qq-harness/domain';

const start = '【当前会话 AI生图能力】';
const end = '【AI生图能力结束】';

/** Refresh each round so a revoked tool is never advertised by an earlier prompt. */
export function withImageGenerationCapabilities(messages: ModelMessage[], prompt: string): ModelMessage[] {
  const strip = (text: string) => text.replace(/\n?【当前会话 AI生图能力】[\s\S]*?【AI生图能力结束】/g, '');
  const output = messages.map((message) =>
    message.role !== 'system'
      ? message
      : {
          ...message,
          content:
            typeof message.content === 'string'
              ? strip(message.content)
              : Array.isArray(message.content)
                ? message.content.map((part) =>
                    part.type === 'text' ? { ...part, text: strip(part.text ?? '') } : part,
                  )
                : message.content,
        },
  );
  if (!prompt.trim()) return output;
  const hint = [start, prompt, end].join('\n');
  const index = output.findIndex((message) => message.role === 'system');
  if (index < 0) output.unshift({ role: 'system', content: hint });
  else {
    const system = output[index]!;
    output[index] = {
      ...system,
      content:
        typeof system.content === 'string'
          ? system.content + '\n' + hint
          : [...(system.content ?? []), { type: 'text', text: hint }],
    };
  }
  return output;
}
