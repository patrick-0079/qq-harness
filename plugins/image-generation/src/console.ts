import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { PluginContext } from '@qq-harness/plugin-sdk';
import type { ImageGenerationSettings } from '@qq-harness/contracts';

export interface ConsoleOptions {
  demo?: boolean;
  callbackBaseUrl?: string;
  directory?: string;
  releaseDirectory?: string;
  managerOptions?: Record<string, unknown>;
}
const initialRetryDelayMs = 2000;
const maximumRetryDelayMs = 60000;
const stableUptimeMs = 60000;

export function consolePaths(
  root: string,
  dataDir: string,
  settings: ImageGenerationSettings['console'],
  options: ConsoleOptions,
) {
  const custom = options.directory || settings.directory;
  const source = path.resolve(root, custom || 'image-console');
  const packaged = options.releaseDirectory && path.resolve(options.releaseDirectory, 'image-console');
  return {
    directory: !custom && packaged && fs.existsSync(packaged) ? packaged : source,
    // Relative data paths stay stable even when the selected code release changes.
    dataDirectory: options.demo
      ? path.join(dataDir, 'image-generation', 'mock-console')
      : path.resolve(source, settings.dataDirectory || 'data'),
  };
}

export function workspaceRoot() {
  let root = path.dirname(fileURLToPath(import.meta.url));
  while (
    !fs.existsSync(path.join(root, 'package.json')) ||
    JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name !== 'qq-harness'
  ) {
    const parent = path.dirname(root);
    if (parent === root) throw Error('找不到 qq-harness 工程根');
    root = parent;
  }
  return root;
}
export class ConsoleConnection {
  baseUrl = '';
  directory = '';
  dataDirectory = '';
  ready = false;
  error = '';
  private child?: ChildProcess;
  private application?: { close(): Promise<void> };
  private stopped = false;
  private verified = false;
  private lifetime = new AbortController();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryDelayMs = initialRetryDelayMs;
  private readySince?: number;
  private starting?: Promise<void>;
  constructor(
    private ctx: PluginContext,
    private dataDir: string,
    private settings: () => ImageGenerationSettings['console'],
    readonly options: ConsoleOptions,
  ) {}
  settingsUrl() {
    return this.baseUrl ? this.baseUrl + '/settings' : '';
  }
  private get signal() {
    return AbortSignal.any([this.ctx.signal, this.lifetime.signal]);
  }
  async request<T = any>(
    endpoint: string,
    body?: unknown,
    method = body === undefined ? 'GET' : 'POST',
  ): Promise<T> {
    if (!this.baseUrl) throw Error('Image Console 尚未启动');
    if (endpoint !== '/api/health' && !this.verified) throw Error('Image Console 身份尚未核对');
    let response: Response;
    const signal = this.signal;
    try {
      response = await fetch(this.baseUrl + endpoint, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        headers: { 'content-type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      });
    } catch {
      signal.throwIfAborted();
      this.ready = false;
      this.verified = false;
      this.error ||= 'Image Console 连接不可用';
      throw Error(this.error);
    }
    const value = await response.json();
    if (!response.ok) throw Error(typeof value.error === 'string' ? value.error : 'Image Console 请求失败');
    return value as T;
  }
  secret() {
    try {
      return (
        (JSON.parse(
          fs.readFileSync(path.join(this.dataDirectory, 'config.json'), 'utf8').replace(/^\uFEFF/, ''),
        ).callbackSecret as string) ?? ''
      );
    } catch {
      return '';
    }
  }
  status() {
    return {
      ready: this.ready,
      owned: Boolean(this.child || this.application),
      pid: this.child?.pid ?? null,
      baseUrl: this.baseUrl,
      directory: this.directory,
      dataDirectory: this.dataDirectory,
      error: this.error,
    };
  }
  async check() {
    const signal = this.signal;
    signal.throwIfAborted();
    if (this.starting) return this.starting;
    try {
      this.verify(await this.request('/api/health'));
      signal.throwIfAborted();
      this.markReady();
    } catch (error) {
      signal.throwIfAborted();
      this.ready = false;
      this.verified = false;
      this.error = error instanceof Error ? error.message : 'Image Console 不可用';
      if (!this.retryTimer && this.canStartManaged()) return this.start();
      throw Error(this.error);
    }
  }
  private canStartManaged() {
    return (
      !this.options.demo &&
      !this.stopped &&
      !this.ctx.signal.aborted &&
      this.settings().autoStart &&
      !this.child &&
      !this.application
    );
  }
  private clearRetry() {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
  private markReady() {
    this.verified = true;
    this.ready = true;
    this.error = '';
    this.readySince ??= Date.now();
    this.clearRetry();
  }
  private scheduleRetry() {
    if (this.retryTimer || !this.canStartManaged()) return;
    // A process that exits shortly after becoming ready still counts as an unstable start.
    if (this.readySince !== undefined && Date.now() - this.readySince >= stableUptimeMs)
      this.retryDelayMs = initialRetryDelayMs;
    this.readySince = undefined;
    const retryDelay = this.retryDelayMs;
    this.retryDelayMs = Math.min(retryDelay * 2, maximumRetryDelayMs);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.canStartManaged()) void this.start().catch(() => {});
    }, retryDelay);
    this.retryTimer.unref();
  }
  start() {
    const signal = this.signal;
    return (this.starting ??= this.startInstance(signal)
      .catch((error: unknown) => {
        if (!signal.aborted) {
          this.error = error instanceof Error ? error.message : 'Image Console 启动失败';
          this.scheduleRetry();
        }
        throw error;
      })
      .finally(() => {
        this.starting = undefined;
      }));
  }
  private async startInstance(signal: AbortSignal) {
    if (signal.aborted || this.ready || this.child || this.application) return;
    const cfg = this.settings(),
      root = workspaceRoot();
    const paths = consolePaths(root, this.dataDir, cfg, this.options);
    this.directory = paths.directory;
    this.dataDirectory = paths.dataDirectory;
    if (this.options.demo) {
      // The demo uses the real service with injected mock network adapters and
      // its own data directory; no production settings or API credentials load.
      const load = (name: string): Promise<any> =>
        import(pathToFileURL(path.join(this.directory, 'src', name)).href);
      const [{ createApplication }, { AssetStorage }, { openaiProvider }] = await Promise.all([
        load('server.js'),
        load('assets.js'),
        load('openai-provider.js'),
      ]);
      this.ctx.assertActive();
      signal.throwIfAborted();
      const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } })
        .png()
        .toBuffer();
      const assets = new AssetStorage(this.dataDirectory, {
        fetchImpl: async () => new Response(png, { headers: { 'content-type': 'image/png' } }),
      });
      const app = createApplication({
        directory: this.dataDirectory,
        port: 0,
        backend: 'mock',
        managerOptions: {
          env: {},
          providerFactory: (task: any, options: any) =>
            task.input.provider === 'openai'
              ? openaiProvider({
                  ...options,
                  directory: this.dataDirectory,
                  assets,
                  fetchImpl: async (_url: string, options: { body: string }) => {
                    const input = JSON.parse(options.body);
                    let output = png;
                    if (input.output_format === 'webp') output = await sharp(png).webp().toBuffer();
                    if (input.output_format === 'jpeg') output = await sharp(png).jpeg().toBuffer();
                    if (input.output_format === 'gif') {
                      const frames = input.frame_count ?? 9;
                      const pixels = Buffer.alloc(4 * 4 * frames * 3);
                      for (let frame = 0; frame < frames; frame++)
                        pixels.fill(frame % 2 ? 45 : 230, frame * 48, (frame + 1) * 48);
                      output = await sharp(pixels, {
                        raw: { width: 4, height: 4 * frames, channels: 3, pageHeight: 4 },
                      })
                        .gif({ loop: 0, delay: Array(frames).fill(input.frame_duration_ms ?? 200) })
                        .toBuffer();
                    }
                    const partials = input.stream ? (input.partial_images ?? 0) : 0;
                    const usage = {
                      input_tokens: 30,
                      input_tokens_details: { text_tokens: 10, image_tokens: 20 },
                      output_tokens: 100 + 100 * partials,
                      total_tokens: 130 + 100 * partials,
                    };
                    const result = { data: [{ b64_json: output.toString('base64') }], usage };
                    const text = input.stream
                      ? [
                          ...Array.from(
                            { length: partials },
                            (_, i) =>
                              'data: ' +
                              JSON.stringify({
                                type: 'image_generation.partial_image',
                                partial_image_index: i,
                                b64_json: output.toString('base64'),
                              }) +
                              '\n\n',
                          ),
                          'data: ' +
                            JSON.stringify({
                              type: 'image_generation.completed',
                              b64_json: output.toString('base64'),
                              usage,
                            }) +
                            '\n\n',
                        ].join('')
                      : JSON.stringify(result);
                    return new Response(text, {
                      headers: {
                        'content-type': input.stream ? 'text/event-stream' : 'application/json',
                        'x-request-id': 'req-mock-' + crypto.randomUUID(),
                      },
                    });
                  },
                })
              : {
                  upload: async () => 'https://fixture.invalid/reference.png',
                  submit: async () => 'mock-' + crypto.randomUUID(),
                  query: async () => ({
                    generateStatus: 5,
                    pointsCost: 1,
                    images: [{ imageUrl: 'https://fixture.invalid/result.png', auditStatus: 3 }],
                  }),
                },
          assetStorage: assets,
          ...this.options.managerOptions,
        },
      });
      app.manager.configure({ pollIntervalMs: 1000, submitIntervalMs: 1000 });
      this.application = app;
      this.baseUrl = await app.listen();
    } else {
      this.baseUrl = `http://127.0.0.1:${cfg.port}`;
      let health: any;
      try {
        health = await this.request('/api/health');
      } catch {
        /* Start the configured local service if absent. */
      }
      signal.throwIfAborted();
      if (health) {
        this.verify(health);
        this.markReady();
        return;
      }
      if (!cfg.autoStart) throw Error('Image Console 未运行，自动启动已关闭');
      const entry = path.join(this.directory, 'src/server.js');
      if (!fs.existsSync(entry)) throw Error('Image Console 入口不存在，请检查服务目录');
      const child = spawn(
        process.execPath,
        [entry, '--host', '127.0.0.1', '--port', String(cfg.port), '--data-dir', this.dataDirectory],
        {
          cwd: this.directory,
          windowsHide: true,
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          env: {
            ...process.env,
            LIBLIB_ACCESS_KEY: '',
            LIBLIB_SECRET_KEY: '',
            LIBLIB_CALLBACK_SECRET: '',
            OPENAI_API_KEY: '',
          },
        },
      );
      this.child = child;
      child.stderr?.on('data', () => {
        /* Supplier credentials and request bodies are never forwarded to host logs. */
      });
      const disconnected = (reason: string) => {
        if (this.child !== child) return;
        this.child = undefined;
        this.ready = false;
        this.verified = false;
        this.error = reason;
        this.scheduleRetry();
      };
      child.on('error', () => {
        // A spawn error can arrive without an exit event. Keep ownership after IPC errors.
        if (child.pid === undefined) disconnected('Image Console 进程启动失败');
      });
      child.once('exit', () => disconnected('Image Console 进程已退出'));
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        this.ctx.assertActive();
        signal.throwIfAborted();
        if (this.child !== child) throw Error(this.error);
        try {
          health = await this.request('/api/health');
        } catch {
          /* Readiness is bounded and never submits work. */
        }
        if (this.child !== child) throw Error(this.error);
        if (health) break;
        await delay(150, undefined, { signal });
      }
      try {
        if (!health) throw Error('Image Console 启动超时');
        this.verify(health);
      } catch (error) {
        // Only retire the child launched by this attempt, before it has ever become ready.
        await this.stopChild(child);
        throw error;
      }
    }
    signal.throwIfAborted();
    this.markReady();
  }
  private verify(health: any) {
    if (
      health.app !== 'image-console' ||
      health.apiVersion !== 3 ||
      path.resolve(health.directory) !== path.resolve(this.dataDirectory)
    )
      throw Error('端口上的服务身份、版本或数据目录不匹配');
  }
  async restart() {
    await this.close();
    this.stopped = false;
    this.lifetime = new AbortController();
    this.retryDelayMs = initialRetryDelayMs;
    this.readySince = undefined;
    await this.start();
  }
  async close() {
    this.stopped = true;
    this.lifetime.abort();
    this.clearRetry();
    this.ready = false;
    // A slow startup must settle before disposal, otherwise it can open SQLite
    // after the owner already closed, leaving a process or file handle behind.
    await this.starting?.catch(() => {});
    this.ready = false;
    this.verified = false;
    await this.application?.close();
    this.application = undefined;
    const child = this.child;
    if (child) await this.stopChild(child);
  }
  private async stopChild(child: ChildProcess) {
    if (this.child !== child) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    if (child.connected) child.send('shutdown');
    await Promise.race([exited, delay(10000, undefined, { ref: false })]);
    if (this.child === child && child.kill())
      await Promise.race([exited, delay(2000, undefined, { ref: false })]);
  }
}
