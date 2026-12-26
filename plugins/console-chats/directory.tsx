import { Action, confirmDiscardChanges, Slot } from '@qq-harness/client-sdk';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { ChatDirectoryEntry } from '@qq-harness/contracts';
import { chatInitial } from '@qq-harness/contracts';
import { RateLimitSummary } from './rate-limit.js';

const DirectoryRow = memo(function DirectoryRow({
  chat,
  selected,
  checked,
  visible,
  select,
  toggle,
  snapshotAgeMs,
  stale,
}: {
  chat: ChatDirectoryEntry;
  selected: boolean;
  checked: boolean;
  visible: boolean;
  select: (key: string) => void;
  toggle: (key: string, checked: boolean) => void;
  snapshotAgeMs: number;
  stale: boolean;
}) {
  return (
    <div className={`directory-row ${selected ? 'is-selected' : ''}`} data-chat-key={chat.chatKey}>
      <input
        type="checkbox"
        aria-label={`选择 ${chat.chatKey}`}
        checked={checked}
        onChange={(event) => toggle(chat.chatKey, event.target.checked)}
      />
      <button
        type="button"
        className="chat-item"
        onClick={async () => {
          if (await confirmDiscardChanges()) select(chat.chatKey);
        }}
      >
        <span className={`directory-avatar ${chat.chatKey.startsWith('group:') ? 'group' : 'private'}`}>
          {chat.displayName.slice(0, 1)}
        </span>
        <span className="directory-name">
          <strong>{chat.displayName}</strong>
          <small>{chat.lastText || chat.chatKey}</small>
          <RateLimitSummary snapshot={chat.rateLimit} ageMs={snapshotAgeMs} stale={stale} />
        </span>
        <span
          className={`presence ${chat.denied ? 'blocked' : chat.allowed && chat.online ? 'online' : ''}`}
          title={chat.denied ? '已屏蔽' : chat.allowed ? (chat.online ? '在线' : '下线') : '未准入'}
        />
      </button>
      {visible && <Slot point="conversation.list.row-actions" context={{ chatKey: chat.chatKey }} />}
    </div>
  );
});

export const DirectoryList = memo(function DirectoryList({
  chats,
  current,
  chosen,
  choose,
  select,
  snapshotAgeMs,
  stale,
}: {
  chats: ChatDirectoryEntry[];
  current: string;
  chosen: string[];
  choose: Dispatch<SetStateAction<string[]>>;
  select: (key: string) => void;
  snapshotAgeMs: number;
  stale: boolean;
}) {
  const scroll = useRef<HTMLDivElement>(null),
    [active, setActive] = useState('');
  const chosenKeys = useMemo(() => new Set(chosen), [chosen]);
  const toggle = useCallback(
    (key: string, checked: boolean) => {
      choose((prev) => (checked ? [...prev, key] : prev.filter((item) => item !== key)));
    },
    [choose],
  );
  const groups = useMemo(() => {
    const result = new Map<string, ChatDirectoryEntry[]>();
    for (const chat of chats) {
      const letter = chat.pinnedAt ? '★' : chatInitial(chat.displayName);
      const group = result.get(letter);
      if (group) group.push(chat);
      else result.set(letter, [chat]);
    }
    return result;
  }, [chats]);
  const [visible, setVisible] = useState(() => new Set<string>());
  useEffect(() => {
    const root = scroll.current;
    if (!root || typeof IntersectionObserver === 'undefined') return;
    // Keep all native controls searchable and keyboard accessible. Only mount extension
    // slots near the viewport, since each can start a chat-specific request.
    let active = true;
    let first = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!active) return;
        const reset = first;
        first = false;
        setVisible((previous) => {
          const next = reset ? new Set<string>() : new Set(previous);
          for (const entry of entries) {
            const key = (entry.target as HTMLElement).dataset.chatKey!;
            if (entry.isIntersecting) next.add(key);
            else next.delete(key);
          }
          return next.size === previous.size && [...next].every((key) => previous.has(key)) ? previous : next;
        });
      },
      { root, rootMargin: '120px 0px' },
    );
    root.querySelectorAll('[data-chat-key]').forEach((element) => observer.observe(element));
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [groups]);
  const jump = (letter: string) => {
    const header = scroll.current?.querySelector<HTMLElement>(`[data-letter="${letter}"]`);
    if (header && scroll.current) {
      scroll.current.scrollTo({
        top:
          header.getBoundingClientRect().top -
          scroll.current.getBoundingClientRect().top +
          scroll.current.scrollTop,
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
      setActive(letter);
    }
  };
  return (
    <div className="directory-body">
      <div className="directory-scroll" ref={scroll}>
        <Action
          className={`chat-item default-chat ${current === 'default' ? 'selected' : ''}`}
          onClick={async () => {
            if (await confirmDiscardChanges()) select('default');
          }}
        >
          <span className="directory-avatar">★</span>
          <span>
            <strong>默认会话</strong>
            <small>未独立配置会话的汇总</small>
          </span>
        </Action>
        {[...groups].map(([letter, rows]) => (
          <section key={letter} className="directory-group">
            <div className="letter-heading" data-letter={letter}>
              {letter === '★' ? '置顶' : letter === '#' ? '其他' : letter}
              <small>{rows.length}</small>
            </div>
            {rows.map((chat) => (
              <DirectoryRow
                key={chat.chatKey}
                chat={chat}
                selected={current === chat.chatKey}
                checked={chosenKeys.has(chat.chatKey)}
                select={select}
                toggle={toggle}
                visible={typeof IntersectionObserver === 'undefined' || visible.has(chat.chatKey)}
                snapshotAgeMs={chat.rateLimit?.limited ? snapshotAgeMs : 0}
                stale={stale}
              />
            ))}
          </section>
        ))}
        {!chats.length ? <div className="empty">没有匹配的会话</div> : null}
      </div>
      <nav className="alphabet-index" aria-label="按首字母快速定位会话">
        {['★', '#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map((letter) => (
          <Action
            key={letter}
            title={`跳到 ${letter} 开头的会话`}
            aria-label={`跳到 ${letter} 开头的会话`}
            aria-pressed={active === letter}
            disabled={!groups.has(letter)}
            onClick={() => jump(letter)}
          >
            {letter}
          </Action>
        ))}
      </nav>
    </div>
  );
});
