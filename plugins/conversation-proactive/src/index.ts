import { definePlugin } from '@qq-harness/plugin-sdk';
import { configService, storageService, conversationService, accessService } from '@qq-harness/domain';
export interface TopicClock {
  lastId: number;
  nextAt: number;
  idle: number;
  every: number;
}
export function nextTopicCheck(
  previous: TopicClock | undefined,
  last: { localId: number; timestamp: number },
  idle: number,
  every: number,
  now: number,
) {
  const state =
    previous && previous.lastId === last.localId && previous.idle === idle && previous.every === every
      ? previous
      : {
          lastId: last.localId,
          nextAt: last.timestamp + idle * 1000,
          idle,
          every,
        };
  if (now < state.nextAt) return { due: false, state };
  return { due: true, state: { ...state, nextAt: now + every * 1000 } };
}
export const conversationProactive = definePlugin({
  id: 'conversation-proactive',
  name: '主动话题',
  client: { entry: 'builtin:conversation-proactive' },
  requires: [configService.id, storageService.id, conversationService.id, accessService.id],
  setup(ctx) {
    const config = ctx.use(configService),
      storage = ctx.use(storageService),
      conversation = ctx.use(conversationService),
      access = ctx.use(accessService);
    const known = new Set(storage.chatKeys ? storage.chatKeys() : storage.chats().map((c) => c.chatKey));
    const latest = new Map<string, { localId: number; timestamp: number } | undefined>();
    const dirty = new Set(known);
    const clocks = new Map<string, TopicClock | undefined>();
    let cfg = config.get();
    const plans = new Map<string, ReturnType<typeof config.effective>>();
    const refresh = () => {
      cfg = config.get();
      for (const key of [...cfg.admissions, ...Object.keys(cfg.profiles)]) known.add(key);
      plans.clear();
      for (const key of known) plans.set(key, config.effective(key));
    };
    refresh();
    ctx.effect(
      ctx.host.subscribe((event) => {
        if (event.type === 'config.changed') refresh();
        if (event.type === 'messages.changed') {
          const key = (event.payload as { chatKey?: unknown })?.chatKey;
          if (typeof key !== 'string' || !/^(group|private):\d+$/.test(key)) return;
          known.add(key);
          dirty.add(key);
          if (!plans.has(key)) plans.set(key, config.effective(key));
        }
      }),
    );
    const tick = () => {
      if (cfg.paused || ctx.signal.aborted) return;
      for (const chatKey of known) {
        const settings = plans.get(chatKey)!,
          p = settings.behavior.proactive;
        if (!p.enabled || !settings.online || settings.plugins[ctx.id] === false || !access.allowed(chatKey))
          continue;
        if (!latest.has(chatKey) || dirty.has(chatKey) || !storage.lastMessageMeta) {
          // Compatibility stores may lack change events. Built-in stores only
          // project id/time after a change, never decode media or COUNT.
          const last = storage.lastMessageMeta
            ? storage.lastMessageMeta(chatKey)
            : storage.queryMessages
              ? storage.queryMessages([chatKey], { page: 1, pageSize: 1 }).items[0]
              : storage.messages(chatKey).at(-1);
          latest.set(chatKey, last ? { localId: last.localId, timestamp: last.timestamp } : undefined);
          dirty.delete(chatKey);
        }
        const last = latest.get(chatKey);
        if (!last) continue;
        if (!clocks.has(chatKey))
          clocks.set(chatKey, storage.state(ctx.id, chatKey) as TopicClock | undefined);
        const previous = clocks.get(chatKey);
        const result = nextTopicCheck(previous, last, p.idleSeconds, p.checkEverySeconds, Date.now());
        if (previous !== result.state) {
          clocks.set(chatKey, result.state);
          storage.setState(ctx.id, chatKey, result.state);
        }
        if (!result.due) continue;
        const roll = Math.random(),
          passed = roll < p.probability;
        let runId: string | undefined, error: string | undefined;
        if (passed)
          try {
            runId = conversation.wake(chatKey, {
              signal: ctx.signal,
              reason: 'proactive',
              text: '会话达到冷场阈值，本次概率判定通过。结合最近聊天自然寻找话题；没有合适内容可静默结束。',
            });
          } catch (e) {
            error = String(e);
          }
        storage.setState(ctx.id, chatKey + ':last', {
          at: Date.now(),
          roll,
          probability: p.probability,
          passed,
          runId,
          error,
          nextAt: result.state.nextAt,
        });
      }
    };
    const timer = setInterval(() => {
      try {
        tick();
      } catch (error) {
        if (!ctx.signal.aborted) ctx.log('主动话题检查失败：' + String(error));
      }
    }, 1000);
    timer.unref?.();
    ctx.effect(() => {
      clearInterval(timer);
      known.clear();
      latest.clear();
      dirty.clear();
      clocks.clear();
      plans.clear();
    });
  },
});
