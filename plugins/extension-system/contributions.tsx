import { Action, useHost } from '@qq-harness/client-sdk';
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ExtensionContributionDto, ExtensionPayload } from '@qq-harness/contracts';
const encode = encodeURIComponent;
export const display = (value: unknown): string =>
  typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
const safeLink = (url: string) => /^(?:https?:\/\/|\/(?!\/)|#)/i.test(url);
export function Declarative({
  payload,
  invoke,
}: {
  payload: ExtensionPayload;
  invoke: (id: string, args?: Record<string, unknown>) => Promise<void>;
}): ReactNode {
  if (!payload) return null;
  const children = payload.children?.map((child, index) => (
    <Declarative key={index} payload={child} invoke={invoke} />
  ));
  const text = payload.text ?? payload.label ?? display(payload.value);
  switch (payload.type) {
    case 'divider':
      return <hr />;
    case 'badge':
      return <span className="pill">{text}</span>;
    case 'text':
      return <p>{text}</p>;
    case 'card':
      return (
        <section className="panel">
          <h3>{payload.title}</h3>
          {text}
          {children}
        </section>
      );
    case 'metric':
      return (
        <article className="panel">
          <small>{payload.title ?? payload.label}</small>
          <strong>{display(payload.value)}</strong>
        </article>
      );
    case 'list':
      return (
        <ul>
          {payload.items?.map((item, i) => (
            <li key={i}>
              {typeof item === 'object' && item && 'type' in item ? (
                <Declarative payload={item as ExtensionPayload} invoke={invoke} />
              ) : item && typeof item === 'object' && 'text' in item ? (
                display(item.text)
              ) : (
                display(item)
              )}
            </li>
          ))}
        </ul>
      );
    case 'table':
      return (
        <table>
          <thead>
            <tr>
              {payload.columns?.map((column, i) => (
                <th key={i}>{typeof column === 'string' ? column : (column.label ?? column.key)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {payload.rows?.map((row, i) => (
              <tr key={i}>
                {Array.isArray(row)
                  ? row
                      .slice(0, payload.columns?.length || 8)
                      .map((cell, j) => <td key={j}>{display(cell)}</td>)
                  : payload.columns?.map((column, j) => (
                      <td key={j}>{display(row[typeof column === 'string' ? column : column.key])}</td>
                    ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
    case 'button':
    case 'menuItem':
      return payload.actionId ? (
        <Action type="button" onClick={() => void invoke(payload.actionId!)}>
          {text}
        </Action>
      ) : null;
    case 'link':
      return safeLink(payload.href ?? '') ? (
        <a href={payload.href} target="_blank" rel="noreferrer">
          {text}
        </a>
      ) : null;
    case 'form':
      return (
        <form
          className="form-stack"
          onSubmit={(event) => {
            event.preventDefault();
            void invoke(payload.actionId ?? '', Object.fromEntries(new FormData(event.currentTarget)));
          }}
        >
          {payload.fields?.map((field) => (
            <label key={field.name}>
              {field.label ?? field.name}
              <input
                name={field.name}
                type={field.type === 'password' ? 'password' : 'text'}
                defaultValue={field.value ?? ''}
              />
            </label>
          ))}
          <Action>{payload.submitLabel ?? '保存'}</Action>
        </form>
      );
    default:
      return null;
  }
}

export function Contributions({ point, context = {} }: { point: string; context?: Record<string, unknown> }) {
  const host = useHost();
  const [notice, setNotice] = useState('');
  const page = point.startsWith('shell.')
    ? 'shell'
    : point.startsWith('page.extensions.repository.')
      ? 'plugins'
      : point.split('.')[1]!;
  const chatKey = String(context.chatKey ?? '');
  const query = useQuery({
    queryKey: ['extension-system', 'contributions', page, chatKey],
    staleTime: 5000,
    gcTime: 60000,
    queryFn: ({ signal }) =>
      host.api.request<{ points: Record<string, ExtensionContributionDto[]> }>(
        `/api/ui/contributions?page=${encode(page)}&chat=${encode(chatKey)}`,
        { signal },
      ),
  });
  return (
    <>
      {query.data?.points[point]?.map((item) => {
        const invoke = async (actionId: string, args: Record<string, unknown> = {}) => {
          try {
            const result = await host.api.request<{
              ok: boolean;
              result?: unknown;
              error?: string;
            }>(`/api/extensions/${encode(item.ownerId)}/ui-actions/${encode(actionId)}`, {
              method: 'POST',
              body: JSON.stringify({
                ...context,
                ...args,
                chat: chatKey,
                chatKey,
              }),
            });
            setNotice(result.ok ? display(result.result ?? '已完成') : String(result.error));
            await host.queries.invalidateQueries();
          } catch (error) {
            setNotice(String(error));
          }
        };
        return (
          <div key={`${item.ownerId}/${item.id}`}>
            <Declarative payload={item.payload} invoke={invoke} />
            {item.actions?.map((action) => (
              <Action type="button" key={action.id} onClick={() => void invoke(action.actionId || action.id)}>
                {action.label || action.id}
              </Action>
            ))}
          </div>
        );
      })}
      {notice && <span role="status">{notice}</span>}
    </>
  );
}
