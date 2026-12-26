import { createHmac } from 'node:crypto';
import { AppError } from './config.js';

export function callbackUrl(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 4000) throw new AppError('callbackUrl 必须为有效的 HTTP(S) 地址');
  let url;
  try { url = new URL(value); } catch { throw new AppError('callbackUrl 必须为完整 URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new AppError('callbackUrl 仅支持无用户信息和片段的 HTTP(S) 地址');
  return url.href;
}

export async function deliverCallback(url, payload, secret, signal, fetchImpl = fetch) {
  const body = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json', 'X-Liblib-Event': 'task.completed', 'X-Liblib-Delivery': payload.deliveryId };
  if (secret) headers['X-Liblib-Signature'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const response = await fetchImpl(url, { method: 'POST', headers, body, redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
  await response.body?.cancel();
  if (!response.ok) throw Error(`回调 HTTP ${response.status}`);
  return response.status;
}
