import { z } from 'zod';
import { definePlugin } from '@qq-harness/plugin-sdk';
import { chatKeySchema, type IncomingMessage } from '@qq-harness/contracts';
import {
  accessService,
  adapterService,
  configService,
  conversationService,
  outboundService,
} from '@qq-harness/domain';
import { snowlumaService } from '@qq-harness/snowluma-runtime';

export function matchesStatusCommand(message: IncomingMessage): boolean {
  if (message.text.trim().toLowerCase() !== '#sl') return false;
  const segments = message.metadata?.segments;
  // 与原生行为一致：只接受纯文本，图片、引用和 @ 混合消息不匹配。
  return (
    segments === undefined ||
    (Array.isArray(segments) &&
      segments.length === 1 &&
      segments[0]?.type === 'text' &&
      String(segments[0]?.data?.text ?? '')
        .trim()
        .toLowerCase() === '#sl')
  );
}

function uptime(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(seconds / 86400),
    hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60),
    remaining = seconds % 60;
  if (days) return `${days}天 ${hours}小时 ${minutes}分钟`;
  if (hours) return `${hours}小时 ${minutes}分钟`;
  if (minutes) return `${minutes}分钟 ${remaining}秒`;
  return `${remaining}秒`;
}

// 独立插件依赖聊天处理；关闭聊天插件不会连带停止 SnowLuma 进程。
export const snowlumaStatusCommand = definePlugin({
  id: 'snowluma-status-command',
  name: 'SnowLuma #sl 全局响应',
  requires: [
    snowlumaService.id,
    conversationService.id,
    outboundService.id,
    configService.id,
    accessService.id,
    adapterService.id,
  ],
  setup(ctx) {
    const snow = ctx.use(snowlumaService),
      config = ctx.use(configService);
    const access = ctx.use(accessService),
      outbound = ctx.use(outboundService);
    const adapter = ctx.use(adapterService);
    const lastReplies = new Map<string, number>();
    ctx.mode({
      id: 'snowluma.status-command',
      lane: 'control',
      partitionKey: (input) => input.chatKey,
      input: z.object({ chatKey: chatKeySchema, senderId: z.string(), uptimeMs: z.number().nonnegative() }),
      execute: async (run, input) => {
        access.assert(input.chatKey, input.senderId);
        const settings = snow.getSettings().statusCommand;
        if (!settings.enabled || config.get().paused || !config.effective(input.chatKey).online) return;
        const now = Date.now();
        if (now - (lastReplies.get(input.chatKey) ?? -Infinity) < 5000) return;
        lastReplies.set(input.chatKey, now);
        // 替换函数保留用户文案中的 $&、$' 等原样文本。
        const text = settings.text.replace(/\{uptime\}/g, () => uptime(input.uptimeMs));
        return outbound.send(run, input.chatKey, text);
      },
    });
    ctx.on<{ message: IncomingMessage; localId: number; consumed: boolean }>(
      'message.command',
      async (value) => {
        if (value.consumed || !matchesStatusCommand(value.message)) return value;
        // 关闭时仍消费指令，避免模型继续回答 #sl。
        const nativeUptime = value.message.metadata?.snowlumaUptimeMs;
        const nativeHandoff =
          typeof nativeUptime === 'number' && Number.isFinite(nativeUptime) && nativeUptime >= 0;
        // 原生代码可能尚未重启；收到补丁标记后才接管真实 OneBot，避免双重回复。
        if (snow.getSettings().statusCommand.enabled && (adapter.kind !== 'onebot' || nativeHandoff)) {
          try {
            const run = ctx.host.submit({
              mode: 'snowluma.status-command',
              partitionKey: value.message.chatKey,
              input: {
                chatKey: value.message.chatKey,
                senderId: value.message.senderId,
                uptimeMs:
                  typeof nativeUptime === 'number' && Number.isFinite(nativeUptime) && nativeUptime >= 0
                    ? nativeUptime
                    : process.uptime() * 1000,
              },
              timeoutMs: 15000,
              maxWaitMs: 10000,
            });
            const result = await ctx.host.wait(run.id);
            if (result.status !== 'completed') ctx.log(`#sl 响应未发送：${result.error ?? result.status}`);
          } catch (error) {
            ctx.log(`#sl 响应未发送：${String(error)}`);
          }
        }
        return { ...value, consumed: true };
      },
      -100,
    );
    ctx.effect(() => lastReplies.clear());
  },
});
