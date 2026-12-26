import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import sharp from 'sharp';
import type { PluginContext, RunContext, RunRecord } from '@qq-harness/plugin-sdk';
import {
  accessService,
  configService,
  mediaService,
  outboundService,
  storageService,
  systemControlService,
  measureSyncOperation,
  findStoredMessage,
  type ToolContext,
} from '@qq-harness/domain';
import type {
  GenerateImageInput,
  ImageGenerationStatus,
  ImageModelInfo,
  ImageReferenceSelector,
} from '@qq-harness/contracts';
import { generateImageInputSchema } from '@qq-harness/contracts';
import { ConsoleConnection } from './console.js';
import { ImageFailureMonitor } from './failure-monitor.js';
import { imageFailureNotice, imageFailureReason } from './failure-notice.js';
import { ScopeRefresh } from './refresh.js';
import { BindingIndex, type ImageBinding, type RemoteTask } from './bindings.js';
export type { ImageBinding } from './bindings.js';

export async function signedConsoleRequest(request: Request, secret: string) {
  const bytes = Buffer.from(await request.arrayBuffer());
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(bytes).digest('hex'));
  const signature = Buffer.from(request.headers.get('X-Liblib-Signature') ?? '');
  return secret && signature.length === expected.length && timingSafeEqual(signature, expected)
    ? bytes
    : null;
}

interface BridgeState {
  instanceId: string;
  bindings: ImageBinding[];
  callbacks: string[];
}
const emptyBudget = {
  configured: false,
  windowMinutes: null,
  maxImages: null,
  used: 0,
  pending: 0,
  remaining: 0,
  retryAt: null,
};
const initial = (): ImageGenerationStatus => ({
  backend: 'liblib',
  enabled: false,
  available: false,
  reason: 'Image Console 正在连接',
  global: emptyBudget,
  queue: { concurrency: 1, active: 0, queued: 0 },
  tasks: [],
});

/** Only conversation bindings and QQ send receipts live in the host. */
export class ImageGenerationBridge {
  private failureMonitor: ImageFailureMonitor;
  private state: BridgeState;
  private bindings = new BindingIndex();
  private refreshes: ScopeRefresh;
  private submissions = new Map<string, Promise<Record<string, unknown>>>();
  private sequence = 0;
  private healthVersion = 0;
  private snapshot = initial();
  private scopes = new Map<string, ImageGenerationStatus>();
  private callbacks = new Set<string>();
  private delivering = new Set<string>();
  private serialized = '';
  models: ImageModelInfo[] = [];
  private constraintSync = Promise.resolve();
  private constraints = new Map<string, string>();
  private initialization?: Promise<void>;
  constructor(
    private ctx: PluginContext,
    readonly connection: ConsoleConnection,
  ) {
    const saved = ctx.use(storageService).state('image-generation', 'bridge') as BridgeState | undefined;
    this.state = saved ?? { instanceId: randomUUID(), bindings: [], callbacks: [] };
    this.refreshes = new ScopeRefresh(ctx.signal, (scope) => this.readStatus(scope));
    this.failureMonitor = new ImageFailureMonitor(ctx);
    this.state.bindings = this.state.bindings.map((b) => ({
      ...b,
      remote: undefined,
      deliveryRunId: undefined,
      ...(b.delivery === 'sending' ? { delivery: 'unknown' as const } : {}),
    }));
    for (const binding of this.state.bindings) this.bindings.track(binding);
    this.persist();
  }
  private persist() {
    this.ctx.assertActive();
    // Generation data belongs to Console. Only routing and send receipts survive a restart.
    const saved = { ...this.state, bindings: this.state.bindings.map(({ remote: _remote, ...b }) => b) };
    const value = JSON.stringify(saved);
    if (value === this.serialized) return;
    this.ctx.use(storageService).setState('image-generation', 'bridge', saved);
    this.serialized = value;
    this.ctx.host.publish('image-generation.changed', {});
  }
  private update(b: ImageBinding, patch: Partial<ImageBinding>) {
    this.ctx.assertActive();
    Object.assign(b, patch);
    this.bindings.track(b);
    this.persist();
    return b;
  }
  private scope(chatKey?: string) {
    return new URLSearchParams({
      clientId: 'qqharness',
      instanceId: this.state.instanceId,
      ...(chatKey ? { scope: chatKey } : {}),
    }).toString();
  }
  private limits(chatKey?: string) {
    const config = this.ctx.use(configService),
      policy = this.globalPolicy(),
      chatQuota = chatKey ? (config.effective(chatKey).imageGeneration.quota ?? policy.chatQuota) : null;
    return [
      ...(policy.quota
        ? [{ key: 'qqharness:' + this.state.instanceId, label: '全局', ...policy.quota }]
        : []),
      ...(chatKey && chatQuota
        ? [
            {
              key: 'qqharness:' + this.state.instanceId + ':' + chatKey,
              label: '会话',
              ...chatQuota,
            },
          ]
        : []),
    ];
  }
  private globalPolicy() {
    const config = this.ctx.use(configService);
    return config.section?.('imageGeneration') ?? config.get().imageGeneration;
  }
  private taskPath(b: ImageBinding, action = '') {
    return '/api/generation/tasks/' + b.taskId + (action ? '/' + action : '') + '?' + this.scope(b.chatKey);
  }
  private async readTask(b: ImageBinding) {
    const version = ++this.sequence;
    const task = await this.connection.request<RemoteTask>(this.taskPath(b));
    this.ctx.assertActive();
    return this.bindings.observe(b, task, version);
  }
  private policyAllowed(chatKey: string) {
    const cfg = this.ctx.use(configService),
      s = cfg.effective(chatKey),
      policy = this.globalPolicy();
    return (
      policy.enabled &&
      Boolean(policy.quota && (s.imageGeneration.quota ?? policy.chatQuota)) &&
      s.imageGeneration.enabled &&
      s.online &&
      (cfg.section?.('plugins') ?? cfg.get().plugins)['image-generation'] !== false &&
      s.plugins['image-generation'] !== false &&
      this.ctx.use(accessService).allowed(chatKey) &&
      this.ctx.use(systemControlService).get().state === 'online'
    );
  }
  allowed(chatKey: string) {
    return this.connection.ready && this.snapshot.available && this.policyAllowed(chatKey);
  }
  private assert(context: ToolContext) {
    context.run.assertActive();
    this.ctx.assertActive();
    this.ctx.use(accessService).assert(context.chatKey);
    this.ctx.use(systemControlService).assertBusiness();
    if (!this.allowed(context.chatKey))
      throw Error(this.status(context.chatKey).reason || '当前会话生图不可用');
  }
  private dto(b: ImageBinding) {
    return {
      taskId: b.taskId,
      requestId: b.requestId,
      state: b.remote?.state ?? 'unknown',
      model: b.remote?.model,
      aspect: b.remote?.aspect,
      aspectSource: b.remote?.aspectSource,
      sent: b.delivery === 'sent' && b.remote?.state === 'succeeded',
      notificationSent: b.delivery === 'sent' && b.remote?.state === 'failed',
      delivery: b.delivery,
      autoSend: b.autoSend,
      deliveryRunId: b.deliveryRunId,
      ...(b.remote?.state === 'failed' || b.remote?.state === 'cancelled'
        ? {
            isError: true,
            error: b.remote.state === 'failed' ? imageFailureReason(b.remote.failure) : '生图任务已取消',
          }
        : {}),
    };
  }
  status(chatKey?: string): ImageGenerationStatus {
    const source = (chatKey && this.scopes.get(chatKey)) || this.snapshot;
    const policy = this.globalPolicy();
    const enabled = !chatKey || this.ctx.use(configService).effective(chatKey).imageGeneration.enabled;
    // Never fall back to global task details before a chat's first refresh.
    const visible = chatKey && !this.scopes.has(chatKey) ? [] : source.tasks;
    const tasks = visible.map((t) => {
      const binding = this.bindings.byTask.get(t.id);
      const b = !chatKey || binding?.chatKey === chatKey ? binding : undefined;
      return {
        ...(b?.remote ?? t),
        delivery: b?.delivery ?? t.delivery,
        autoSend: b?.autoSend ?? false,
        deliveryRunId: b?.deliveryRunId,
      };
    });
    return {
      ...source,
      queue: {
        ...source.queue,
        concurrency: this.snapshot.queue.concurrency,
        active: this.snapshot.queue.active,
        queued: this.snapshot.queue.queued,
      },
      enabled: policy.enabled && enabled,
      available: policy.enabled && this.snapshot.available && enabled && this.connection.ready,
      reason: !this.connection.ready
        ? this.connection.error || 'Image Console 不可用'
        : !policy.enabled
          ? '全局生图已关闭'
          : !enabled
            ? '当前会话生图已关闭'
            : this.snapshot.reason,
      global: this.snapshot.global,
      ...(chatKey ? { chat: source.chat ?? emptyBudget } : {}),
      tasks,
    };
  }
  async refresh(chatKey?: string) {
    await this.initialize();
    await this.refreshes.request(chatKey);
    return this.status(chatKey);
  }
  private async readStatus(chatKey?: string) {
    if (!this.connection.ready) await this.connection.check();
    this.ctx.assertActive();
    const version = ++this.sequence;
    const result = await this.connection.request<{
      backend: 'mock' | 'liblib';
      available: boolean;
      reason: string;
      limits: ({ key: string } & ImageGenerationStatus['global'])[];
      queue: ImageGenerationStatus['queue'] & { scopeActive: number; scopeQueued: number };
      tasks: RemoteTask[];
    }>('/api/generation/status', {
      clientId: 'qqharness',
      instanceId: this.state.instanceId,
      ...(chatKey ? { scope: chatKey } : {}),
      limits: this.limits(chatKey),
    });
    this.ctx.assertActive();
    const previous = JSON.stringify(this.snapshot);
    const global = result.limits.find((q) => q.key === 'qqharness:' + this.state.instanceId) ?? emptyBudget;
    const chat = chatKey
      ? (result.limits.find((q) => q.key === 'qqharness:' + this.state.instanceId + ':' + chatKey) ??
        emptyBudget)
      : undefined;
    const remote: ImageGenerationStatus = {
      ...result,
      enabled: this.globalPolicy().enabled,
      global,
      ...(chat ? { chat } : {}),
      queue: {
        ...result.queue,
        ...(chatKey ? { chatActive: result.queue.scopeActive, chatQueued: result.queue.scopeQueued } : {}),
      },
    };
    if (chatKey) this.scopes.set(chatKey, remote);
    if (version > this.healthVersion) {
      this.healthVersion = version;
      this.connection.ready = true;
      // Never copy chat-specific counters into another scope's fallback.
      const { concurrency, active, queued } = remote.queue;
      this.snapshot = chatKey
        ? {
            ...this.snapshot,
            enabled: remote.enabled,
            available: remote.available,
            reason: remote.reason,
            global: remote.global,
            queue: { ...this.snapshot.queue, concurrency, active, queued },
          }
        : remote;
    } else if (!chatKey) {
      // A later chat response already provided newer shared counters.
      this.snapshot = { ...this.snapshot, tasks: remote.tasks };
    }

    const present = new Set<string>();
    for (const task of result.tasks) {
      present.add(task.id);
      const b = this.bindings.byTask.get(task.id);
      if (b && (!chatKey || b.chatKey === chatKey)) this.bindings.observe(b, task, version);
    }
    for (const b of [...this.bindings.pending]) {
      if (chatKey && b.chatKey !== chatKey) continue;
      if (b.taskId) {
        if (b.autoSend && b.delivery === 'none' && !present.has(b.taskId)) await this.readTask(b);
        continue;
      }
      const lookup = ++this.sequence;
      try {
        const t = await this.connection.request<RemoteTask>(
          '/api/generation/request?' + this.scope(b.chatKey) + '&requestId=' + b.requestId,
        );
        this.ctx.assertActive();
        this.bindings.observe(b, t, lookup);
        if (!b.taskId) this.update(b, { taskId: t.id });
        if (!b.autoSend) this.revoke(b);
      } catch {
        this.ctx.assertActive();
        /* A missing HTTP receipt is reconciled by lookup, never another POST. */
      }
    }
    this.ctx.assertActive();
    if (previous !== JSON.stringify(this.snapshot)) this.ctx.host.publish('image-generation.changed', {});
    if (!chatKey) this.bindings.report(result.tasks, (tasks) => this.failureMonitor.observe(tasks));
    this.policyChanged();
  }
  initialize() {
    return (this.initialization ??= this.connect());
  }
  private async connect() {
    try {
      await this.connection.start();
      this.models = (await this.connection.request<{ models: ImageModelInfo[] }>('/api/models')).models;
      await this.refreshes.request();
    } catch (error) {
      this.connection.error = error instanceof Error ? error.message : 'Image Console 启动失败';
      this.connection.ready = false;
    }
  }
  async configure(body: unknown) {
    this.ctx.use(configService).patch({ imageGeneration: body });
    await this.syncConstraints().catch(() => {});
    await this.refresh().catch(() => {});
    return this.globalPolicy();
  }
  async context(generate: boolean, query: boolean, chatKey?: string) {
    const policy = this.globalPolicy();
    if (!policy.enabled || (!generate && !query)) return '';
    const chat = chatKey ? this.ctx.use(configService).effective(chatKey).imageGeneration : null;
    if (chat && !chat.enabled) return '';
    const prompts = chat?.agentPrompts ?? policy.agentPrompts;
    const persona = generate && chat?.personaImage;
    return [
      generate ? prompts.generate : '',
      query ? prompts.query : '',
      persona && persona.instruction
        ? `${persona.instruction}\n当前会话人设图 assetId: ${persona.assetId}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
  }
  private syncConstraints() {
    this.constraintSync = this.constraintSync
      .catch(() => {})
      .then(async () => {
        if (!this.connection.ready) return;
        const chats = new Set(
          [...this.bindings.pending]
            .filter((b) => b.taskId && b.autoSend && b.delivery === 'none')
            .map((b) => b.chatKey),
        );
        for (const scope of chats) {
          const limits = this.limits(scope),
            fingerprint = JSON.stringify(limits);
          if (this.constraints.get(scope) === fingerprint) continue;
          await this.connection.request(
            '/api/generation/constraints',
            { clientId: 'qqharness', instanceId: this.state.instanceId, scope, limits },
            'PATCH',
          );
          this.constraints.set(scope, fingerprint);
        }
      });
    return this.constraintSync;
  }
  onRun(record: RunRecord) {
    if (record.status !== 'cancelled' || record.error === '运行时关闭' || this.ctx.signal.aborted) return;
    for (const b of this.state.bindings.filter((b) => b.runId === record.id || b.deliveryRunId === record.id))
      this.revoke(b);
  }
  private revoke(b: ImageBinding) {
    if (b.autoSend) this.update(b, { autoSend: false });
    if (b.taskId && b.remote && ['queued', 'preparing', 'reserved', 'submitting'].includes(b.remote.state))
      void this.connection.request(this.taskPath(b, 'cancel'), {}, 'POST').catch(() => {});
    if (b.deliveryRunId) this.ctx.host.cancel(b.deliveryRunId);
  }
  policyChanged() {
    return measureSyncOperation(
      (type, data) => this.ctx.host.publish(type, data),
      this.ctx.id,
      'policyChanged',
      () => {
        this.failureMonitor.policyChanged();
        // Console readiness is transient, including the empty snapshot at startup.
        // Defer delivery during an outage; only a local policy change revokes it.
        const allowed = new Map<string, boolean>();
        for (const b of this.bindings.pending) {
          if (!b.autoSend || b.delivery === 'sent') continue;
          if (!allowed.has(b.chatKey)) allowed.set(b.chatKey, this.policyAllowed(b.chatKey));
          if (!allowed.get(b.chatKey)) this.revoke(b);
        }
        void this.syncConstraints().catch(() => {});
        this.dispatch();
      },
    );
  }
  async generate(context: ToolContext, input: GenerateImageInput): Promise<Record<string, unknown>> {
    this.assert(context);
    input = generateImageInputSchema.parse(input);
    const count = input.count ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 10) throw Error('图片数量须为1–10');
    if (count === 1) return this.generateSingle(context, input);
    const tasks: Record<string, unknown>[] = [];
    for (let slot = 0; slot < count; slot++) {
      try {
        const task = await this.generateSingle(context, input, slot);
        tasks.push(task);
        if (task.isError) break;
      } catch (error) {
        return {
          tasks,
          requested: count,
          accepted: tasks.filter((t) => t.taskId).length,
          isError: true,
          error: error instanceof Error ? error.message : '后续任务未受理',
        };
      }
    }
    return {
      tasks,
      requested: count,
      accepted: tasks.filter((t) => t.taskId).length,
      isError: tasks.length !== count || tasks.some((t) => t.isError),
    };
  }
  private async imageReference(context: ToolContext, selector: ImageReferenceSelector) {
    const media = this.ctx.use(mediaService);
    if ('assetId' in selector) {
      const raw = await media.assetImage(context.chatKey, selector.assetId, context.run.signal);
      if (raw.bytes.length > 10 * 1024 * 1024) throw Error('参考图片超过10MB');
      return Buffer.from(raw.bytes).toString('base64');
    }
    const message = measureSyncOperation(
      (type, data) => this.ctx.host.publish(type, data),
      this.ctx.id,
      'reference.lookup',
      () => findStoredMessage(this.ctx.use(storageService), context.chatKey, selector.messageId),
    );
    if (!message) throw Error('当前会话没有该参考图片消息');
    if (!message.self) this.ctx.use(accessService).assert(context.chatKey, message.senderId);
    let refs = media.references(context.chatKey, message.localId).filter((r) => r.kind === 'image');
    if (!refs.length)
      refs = (await media.refresh(context.chatKey, message.localId, context.run.signal)).filter(
        (r) => r.kind === 'image',
      );
    const ref = refs[selector.imageIndex ?? 0];
    if (!ref) throw Error('参考图片序号不存在');
    const raw = await media.image(context.chatKey, message.localId, ref.index, context.run.signal);
    if (raw.bytes.length > 10 * 1024 * 1024) throw Error('参考图片超过10MB');
    return Buffer.from(raw.bytes).toString('base64');
  }
  private async generateSingle(context: ToolContext, input: GenerateImageInput, slot = 0) {
    this.assert(context);
    const requestId = createHash('sha256')
      .update(JSON.stringify([context.run.id, context.chatKey, input, ...(slot ? [slot] : [])]))
      .digest('hex');
    const pending = this.submissions.get(requestId);
    if (pending) return pending;
    const submission = this.submitImage(context, input, requestId);
    this.submissions.set(requestId, submission);
    try {
      return await submission;
    } finally {
      this.submissions.delete(requestId);
    }
  }
  private async submitImage(context: ToolContext, input: GenerateImageInput, requestId: string) {
    let b = this.bindings.byRequest.get(requestId);
    if (b) {
      await this.refresh(context.chatKey);
      return this.dto(b);
    }
    const status = await this.refresh(context.chatKey);
    for (const [label, budget] of [
      ['全局', status.global],
      ['会话', status.chat],
    ] as const) {
      if (!budget?.configured) throw Error(`${label}生图额度未配置`);
      if (!budget.remaining)
        throw Error(
          `${label}生图额度不足${budget.retryAt ? '，恢复时间：' + new Date(budget.retryAt).toISOString() : '，待预占任务确认'}`,
        );
    }
    let reference: string | undefined;
    if (input.assetId) reference = await this.imageReference(context, { assetId: input.assetId });
    if (input.messageId)
      reference = await this.imageReference(context, {
        messageId: input.messageId,
        imageIndex: input.imageIndex,
      });
    let references = input.references
      ? await Promise.all(input.references.map((r) => this.imageReference(context, r)))
      : undefined;
    if (input.usePersonaImage) {
      const persona = this.ctx.use(configService).effective(context.chatKey).imageGeneration.personaImage;
      if (!persona) throw Error('当前会话尚未配置机器人人设图，请先在会话设置 → AI生图中添加');
      const image = await this.imageReference(context, { assetId: persona.assetId });
      if (!reference && !references) reference = image;
      else if (reference !== image && !references?.includes(image)) {
        references = [...(references ?? [reference!]), image];
        reference = undefined;
        if (references.length > 16) throw Error('包含人设图后最多支持16张参考图');
      }
    }
    const mask = input.mask ? await this.imageReference(context, input.mask) : undefined;
    const markup = input.markup ? await this.imageReference(context, input.markup) : undefined;
    if (
      [reference, ...(references ?? []), mask, markup].reduce((n, b) => n + ((b?.length ?? 0) * 3) / 4, 0) >
      40 * 1024 * 1024
    )
      throw Error('全部输入图片合计最多40MB');
    this.assert(context);
    b = {
      requestId,
      chatKey: context.chatKey,
      runId: context.run.id,
      autoSend: true,
      notifyFailure: true,
      delivery: 'none',
      attempts: 0,
    };
    this.state.bindings.push(b);
    this.bindings.track(b);
    this.persist();
    try {
      const version = ++this.sequence;
      const task = await this.connection.request<RemoteTask>('/api/generation/tasks', {
        clientId: 'qqharness',
        instanceId: this.state.instanceId,
        requestId,
        correlationId: context.run.id,
        scope: context.chatKey,
        tags: ['qqharness', context.chatKey],
        limits: this.limits(context.chatKey),
        prompt: input.prompt,
        aspect: input.aspect,
        quality: input.quality,
        size: input.size,
        background: input.background,
        outputFormat: input.outputFormat,
        outputCompression: input.outputCompression,
        inputFidelity: input.inputFidelity,
        moderation: input.moderation,
        stream: input.stream,
        partialImages: input.partialImages,
        frameCount: input.frameCount,
        frameDurationMs: input.frameDurationMs,
        complexity: input.complexity,
        reference,
        references,
        mask,
        markup,
        ...(this.connection.options.callbackBaseUrl
          ? { callbackUrl: this.connection.options.callbackBaseUrl + '/hooks/image-generation' }
          : {}),
      });
      this.ctx.assertActive();
      this.bindings.observe(b, task, version);
      if (!b.taskId) this.update(b, { taskId: task.id });
      if (context.run.signal.aborted) this.revoke(b);
    } catch (error) {
      await this.refresh(context.chatKey).catch(() => {});
      if (!b.taskId)
        return {
          ...this.dto(b),
          isError: true,
          error: error instanceof Error ? error.message : '任务受理结果待确认，请勿重复生成',
        };
    }
    return this.dto(b);
  }
  async webhook(request: Request) {
    const bytes = await signedConsoleRequest(request, this.connection.secret());
    if (!bytes) return Response.json({ error: '签名无效' }, { status: 401 });
    let payload: { taskId: string; deliveryId: string; event: string };
    try {
      payload = JSON.parse(bytes.toString('utf8'));
    } catch {
      return Response.json({ error: '回调无效' }, { status: 400 });
    }
    if (payload.event !== 'task.completed' || !/^[a-f0-9-]{36}$/.test(payload.deliveryId))
      return Response.json({ error: '回调无效' }, { status: 400 });
    if (this.state.callbacks.includes(payload.deliveryId)) return Response.json({ duplicate: true });
    await this.refresh();
    const b = this.bindings.byTask.get(payload.taskId);
    if (!b) return Response.json({ error: '任务绑定尚未就绪' }, { status: 503 });
    await this.readTask(b);
    if (this.state.callbacks.includes(payload.deliveryId)) return Response.json({ duplicate: true });
    this.state.callbacks.push(payload.deliveryId);
    this.persist();
    this.dispatch();
    return Response.json({ accepted: true });
  }
  dispatch() {
    if (this.ctx.signal.aborted) return;
    for (const b of this.bindings.pending) {
      if (
        !b.autoSend ||
        !(
          (b.remote?.state === 'succeeded' && b.remote.archived) ||
          (b.remote?.state === 'failed' && b.notifyFailure)
        ) ||
        b.delivery !== 'none' ||
        this.callbacks.has(b.requestId) ||
        this.delivering.has(b.requestId) ||
        (b.retryAt ?? 0) > Date.now() ||
        !this.allowed(b.chatKey)
      )
        continue;
      if (this.ctx.use(outboundService).rateLimitStatus?.(b.chatKey).limited) continue;
      try {
        this.callbacks.add(b.requestId);
        const r = this.ctx.host.submit({
          mode: 'image-generation.deliver',
          partitionKey: b.chatKey,
          input: { taskId: b.taskId!, chatKey: b.chatKey },
          timeoutMs: 60000,
        });
        this.update(b, { deliveryRunId: r.id });
        void this.ctx.host
          .wait(r.id)
          .then((record) => {
            this.callbacks.delete(b.requestId);
            if (this.ctx.signal.aborted) return;
            if (record.status === 'cancelled' && record.error !== '运行时关闭')
              this.update(b, { autoSend: false });
            else if (b.delivery === 'none')
              this.update(b, { autoSend: b.autoSend && b.attempts < 3, retryAt: Date.now() + 30000 });
          })
          .catch(() => this.callbacks.delete(b.requestId));
      } catch {
        this.callbacks.delete(b.requestId);
      }
    }
  }
  async callback(run: RunContext, taskId: string, chatKey: string) {
    const b = this.bindings.byTask.get(taskId);
    if (!b || b.chatKey !== chatKey || !b.autoSend || b.deliveryRunId !== run.id) return { ignored: true };
    const context: ToolContext = {
      run,
      chatKey,
      settings: this.ctx.use(configService).effective(chatKey),
      sent: 0,
      trace() {},
    };
    this.assert(context);
    if (this.ctx.use(outboundService).rateLimitStatus?.(chatKey).limited) return { deferred: true };
    this.update(b, { attempts: b.attempts + 1 });
    return this.deliver(context, b);
  }
  async result(context: ToolContext, taskId: string, send: boolean) {
    this.assert(context);
    const b = this.bindings.byTask.get(taskId);
    if (!b || b.chatKey !== context.chatKey) throw Error('当前会话没有该生图任务');
    const task = await this.readTask(b);
    if (task.state === 'succeeded' && !task.archived)
      await this.connection.request(this.taskPath(b, 'archive'), {}, 'POST').catch(() => {});
    if (send && b.delivery === 'none') this.update(b, { autoSend: true, notifyFailure: true });
    return send && (task.archived || task.state === 'failed') ? this.deliver(context, b) : this.dto(b);
  }
  private async deliver(context: ToolContext, b: ImageBinding) {
    if (
      b.delivery !== 'none' ||
      this.delivering.has(b.requestId) ||
      !['succeeded', 'failed'].includes(b.remote?.state ?? '')
    )
      return this.dto(b);
    this.delivering.add(b.requestId);
    let prior = new Set<string>();
    try {
      const remote = await this.readTask(b);
      let text: string, payload: { segments: { type: string; data: Record<string, string> }[] };
      if (remote.state === 'failed') {
        // Failed generations still need a durable outbound receipt. Never echo
        // supplier text here: it may contain prompts, temporary URLs or keys.
        text = imageFailureNotice(remote.failure);
        payload = { segments: [{ type: 'text', data: { text } }] };
      } else {
        const file = remote.files?.[0];
        if (
          !file ||
          !new RegExp(`^/files/picture/${b.taskId}-\\d+\\.(png|jpe?g|webp|gif|avif)$`).test(file.url) ||
          file.size > 20 * 1024 * 1024
        )
          throw Error('图片尚未归档或体积超限');
        const response = await fetch(this.connection.baseUrl + file.url, {
          redirect: 'error',
          signal: AbortSignal.any([context.run.signal, this.ctx.signal, AbortSignal.timeout(30000)]),
        });
        if (!response.ok || Number(response.headers.get('content-length')) > 20 * 1024 * 1024)
          throw Error('图片读取失败');
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256)
          throw Error('图片完整性校验失败');
        await sharp(bytes, { limitInputPixels: 40000000 }).metadata();
        text = this.snapshot.backend === 'mock' ? '[AI生图 · 演示]' : '[AI生图]';
        payload = { segments: [{ type: 'image', data: { file: 'base64://' + bytes.toString('base64') } }] };
      }
      this.assert(context);
      const old = this.ctx.use(storageService).state('outbound-attempts', context.run.id) as
        { id: string }[] | undefined;
      prior = new Set((old ?? []).map((a) => a.id));
      this.update(b, { delivery: 'sending' });
      const r = await this.ctx.use(outboundService).sendPayload(context.run, b.chatKey, text, payload);
      if (!r.duplicate) context.sent++;
      this.update(b, { delivery: 'sent', messageId: r.id });
    } catch {
      if (!this.ctx.signal.aborted && (b as ImageBinding).delivery === 'sending') {
        const attempts = this.ctx.use(storageService).state('outbound-attempts', context.run.id) as
          { id: string; status: string }[] | undefined;
        this.update(b, {
          delivery: attempts?.some((a) => !prior.has(a.id) && a.status !== 'failed') ? 'unknown' : 'none',
        });
      }
      context.run.signal.throwIfAborted();
      this.ctx.signal.throwIfAborted();
      return { ...this.dto(b), isError: true, error: '生图结果尚未确认送达；请查询已有任务，不要重新生成' };
    } finally {
      this.delivering.delete(b.requestId);
    }
    return this.dto(b);
  }
}
