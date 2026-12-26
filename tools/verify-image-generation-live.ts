// Explicit manual verification against the configured central service. Never
// connects to QQ or retries task submission after an uncertain response.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2);
if (!args.includes('--live')) throw Error('真实生图验证需要 --live；最多创建一张，不向 QQ 发送');
const get = (key: string) => args.find((a) => a.startsWith(key + '='))?.slice(key.length + 1);
const base = new URL(get('--console-url') ?? 'http://127.0.0.1:3328');
if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))
  throw Error('仅支持本地 Console');
const reference = get('--reference');
const response = await fetch(new URL('/api/generation/tasks', base), {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    instanceId: 'manual-verification',
    requestId: randomUUID(),
    correlationId: randomUUID(),
    clientId: 'manual-verification',
    scope: 'manual',
    prompt: 'A cheerful anime cat, safe content, clean illustration.',
    model: get('--model'),
    ...(reference ? { reference: fs.readFileSync(reference).toString('base64') } : {}),
  }),
});
if (!response.ok) throw Error('服务拒绝本次请求（HTTP ' + response.status + '），未自动重试');
const task = (await response.json()) as { id: string; state: string };
console.log(JSON.stringify({ taskId: task.id, state: task.state, console: base.origin }));
