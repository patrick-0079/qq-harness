import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getCookie, setCookie } from 'hono/cookie';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { bodyLimit } from 'hono/body-limit';
import { definePlugin, type HostControl } from '@qq-harness/plugin-sdk';
import { httpService } from '@qq-harness/domain';

export function transportHttp(options: { token?: string; origins?: string[] } = {}) {
  const app = new Hono();
  const routes = new Map<string, (request: Request) => Response | Promise<Response>>();
  const webhooks = new Map<string, (request: Request) => Response | Promise<Response>>();
  let host: HostControl | undefined;
  const session = randomBytes(32).toString('hex');
  const matchToken = (value: string) => {
    const actual = Buffer.from(options.token ?? ''),
      provided = Buffer.from(value);
    return actual.length === provided.length && timingSafeEqual(actual, provided);
  };
  // Webhooks authenticate their signed raw bodies; management sessions do not
  // apply to machine callbacks. Registration is generic and plugin-owned.
  app.all('/hooks/*', async (c) => {
    const url = new URL(c.req.url);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || c.req.header('Origin'))
      return c.json({ error: 'Webhook source denied' }, 403);
    const route = webhooks.get(url.pathname);
    if (!route) return c.json({ error: 'Webhook not found' }, 404);
    return bodyLimit({ maxSize: 2 * 1024 * 1024 })(c, async () => {
      c.res = await route(c.req.raw);
    });
  });
  app.use('/api/*', (c, next) =>
    bodyLimit({
      maxSize:
        (c.req.path === '/api/extensions/import'
          ? 12
          : c.req.method === 'POST' && /^\/api\/image-assets\/[^/]+$/.test(c.req.path)
            ? 10
            : 2) *
        1024 *
        1024,
      onError: (c) => c.json({ error: { code: 'BODY_TOO_LARGE', message: '请求体超过上限' } }, 413),
    })(c, next),
  );
  app.use('/api/*', async (c, next) => {
    const url = new URL(c.req.url);
    // 默认只接受本机 Host，显式允许的前端也不能通过伪造 Host 绕过鉴权。
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      return c.json({ error: { code: 'HOST_DENIED', message: 'Host 不受信任' } }, 403);
    const origin = c.req.header('Origin');
    if (origin && origin !== url.origin && !options.origins?.includes(origin))
      return c.json({ error: { code: 'ORIGIN_DENIED', message: '请求来源不受信任' } }, 403);
    if (origin && options.origins?.includes(origin)) {
      c.header('Access-Control-Allow-Origin', origin);
      c.header('Vary', 'Origin');
      c.header('Access-Control-Allow-Headers', 'content-type,authorization,x-harness-events,prefer');
      c.header('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    }
    if (c.req.method === 'OPTIONS') return c.body(null, 204);
    if (
      options.token &&
      getCookie(c, 'harness-session') !== session &&
      !matchToken(c.req.header('Authorization')?.replace(/^Bearer /, '') ?? '')
    )
      return c.json({ error: { code: 'UNAUTHORIZED', message: '管理令牌无效' } }, 401);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    await next();
  });
  app.post('/api/session', (c) => {
    setCookie(c, 'harness-session', session, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/api',
      maxAge: 3600 * 12,
    });
    return c.json({ ok: true });
  });
  app.get('/api/health', (c) => c.json({ ok: Boolean(host), revision: host?.revision ?? 0 }));
  app.get('/api/events', (c) => {
    if (!host) return c.json({ error: { code: 'NOT_READY', message: 'HTTP 插件未就绪' } }, 503);
    const activeHost = host;
    const compact = c.req.header('X-Harness-Events') === 'refresh';
    return streamSSE(c, async (stream) => {
      // Install the abort handler before the first write, including clients that leave during hello.
      const closed = new Promise<void>((resolve) => stream.onAbort(resolve));
      let pending = 0;
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      const changes = new Map<string, { id: number; chatKey?: string }>();
      const write = async (event: string, data: string, id?: number) => {
        if (stream.aborted) return;
        if (pending >= 100) return stream.abort();
        pending++;
        try {
          await stream.writeSSE({ id: id === undefined ? undefined : String(id), event, data });
        } catch {
          stream.abort();
        } finally {
          pending--;
        }
      };
      const flush = async () => {
        // A slow tab only needs one outstanding invalidation per type, not the model output.
        const batch = [...changes];
        changes.clear();
        for (const [type, { id, chatKey }] of batch) {
          if (stream.aborted) return;
          await write(type, JSON.stringify({ chatKey }), id);
        }
        flushTimer = changes.size ? setTimeout(flush, 40) : undefined;
      };
      const unsubscribe = activeHost.subscribe((event) => {
        if (stream.aborted) return;
        if (!compact) {
          void write(event.type, JSON.stringify(event), event.id);
          return;
        }
        if (event.type === 'run.trace' || event.type === 'log') return;
        const key = (event.payload as { chatKey?: unknown } | null)?.chatKey;
        const previous = changes.get(event.type);
        // Different scopes in one batch widen to all subscribers of this type.
        const chatKey =
          typeof key === 'string' && key.length <= 256 && (!previous || previous.chatKey === key)
            ? key
            : undefined;
        changes.set(event.type, { id: event.id, chatKey });
        if (changes.size > 100) return stream.abort();
        flushTimer ??= setTimeout(flush, 40);
      });
      const timer = setInterval(() => {
        if (!pending) void write('heartbeat', '{}');
      }, 15000);
      try {
        await write('hello', JSON.stringify({ revision: activeHost.revision }));
        await closed;
      } finally {
        clearInterval(timer);
        clearTimeout(flushTimer);
        changes.clear();
        await unsubscribe();
      }
    });
  });
  app.all('/api/*', async (c) => {
    const route = [...routes]
      .sort((a, b) => b[0].length - a[0].length)
      .find(([prefix]) => c.req.path === prefix || c.req.path.startsWith(prefix + '/'));
    if (!route) return c.json({ error: { code: 'NOT_FOUND', message: '接口不存在或所属插件已停用' } }, 404);
    return route[1](c.req.raw);
  });
  app.onError((error, c) => {
    const validation = error.name === 'ZodError' || error instanceof SyntaxError;
    return c.json(
      {
        error: {
          code: validation ? 'INVALID_INPUT' : 'REQUEST_FAILED',
          message: validation ? '请求参数或 JSON 格式无效' : error.message,
        },
      },
      validation ? 400 : 409,
    );
  });
  const plugin = definePlugin({
    id: 'transport-http',
    name: 'Hono HTTP / SSE',
    setup(ctx) {
      host = ctx.host;
      ctx.provide(httpService, {
        registerWebhook: (prefix, handler) => {
          ctx.assertActive();
          if (!/^\/hooks\/[a-z0-9-]+$/.test(prefix) || webhooks.has(prefix))
            throw Error('非法或重复 webhook');
          webhooks.set(prefix, handler);
          return () => {
            if (webhooks.get(prefix) === handler) webhooks.delete(prefix);
          };
        },
        register: (prefix, handler) => {
          ctx.assertActive();
          if (!prefix.startsWith('/api/') || routes.has(prefix))
            throw new Error(`非法或重复 API 前缀：${prefix}`);
          routes.set(prefix, handler);
          return () => {
            if (routes.get(prefix) === handler) routes.delete(prefix);
          };
        },
      });
      ctx.effect(() => {
        host = undefined;
        routes.clear();
        webhooks.clear();
      });
    },
  });
  return { plugin, app };
}
