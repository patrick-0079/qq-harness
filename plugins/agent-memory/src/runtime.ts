import { createHash } from 'node:crypto';
import { z } from 'zod';
import { definePlugin } from '@qq-harness/plugin-sdk';
import {
  accessService,
  configService,
  conversationService,
  httpService,
  memoryIndex,
  memoryRepository,
  memoryService,
  memoryAgentService,
  modelService,
  storageService,
  toolService,
  memberMemoryService,
} from '@qq-harness/domain';
import { createMemoryService } from './service.js';
import { createMemoryAgent } from './agent.js';
import { memoryRoutes } from './routes.js';
import { mentionMemory, mentionMemoryHeader } from './mention.js';
import { memoryToolView } from './tool-view.js';

export const agentMemory = definePlugin({
  id: 'agent-memory',
  name: '独立记忆 Agent 与分层记忆',
  client: { entry: 'builtin:agent-memory' },
  requires: [
    accessService.id,
    configService.id,
    conversationService.id,
    httpService.id,
    memoryIndex.id,
    memoryRepository.id,
    modelService.id,
    storageService.id,
    toolService.id,
    'harness.agent',
  ],
  setup(ctx) {
    const access = ctx.use(accessService),
      config = ctx.use(configService),
      repo = ctx.use(memoryRepository),
      index = ctx.use(memoryIndex),
      model = ctx.use(modelService),
      storage = ctx.use(storageService),
      tools = ctx.use(toolService);
    let runner: ReturnType<typeof createMemoryAgent> | undefined;
    let changePending = false;
    let active = true;
    ctx.effect(() => {
      active = false;
    });
    const memory = createMemoryService({
      repo,
      index,
      storage,
      access,
      config,
      onImportant: () => {},
      onChanged: () => {
        if (changePending) return;
        changePending = true;
        // Coalesce transaction writes and notify only after synchronous commit/rollback finishes.
        queueMicrotask(() => {
          changePending = false;
          if (!active) return;
          ctx.host.publish('memory.changed', {});
          void runner?.sync();
        });
      },
      consolidation: (key) => runner!.service.status(key),
      consolidate: (key, tier) => {
        const task = runner!.service.request({
          chatKey: key,
          tier: tier ?? 'short',
          instruction: '立即整理相关记忆，与已有内容语义融合，处理待生效更正。',
          origin: 'schedule',
        });
        return task.id;
      },
    });
    ctx.provide(memoryService, memory);
    runner = createMemoryAgent(ctx, { repo, memory, index, model, storage, config, access });
    const agent = runner.service;
    ctx.provide(memoryAgentService, agent);
    ctx.provide(memberMemoryService, {
      query: (key, userId) =>
        agent
          .list(key)
          .filter((r) => r.personId && (!userId || r.personId === userId))
          .map((r) => ({
            id: r.id,
            userId: r.personId!,
            target: r.personName || r.personId!,
            content: r.text,
            tier: r.tier,
            revision: r.revision,
          })),
      append: (key, input) =>
        agent.request({
          chatKey: key,
          instruction: '记录成员印象：' + JSON.stringify(input),
          tier: 'short',
          origin: 'compatibility',
        }),
      remove: (key, selector) =>
        agent.request({
          chatKey: key,
          instruction: '遗忘成员印象：' + JSON.stringify(selector),
          origin: 'compatibility',
        }),
    });
    ctx.on<{
      chatKey: string;
      persona: string;
      extra: string;
      roleText?: string;
      template?: string;
      rules?: string;
      botName?: string;
      mentionTrigger?: { senderId: string; localId: number; text: string };
    }>('prompt.segments', async (value) => {
      const settings = config.effective(value.chatKey);
      if (settings.plugins[ctx.id] === false) return value;
      const recalled =
        settings.memoryMentionRecall && value.mentionTrigger && !value.extra.includes(mentionMemoryHeader)
          ? await mentionMemory({ memory, storage, access }, value.chatKey, value.mentionTrigger)
          : '';
      return {
        ...value,
        // Configured persona and rules stay authoritative; learned facts are separate, bounded context.
        extra:
          value.extra +
          (recalled ? '\n' + recalled : '') +
          '\n【记忆接口】记忆由独立Agent维护。历史事实、偏好、约定和待办相关回答先调用memory_search；结果truncated时用memory_get按offset读取相关正文及来源，不猜测记忆。值得保留的新事实、信息变化、遗忘或临时事项通过memory_request提交；新增事实必须带真实用户纯文本消息sourceIds（localId），申请指令、图片、OCR、视觉描述和机器人回复都不是事实来源。临时事项指定scratchpad；短期存条目，中长期按主题存文档。queued只表示已受理，不能说已记住或已遗忘；用memory_request_status查询实际结果，有歧义时向用户澄清。',
      };
    });
    const register = <T extends z.ZodType>(
      name: string,
      description: string,
      schema: T,
      execute: (key: string, args: z.output<T>, runId: string) => unknown | Promise<unknown>,
    ) =>
      tools.register(ctx, {
        name,
        displayName: name,
        category: 'memory',
        description,
        parameters: z.toJSONSchema(schema, { io: 'input' }),
        parse: (raw) => schema.parse(raw),
        execute: async (c, a) => execute(c.chatKey, a as z.output<T>, c.run.id),
      });
    register(
      'memory_search',
      '查询当前会话与获准共享的相关有效记忆，返回短摘录；truncated时用memory_get按offset读取相关部分。',
      z
        .object({
          query: z.string().trim().min(1).max(1000),
          personId: z.string().regex(/^\d+$/).optional(),
          limit: z.number().int().min(1).max(20).default(8),
        })
        .strict(),
      async (key, a) => ({
        records: (await memory.search(key, a.query, a.personId, a.limit)).map(({ record, score }) => ({
          ...memoryToolView(record),
          score,
        })),
        notes: repo
          .notes(key)
          .filter((n) => n.text.includes(a.query))
          .slice(0, 5)
          .map((note) => memoryToolView(note)),
      }),
    );
    register(
      'memory_get',
      '分页读取当前范围的记忆正文（最多4000字符）与来源（最多10条）；用nextOffset/sourceOffset继续读取。',
      z
        .object({
          id: z.string().uuid(),
          offset: z.number().int().min(0).max(100000).default(0),
          limit: z.number().int().min(1).max(4000).default(4000),
          sourceOffset: z.number().int().min(0).max(500).default(0),
        })
        .strict(),
      (key, a) => {
        const item = agent.read(key, a.id);
        if (!item) throw Error('当前会话没有这条有效记忆');
        return memoryToolView(item, a.offset, a.limit, a.sourceOffset);
      },
    );
    register(
      'memory_request',
      '向独立记忆Agent提交维护申请。新增事实必须带真实用户纯文本消息sourceIds，申请指令不能充当证据。异步queued不代表修改完成。',
      z
        .object({
          instruction: z.string().trim().min(1).max(20000),
          tier: z.enum(['short', 'medium', 'long', 'scratchpad']).optional(),
          sourceIds: z.array(z.number().int().positive()).max(100).optional(),
          targetIds: z.array(z.string().uuid()).max(50).optional(),
        })
        .strict(),
      (key, a, runId) =>
        agent.request({
          ...a,
          chatKey: key,
          origin: 'conversation',
          idempotencyKey: `${runId}:${createHash('sha256').update(JSON.stringify(a)).digest('hex')}`,
        }),
    );
    register(
      'memory_request_status',
      '查询记忆申请的实际处理状态、修改摘要及待澄清问题。',
      z.object({ id: z.string().uuid() }).strict(),
      (key, a) => {
        const task = agent.requests(key).find((t) => t.id === a.id);
        if (!task) throw Error('当前会话没有该申请');
        return task;
      },
    );
    for (const name of ['memory_append', 'memory_query', 'memory_remove'] as const)
      tools.register(ctx, {
        name,
        category: 'memory',
        hiddenFromModel: true,
        description: '兼容旧成员记忆接口；修改以异步申请交给独立记忆Agent。',
        parameters: { type: 'object', properties: {}, additionalProperties: true },
        parse: (a) => z.record(z.string(), z.unknown()).parse(a),
        execute: async (c, args) =>
          name === 'memory_query'
            ? {
                records: agent
                  .list(c.chatKey)
                  .filter((r) => !(args as any).userId || r.personId === String((args as any).userId)),
              }
            : agent.request({
                chatKey: c.chatKey,
                instruction:
                  (name === 'memory_remove' ? '遗忘成员印象：' : '记录成员印象：') + JSON.stringify(args),
                tier: 'short',
                // A compatibility model instruction must not borrow unrelated recent messages as evidence.
                sourceIds: z
                  .array(z.number().int().positive())
                  .max(100)
                  .catch([])
                  .parse((args as Record<string, unknown>).sourceIds),
                origin: 'compatibility',
              }),
      });
    const api = memoryRoutes(memory, config, agent, repo);
    ctx.effect(ctx.use(httpService).register('/api/memory', (request) => api.fetch(request)));
  },
});
