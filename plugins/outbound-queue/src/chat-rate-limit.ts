import type { ConfigService, StorageService } from '@qq-harness/domain';

interface Reservation {
  id: string;
  at: number;
}

/** Physical sends share a durable per-chat rolling window, including sends by
 * extensions. Reserve before network I/O: an unknown result may have arrived. */
export function chatRateLimit(
  config: ConfigService,
  storage: Pick<StorageService, 'state' | 'setState'>,
  changed: (chatKey: string) => void,
) {
  const namespace = 'outbound-chat-rate-limit';
  const read = (chatKey: string, windowMs: number) => {
    const value = storage.state(namespace, chatKey) ?? [];
    if (!Array.isArray(value) || value.some((r) => !r || typeof r.id !== 'string' || !Number.isFinite(r.at)))
      throw Error('会话限流计数损坏，已停止发送');
    return (value as Reservation[]).filter((r) => r.at > Date.now() - windowMs).sort((a, b) => a.at - b.at);
  };
  const status = (chatKey: string) => {
    const cfg = config.effective(chatKey).behavior.rateLimit;
    if (!cfg.enabled) return { limited: false, used: 0, remaining: Infinity, retryAt: 0 };
    const events = read(chatKey, cfg.windowMinutes * 60000);
    const limited = events.length >= cfg.maxMessages;
    return {
      limited,
      used: events.length,
      remaining: Math.max(0, cfg.maxMessages - events.length),
      retryAt: limited ? events[events.length - cfg.maxMessages]!.at + cfg.windowMinutes * 60000 : 0,
    };
  };
  return {
    status,
    reserve(chatKey: string, id: string) {
      const cfg = config.effective(chatKey).behavior.rateLimit;
      if (!cfg.enabled) return { refund() {}, settle() {} };
      const current = status(chatKey);
      if (current.limited)
        throw Error(`会话发送限流，${new Date(current.retryAt).toISOString()} 后恢复消费，停止发送或重试`);
      storage.setState(namespace, chatKey, [
        ...read(chatKey, cfg.windowMinutes * 60000),
        { id, at: Date.now() },
      ]);
      changed(chatKey);
      const update = (settled: boolean) => {
        const events = read(
          chatKey,
          config.effective(chatKey).behavior.rateLimit.windowMinutes * 60000,
        ).filter((r) => r.id !== id);
        if (settled) events.push({ id, at: Date.now() });
        storage.setState(namespace, chatKey, events);
        changed(chatKey);
      };
      return {
        refund: () => update(false),
        // A slow adapter must not return an already-expired allowance as soon
        // as it confirms delivery. Unknown outcomes retain the same protection.
        settle: () => update(true),
      };
    },
  };
}
