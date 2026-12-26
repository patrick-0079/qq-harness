import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import {
  memoryRequestInputSchema,
  textContent,
  type MemoryAgentService,
  type MemoryRequest,
  type MemoryRecord,
  type MemoryTier,
  type ScratchpadNote,
  type Archive,
  type MemoryConsolidationStatus,
} from '@qq-harness/contracts';
import {
  traceService,
  memoryEvidenceText,
  ModelBudgetError,
  measureSyncOperation,
  type AccessService,
  type ConfigService,
  type MemoryRepository,
  type MemoryService,
  type MemoryIndex,
  type ModelService,
  type ModelMessage,
  type ModelUsageReport,
  type StorageService,
} from '@qq-harness/domain';
import type { PluginContext } from '@qq-harness/plugin-sdk';
import { indexable, retained } from './service.js';
import { legacyMemoryEnvelope, memoryResponseIssue } from './protocol.js';
import {
  assessEvidence,
  candidateDue,
  compactTaskHistory,
  factFingerprint,
  maintenanceLimits,
  MemorySourceError,
  memoryPreview,
  normalizedFact,
  isMemoryNoise,
  reviewKey,
  sameSubject,
  type CandidateReview,
} from './maintenance-policy.js';

interface Control {
  version: 2;
  tasks: MemoryRequest[];
  personas: Record<string, { selection: string; epoch: string; id: string }>;
  schedules: Record<string, MemoryConsolidationStatus>;
  forgotten: {
    chatKey: string;
    tier: string;
    text: string;
    at: number;
    scope?: MemoryRecord['scope'];
    personId?: string | null;
  }[];
  reviews?: Record<string, CandidateReview>;
  failures?: Record<string, number>;
}
const day = 86400000;
const documentFactId = (r: Pick<MemoryRecord, 'scope' | 'chatKey' | 'personId' | 'tier' | 'key'>) =>
  createHash('sha256')
    .update(JSON.stringify(['document', r.scope, r.chatKey, r.personId, r.tier, r.key]))
    .digest('hex');
const tiers: MemoryTier[] = ['short', 'medium', 'long'];
const empty = (): Control => ({ version: 2, tasks: [], personas: {}, schedules: {}, forgotten: [] });
export function memoryError(error: unknown): string {
  if (error instanceof z.ZodError)
    return (
      '记忆参数格式错误：' + error.issues.map((i) => `${i.path.join('.') || '参数'}：${i.message}`).join('；')
    );
  if (error instanceof SyntaxError) return '模型返回的 JSON 格式无效，请查看任务详情后重试';
  return error instanceof Error ? error.message : String(error);
}

/** Only this runner receives maintenance tools. Conversation tools submit durable requests. */
export function createMemoryAgent(
  ctx: PluginContext,
  deps: {
    repo: MemoryRepository;
    memory: MemoryService;
    index: MemoryIndex;
    model: ModelService;
    config: ConfigService;
    storage: StorageService;
    access: AccessService;
  },
) {
  const { repo, memory, index, model, config, storage, access } = deps;
  // Chat discovery is event-driven; storage.chats may aggregate the entire message archive.
  const observedChats = new Set(storage.chats().map((c) => c.chatKey));
  const load = (): Control => structuredClone((repo.control() as Control | undefined) ?? empty());
  const change = <T>(edit: (state: Control) => T): T =>
    repo.transaction(() => {
      const state = load();
      const before = JSON.stringify(state);
      const result = edit(state);
      state.tasks = compactTaskHistory(state.tasks);
      // The complete run is archived separately; the scheduler only needs bounded summaries.
      if (JSON.stringify(state) !== before) repo.saveControl(state);
      return result;
    });
  const sourceMessage = (chatKey: string, id: number) =>
    storage.messageText
      ? storage.messageText(chatKey, id)
      : storage.messages(chatKey).find((m) => m.localId === id);
  const scanMessages = (chatKey: string, after: number, limit: number) =>
    storage.textMessagesAfter
      ? storage.textMessagesAfter(chatKey, after, limit)
      : storage.messagesAfter(chatKey, after, limit);
  const canMaintainPerson = (chatKey: string, record: MemoryRecord) =>
    record.scope !== 'person' ||
    (!chatKey.startsWith('private:') &&
      record.sources.length > 0 &&
      record.sources.every((s) => s.chatKey === chatKey && s.senderId === record.personId));
  const enabled = (key: string) => access.allowed(key) && config.effective(key).plugins[ctx.id] !== false;
  const check = (key: string) => {
    ctx.assertActive();
    if (!enabled(key)) throw Error('当前会话记忆未启用或已撤销准入');
  };
  let activeRun: string | undefined,
    syncing = false,
    stopping = false;
  const sync = async () => {
    if (syncing || ctx.signal.aborted) return;
    syncing = true;
    try {
      for (;;) {
        const events = repo.indexEvents(repo.indexCheckpoint(index.id), 100);
        if (!events.length) break;
        for (const event of events) {
          ctx.assertActive();
          const record = repo.record(event.recordId);
          if (record && retained(record)) await index.upsert(indexable(record));
          else await index.remove(event.recordId, event.revision);
          repo.setIndexCheckpoint(index.id, event.sequence);
        }
      }
    } catch (error) {
      if (!ctx.signal.aborted) ctx.log('记忆索引等待重试：' + memoryError(error));
    } finally {
      syncing = false;
    }
  };
  const importLegacy = (chatKey: string) => {
    const text = storage.memory(chatKey);
    if (!text || repo.records().some((r) => r.chatKey === chatKey && r.key.startsWith('legacy-text'))) return;
    repo.transaction(() => {
      for (let offset = 0; offset < text.length; offset += 4000)
        memory.remember({
          scope: 'chat',
          tier: 'short',
          chatKey,
          personId: null,
          key:
            text.length <= 4000 ? 'legacy-text' : `legacy-text:${String(offset / 4000 + 1).padStart(4, '0')}`,
          text: text.slice(offset, offset + 4000),
          visibility: 'chat_only',
          sensitive: false,
          confidence: 0.7,
          importance: 0.5,
          pinned: false,
          sources: [],
          origin: 'migration',
          expiresAt: Date.now() + config.effective(chatKey).memory.shortRetentionMs,
        });
    });
  };
  for (const key of new Set([
    ...config.get().admissions,
    ...Object.keys(config.get().profiles),
    ...observedChats,
  ]))
    if (enabled(key)) importLegacy(key);
  // Additive migration: existing bodies remain intact, including old revisions and pending drafts.
  repo.transaction(() => {
    if (!repo.control()) {
      for (const record of repo.records())
        if (record.status === 'active' && record.tier !== 'short' && !record.document)
          repo.saveRecord(
            {
              ...record,
              factId: documentFactId(record),
              document: { title: record.key, topic: record.key, role: 'knowledge' },
              revision: record.revision + 1,
            },
            record.revision,
          );
      repo.saveControl(empty());
    }
    const state = load();
    const before = JSON.stringify(state);
    for (const task of state.tasks)
      if (task.status === 'running') {
        task.status = 'queued';
        task.updatedAt = Date.now();
      }
    state.tasks = compactTaskHistory(state.tasks);
    if (JSON.stringify(state) !== before) repo.saveControl(state);
  });

  const list = (chatKey: string, tier?: MemoryTier) => {
    check(chatKey);
    return memory.list(chatKey).filter((r) => !tier || r.tier === tier);
  };
  const persona = (chatKey: string, seed?: string) => {
    check(chatKey);
    const settings = config.effective(chatKey),
      cfg = config.get();
    const selection = settings.personaSelection.personaId || '__default__';
    const saved = load().personas[chatKey];
    const existing = saved && repo.record(saved.id);
    if (saved?.selection === selection && existing?.status === 'active') return existing.text;
    return repo.transaction(() => {
      const epoch = randomUUID();
      const text =
        seed ??
        cfg.personas.find((p) => p.id === settings.personaSelection.personaId)?.text ??
        settings.persona;
      const record = memory.remember({
        scope: 'chat',
        tier: 'long',
        chatKey,
        personId: null,
        key: '__persona__',
        text: text || '你是群聊中的助手。',
        document: { title: '人设与自我认知', topic: '自我认知', role: 'persona', personaEpoch: epoch },
        visibility: 'chat_only',
        sensitive: false,
        confidence: 1,
        importance: 1,
        pinned: true,
        sources: [],
        origin: 'admin',
        expiresAt: null,
      });
      change((state) => {
        state.personas[chatKey] = { selection, epoch, id: record.id };
      });
      return record.text;
    });
  };
  const statusFrom = (
    chatKey: string,
    state: Control,
    settings = config.effective(chatKey).memory,
  ): MemoryConsolidationStatus => {
    const saved = state.schedules[chatKey];
    const stages = Object.fromEntries(
      tiers.map((tier) => [
        tier,
        saved?.stages[tier] ?? { nextAt: Date.now() + settings[`${tier}IntervalMs`] },
      ]),
    ) as MemoryConsolidationStatus['stages'];
    if (saved)
      for (const tier of tiers)
        if (saved.settings[`${tier}IntervalMs`] !== settings[`${tier}IntervalMs`])
          stages[tier].nextAt =
            (stages[tier].lastSuccessAt ?? stages[tier].nextAt - saved.settings[`${tier}IntervalMs`]) +
            settings[`${tier}IntervalMs`];
    const task = state.tasks.find((t) => t.chatKey === chatKey && t.status === 'running');
    return { settings, stages, activeRunId: task?.runId };
  };
  const status = (chatKey: string): MemoryConsolidationStatus => {
    check(chatKey);
    return statusFrom(chatKey, load());
  };
  const request: MemoryAgentService['request'] = (raw) => {
    const input = memoryRequestInputSchema.parse(raw);
    check(input.chatKey);
    observedChats.add(input.chatKey);
    const prior =
      input.idempotencyKey &&
      load().tasks.find((t) => t.chatKey === input.chatKey && t.idempotencyKey === input.idempotencyKey);
    if (prior) return structuredClone(prior);
    importLegacy(input.chatKey);
    for (const id of input.sourceIds)
      if (
        !((m) => m && !m.self && access.allowed(input.chatKey, m.senderId) && memoryEvidenceText(m))(
          sourceMessage(input.chatKey, id),
        )
      )
        throw Error('记忆依据必须是当前会话获准读取的来源消息');
    for (const id of input.targetIds)
      if (
        !list(input.chatKey).some((r) => r.id === id) &&
        !repo.notes(input.chatKey).some((n) => n.id === id)
      )
        throw Error('申请目标不属于当前会话');
    const result = change((state) => {
      if (state.tasks.filter((t) => t.status === 'queued' || t.status === 'running').length >= 100)
        throw Error('记忆维护队列已满，请稍后重试');
      const prior =
        input.idempotencyKey &&
        state.tasks.find((t) => t.chatKey === input.chatKey && t.idempotencyKey === input.idempotencyKey);
      if (prior) return prior;
      const task: MemoryRequest = {
        ...input,
        id: randomUUID(),
        status: 'queued',
        changes: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      state.tasks.push(task);
      return task;
    });
    ctx.host.publish('memory.request.changed', { chatKey: input.chatKey, requestId: result.id });
    pump();
    return structuredClone(result);
  };

  const writeSchema = z
    .object({
      id: z.string().uuid().optional(),
      expectedRevision: z.number().int().positive().optional(),
      tier: z.enum(['short', 'medium', 'long']),
      scope: z.enum(['chat', 'chat_person', 'person']).default('chat'),
      personId: z
        .union([z.string().regex(/^\d+$/), z.number().int().safe().positive().transform(String)])
        .optional(),
      key: z.string().min(1).max(160),
      title: z.string().min(1).max(160).optional(),
      content: z.string().trim().min(1).max(8000),
      sourceIds: z.array(z.number().int().positive()).max(100).default([]),
      sourceRecordIds: z.array(z.string().uuid()).max(50).default([]),
      noteIds: z.array(z.string().uuid()).max(30).default([]),
      supersedes: z.array(z.string().uuid()).max(50).default([]),
      forgottenText: z.string().max(4000).optional(),
      importance: z.number().min(0).max(1).default(0.5),
      sensitive: z.boolean().default(false),
    })
    .strict();
  const forgetSchema = z
    .object({
      id: z.string().uuid(),
      expectedRevision: z.number().int().positive(),
      reason: z.string().trim().min(1).max(4000),
    })
    .strict();
  const noteSchema = z
    .object({
      id: z.string().uuid().optional(),
      expectedRevision: z.number().int().positive().optional(),
      text: z.string().trim().min(1).max(10000),
      sourceIds: z.array(z.number().int().positive()).max(30).default([]),
      important: z.boolean().default(false),
    })
    .strict();
  const finishSchema = z
    .object({
      summary: z.string().trim().min(1).max(maintenanceLimits.finishSummary),
      clarification: z.string().max(maintenanceLimits.finishClarification).optional(),
      outcome: z.enum(['complete', 'no_change']).default('complete'),
    })
    .strict();
  const inspectSchema = z
    .object({
      query: z.string().max(1000).optional(),
      id: z.string().uuid().optional(),
      tier: z.enum(['short', 'medium', 'long']).optional(),
      offset: z.number().int().min(0).default(0),
    })
    .strict();
  const disposeSchema = z
    .object({
      id: z.string().uuid(),
      expectedRevision: z.number().int().positive(),
      action: z.enum(['keep', 'discard', 'defer', 'conflict']),
      reason: z.string().trim().min(1).max(300),
      retryAfterMs: z.number().int().min(3600000).max(604800000).optional(),
    })
    .strict();
  const definitions = [
    [
      'memory_inspect',
      '读取相关记忆正文、来源与版本。仅接受 query、id、tier、offset，offset 可翻页。',
      inspectSchema,
    ],
    [
      'memory_write',
      '根据旧文档和新证据融合后保存完整内容；指定id时必须提供expectedRevision。短期为条目，中长期为Markdown主题文档。supersedes用于替换其他旧条目；遗忘文档部分内容时填写forgottenText。',
      writeSchema,
    ],
    [
      'memory_forget',
      '遗忘整条短期条目、整份文档或草稿；局部遗忘文档应调用memory_write保留其他内容。',
      forgetSchema,
    ],
    ['scratchpad_write', '新增或更新草稿本条目，保留版本。', noteSchema],
    [
      'memory_dispose',
      '逐项处置本批候选：keep保留当前层且结束本次晋升，discard删除垃圾，defer等待新证据，conflict标记冲突不晋升。合并请memory_write引用sourceRecordIds。',
      disposeSchema,
    ],
    [
      'memory_finish',
      '提交本次维护。无需保存时明确outcome=no_change并说明原因；不得同时提交写入或删除。所有候选仍须逐项处置。有歧义时使用clarification，暂不提交修改。',
      finishSchema,
    ],
  ] as const;

  ctx.mode({
    id: 'memory.agent',
    lane: 'background',
    partitionKey: () => 'memory-maintenance',
    input: z.object({ id: z.string().uuid() }),
    execute: async (run, input) => {
      const task = load().tasks.find((t) => t.id === input.id);
      if (!task || task.status !== 'queued') return;
      check(task.chatKey);
      persona(task.chatKey);
      const epoch = load().personas[task.chatKey]!.epoch;
      change((state) => {
        const t = state.tasks.find((t) => t.id === task.id)!;
        t.status = 'running';
        t.updatedAt = Date.now();
      });
      ctx.host.publish('memory.request.changed', { chatKey: task.chatKey, requestId: task.id });
      const archive: Archive = {
        id: run.id,
        chatKey: task.chatKey,
        startedAt: Date.now(),
        endedAt: 0,
        status: 'running',
        sent: 0,
        trace: [],
        usage: { input: 0, output: 0 },
        mode: 'memory.agent',
      };
      let trace: import('@qq-harness/domain').TraceService | undefined;
      try {
        trace = ctx.use(traceService);
      } catch {
        /* Optional diagnostics. */
      }
      trace?.start(run.id, task.chatKey);
      trace?.record(run.id, 'trigger', '记忆申请', task);
      const staged = new Map<string, z.infer<typeof writeSchema>>(),
        deleted = new Map<string, z.infer<typeof forgetSchema>>(),
        notes = new Map<string, z.infer<typeof noteSchema>>();
      const dispositions = new Map<string, z.infer<typeof disposeSchema>>();
      const confidences = new Map<string, number>();
      const control = load();
      const all = list(task.chatKey);
      const precedingTier = task.tier === 'long' ? 'medium' : 'short';
      const pendingCandidates =
        task.origin === 'schedule' && task.tier !== 'short'
          ? all.filter(
              (r) =>
                r.tier === precedingTier &&
                r.document?.role !== 'persona' &&
                canMaintainPerson(task.chatKey, r) &&
                (r.consolidatedAt === undefined ||
                  control.reviews?.[reviewKey(task.chatKey, task.tier!, r)]?.action === 'defer') &&
                candidateDue(control.reviews?.[reviewKey(task.chatKey, task.tier!, r)]),
            )
          : [];
      // One subject/topic at a time prevents unrelated people and groups sharing a synthesis.
      const first = pendingCandidates[0];
      const candidates = pendingCandidates
        .filter((r) => !first || (sameSubject(first, r) && r.key === first.key))
        .slice(0, maintenanceLimits.candidates);
      const targets = all.filter((r) => task.targetIds.includes(r.id));
      const related = all.filter(
        (r) => r.document?.role !== 'persona' && (!first || (sameSubject(first, r) && r.key === first.key)),
      );
      const selected = [
        ...new Map([...targets, ...candidates, ...related].map((r) => [r.id, r])).values(),
      ].slice(
        0,
        task.origin === 'schedule' && task.tier === 'short'
          ? Math.min(maintenanceLimits.context, Math.max(targets.length, maintenanceLimits.shortContext))
          : maintenanceLimits.context,
      );
      const known = new Map(selected.map((r) => [r.id, r]));
      const fullyRead = new Set(selected.filter((r) => r.text.length <= 900).map((r) => r.id));
      const knownNotes = new Map(
        repo
          .notes(task.chatKey)
          .filter(
            (n) =>
              (!n.status || n.status === 'active') &&
              n.expiresAt > Date.now() &&
              (n.promotion !== 'done' || task.targetIds.includes(n.id)),
          )
          .slice(0, 12)
          .map((n) => [n.id, n]),
      );
      const noteRevisions = new Map<string, ScratchpadNote | undefined>();
      const inheritedNote = (source: MemoryRecord['sources'][number]) => {
        if (!source.noteId || !source.noteRevision || source.chatKey !== task.chatKey) return undefined;
        const key = `${source.noteId}:${source.noteRevision}`;
        if (!noteRevisions.has(key))
          noteRevisions.set(
            key,
            repo
              .noteHistory(source.noteId)
              .find((note) => note.revision === source.noteRevision && note.chatKey === task.chatKey),
          );
        return noteRevisions.get(key);
      };
      const scanned = task.sourceIds.length
        ? task.sourceIds.slice(0, maintenanceLimits.evidence).flatMap((id) => {
            const m = sourceMessage(task.chatKey, id);
            return m ? [m] : [];
          })
        : task.origin === 'schedule' && task.tier === 'short'
          ? scanMessages(task.chatKey, repo.cursor(task.chatKey), maintenanceLimits.evidence)
          : [];
      const evidence = scanned
        .filter((m) => !m.self && access.allowed(task.chatKey, m.senderId))
        .map((m) => ({ ...m, text: memoryEvidenceText(m) }))
        .filter(
          (m) =>
            m.text.length > 0 &&
            !(task.origin === 'schedule' && task.tier === 'short' && isMemoryNoise(m.text)),
        );
      const permittedSources = new Set(evidence.map((m) => m.localId));
      const evidenceCache = new Map(evidence.map((m) => [m.localId, m]));
      const directEvidence = (ids: number[]) =>
        ids.flatMap((id) => {
          let m = evidenceCache.get(id);
          if (!m) {
            const original = sourceMessage(task.chatKey, id);
            if (original && !original.self && access.allowed(task.chatKey, original.senderId)) {
              const text = memoryEvidenceText(original);
              if (text) {
                m = { ...original, text };
                evidenceCache.set(id, m);
              }
            }
          }
          return m ? [m] : [];
        });
      const system = `【记忆Agent】只从原始用户纯文本提炼可复用的明确事实；图片、表情、语音、OCR、寒暄、调侃、复读、机器人回复和猜测不进入记忆。当前人设不能改变事实判断，也不作为人物证据。分别维护群chat、群中人物chat_person、人物person；不得跨主体融合或把群内信息扩散成个人全局事实。person仅记录本人在群聊直接表达的非敏感事实。短期保存有价值的新事实，中期需要多条独立证据，长期需要跨日重复支持和持久价值；不能机械逐级升级。逐项处理candidates：memory_write引用sourceRecordIds代表merge，否则memory_dispose选择keep/discard/defer/conflict。没有新证据不得提高置信度，冲突先保留并标记，垃圾discard。按主题更新现有文档，避免同义重复。工具返回正文可能截断，更新前用memory_inspect读取；若仍截断则不要覆盖，应defer。来源链和模型总结不能算新增证据。严格遵循申请层级与遗忘账本，用户指定人设文档时才可修改。使用memory_finish原子提交本批事实、处置和进度；没有值得记忆的内容可以零写入完成。`;
      const messages: ModelMessage[] = [
        {
          role: 'system',
          content:
            system +
            '\n人物personId必须逐字使用原始evidence.senderId，不得把localId、messageId、昵称或机器人ID当作人物ID。sourceIds只能使用本批evidence.localId；这些标识相互不可替代。' +
            `\n工具预算：每轮最多${maintenanceLimits.callsPerRound}个调用；每任务最多${maintenanceLimits.callsPerTask}个业务调用、${maintenanceLimits.inspections}次不同检索及2次finish。复用已读正文，提前处置候选并提交。finish.summary仅写简短结果，最多${maintenanceLimits.finishSummary}字符；clarification最多${maintenanceLimits.finishClarification}字符，不得复制证据或长篇推理。工具arguments必须是完整JSON，outcome等枚举也必须使用双引号字符串。来源或格式错误无法修复时clarification，不得反复试错。`,
        },
        {
          role: 'user',
          content: JSON.stringify({
            request: {
              id: task.id,
              origin: task.origin,
              tier: task.tier,
              instruction: task.instruction,
              targetIds: task.targetIds.slice(0, 20),
            },
            candidates: candidates.map((r) => ({ id: r.id, revision: r.revision })),
            memories: [...known.values()].map((r) => memoryPreview(r, 900)),
            notes: [...knownNotes.values()].map((n) => ({
              id: n.id,
              revision: n.revision,
              text: n.text.slice(0, 800),
              sourceIds: n.sourceIds.slice(0, 10),
            })),
            drafts: memory
              .drafts(task.chatKey)
              .filter((d) => d.status === 'pending')
              .slice(0, 8)
              .map((d) => ({ id: d.id, recordId: d.recordId })),
            evidence: evidence.map((m) => ({
              localId: m.localId,
              messageId: m.id,
              senderId: m.senderId,
              text: m.text.slice(0, 400),
              truncated: m.text.length > 400,
            })),
            forgotten: load()
              .forgotten.filter((f) => f.chatKey === task.chatKey)
              .slice(-12)
              .map((f) => ({ tier: f.tier, text: f.text.slice(0, 300) })),
          }),
        },
      ];
      const verifyTarget = (id: string, expected?: number, derived = false) => {
        const prior = known.get(id);
        if (!prior || prior.revision !== expected) throw Error('目标版本无效，请先读取当前记忆与revision');
        if (task.tier && task.tier !== prior.tier && !(derived && task.origin === 'schedule'))
          throw Error('修改超出了申请指定的记忆层级');
        if (!canMaintainPerson(task.chatKey, prior))
          throw new MemorySourceError(
            'scope_mismatch',
            '通用个人记忆只允许在其全部原始来源所属群内维护，不能借当前群修改其他群的依据',
          );
        return prior;
      };
      let lastToolError = '';
      let blockingToolError = false;
      const rejectedCalls = new Map<string, string>();
      const inspections = new Set<string>();
      const readResponses = new Map<string, { id: string; revision: number }[]>();
      let toolCalls = 0,
        finishCalls = 0,
        inspectionCalls = 0,
        inspectionCharacters = 0,
        errorRounds = 0;
      let stalledRounds = 0,
        conclude = false;
      const maxRounds = Math.min(6, config.effective(task.chatKey).maxRounds);
      const modelBudget = {
        remainingAttempts: maintenanceLimits.modelAttempts,
        remainingOutputTokens: maintenanceLimits.outputTokens,
      };
      const truncationRetry = { maxTokens: maintenanceLimits.shortTruncationRetryTokens, available: true };
      const recovery = { rejectedCandidates: new Set<string>() };
      const account = (report: ModelUsageReport) => {
        archive.usage.input += report.usage.input;
        archive.usage.output += report.usage.output;
        if (report.billing) (archive.usage.models ??= []).push({ ...report.billing, ...report.usage });
        for (const [key, value] of Object.entries(report.extraUsage ?? {}))
          (archive.usage.extra ??= {})[key] = (archive.usage.extra?.[key] ?? 0) + value;
      };
      let actualChanges = false;
      try {
        let finished: z.infer<typeof finishSchema> | undefined =
          task.origin === 'schedule' &&
          task.tier === 'short' &&
          scanned.length > 0 &&
          !evidence.length &&
          !knownNotes.size &&
          !memory.drafts(task.chatKey).some((d) => d.status === 'pending')
            ? { summary: '本批没有可记忆的原始用户文本，已推进扫描进度', outcome: 'no_change' }
            : undefined;
        if (
          !finished &&
          task.origin === 'schedule' &&
          (task.tier === 'medium' || task.tier === 'long') &&
          candidates.length > 0 &&
          !task.targetIds.length &&
          !knownNotes.size &&
          candidates.every((r) => r.origin === 'automatic' && r.sources.length > 0) &&
          related.every(
            (r) => r.origin !== 'admin' && r.sources.every((s) => s.chatKey === task.chatKey && !!s.localId),
          ) &&
          !memory.drafts(task.chatKey).some((d) => d.status === 'pending')
        ) {
          // Over-approximate all related support, not just the first candidate. With maximum
          // importance and neutral text, only necessary evidence/date conditions can reject.
          const ids = new Set<number>();
          outer: for (const record of related)
            for (const source of record.sources) {
              ids.add(source.localId!);
              if (ids.size > maintenanceLimits.evidence) break outer;
            }
          // A partial evidence set can never prove ineligibility. Large topics use the
          // normal bounded agent instead of introducing another unbounded scan.
          const direct = ids.size <= maintenanceLimits.evidence ? directEvidence([...ids]) : [];
          const eligibility = direct.length
            ? assessEvidence({
                text: '候选事实的晋升证据',
                tier: task.tier,
                importance: 1,
                direct,
                inherited: related,
                explicit: false,
                manualNote: false,
              })
            : undefined;
          if (eligibility?.error) {
            for (const r of candidates)
              dispositions.set(r.id, {
                id: r.id,
                expectedRevision: r.revision,
                action: 'defer',
                reason: eligibility.error,
                retryAfterMs: 21600000,
              });
            finished = {
              outcome: 'no_change',
              summary: `本批${candidates.length}个候选晋升证据尚不足，已延后；未改写事实`,
            };
            trace?.record(run.id, 'context', '候选晋升证据不足，免模型延后', {
              count: candidates.length,
              tier: task.tier,
              sourceMessages: direct.length,
              reason: eligibility.error,
            });
          }
        }
        for (let round = 0; round < maxRounds && !finished; round++) {
          run.assertActive();
          check(task.chatKey);
          if (JSON.stringify(messages).length > maintenanceLimits.prompt * 2)
            throw Error('记忆维护上下文达到预算，本批未提交');
          const terminal =
            round > 0 &&
            (conclude ||
              round >= Math.max(1, maxRounds - 2) ||
              toolCalls >= maintenanceLimits.callsPerTask - 2 ||
              inspectionCalls >= maintenanceLimits.inspections);
          let progress = 0;
          let repeatedRejection = false;
          if (terminal || round === maxRounds - 2)
            messages.push({
              role: 'user',
              content: JSON.stringify({
                instruction: terminal
                  ? '检索阶段已结束。完成已有充分证据的修改或memory_dispose逐项处置候选，然后memory_finish提交，不得继续检索。无需保存时outcome=no_change并准确说明原因；证据不足则defer，不可伪造修改。'
                  : '即将达到维护预算，请停止重复检索，完成候选处置和memory_finish；低价值拒绝后不要重复写入同一事实。',
                remainingCandidates: candidates
                  .filter(
                    (r) =>
                      !dispositions.has(r.id) &&
                      ![...staged.values()].some((v) => v.sourceRecordIds.includes(r.id)),
                  )
                  .map((r) => ({ id: r.id, expectedRevision: r.revision })),
              }),
            });
          const finishOnly =
            terminal &&
            !candidates.some(
              (r) =>
                !dispositions.has(r.id) &&
                ![...staged.values()].some((v) => v.sourceRecordIds.includes(r.id)),
            );
          const available = definitions.filter(([name]) => {
            if (finishOnly) return name === 'memory_finish';
            if (terminal && name === 'memory_inspect') return false;
            return !(task.tier && task.tier !== 'scratchpad' && name === 'scratchpad_write');
          });
          const schemas = new Map<string, z.ZodType>(available.map(([name, , schema]) => [name, schema]));
          const validateResponse = (response: import('@qq-harness/domain').ModelResponse) =>
            memoryResponseIssue(response, schemas, maintenanceLimits.callsPerRound, (details) => {
              trace?.record(run.id, 'model.retry', '记忆工具参数未通过校验', {
                category: 'tool_arguments_schema',
                ...details,
              });
            });
          if (modelBudget.remainingAttempts <= 0 || modelBudget.remainingOutputTokens < 128)
            throw new ModelBudgetError();
          let reportedUsage = false;
          const result = await model.complete(
            messages,
            available.map(([name, description, schema]) => ({
              type: 'function' as const,
              function: { name, description, parameters: z.toJSONSchema(schema, { io: 'input' }) },
            })),
            run.signal,
            {
              chatKey: task.chatKey,
              runId: run.id,
              purpose: 'memory',
              round: round + 1,
              maxTokens: finishOnly
                ? maintenanceLimits.finishOutputTokens
                : task.tier === 'short'
                  ? maintenanceLimits.shortOutputTokens
                  : maintenanceLimits.documentOutputTokens,
              toolChoice: finishOnly ? { type: 'function', function: { name: 'memory_finish' } } : 'required',
              validateResponse,
              budget: modelBudget,
              truncationRetry: task.tier === 'short' && !finishOnly ? truncationRetry : undefined,
              recovery,
              onUsage: (report) => {
                reportedUsage = true;
                account(report);
              },
            },
          );
          // Imported adapters may not implement usage notifications; retain their original accounting.
          if (!reportedUsage) {
            account(result);
            modelBudget.remainingAttempts--;
            modelBudget.remainingOutputTokens -= result.usage.output;
          }
          // A persona can change while the model is awaiting a response. Requeue
          // before processing old tools, rather than mistaking them for bad input.
          if (load().personas[task.chatKey]?.epoch !== epoch) throw Error('PERSONA_CHANGED');
          // Imported model adapters may still produce the old extraction envelope.
          // Translate it into the same validated maintenance operations, never a second write path.
          if (
            !result.message.tool_calls?.length &&
            textContent(result.message.content).trim().startsWith('{')
          ) {
            const envelope = legacyMemoryEnvelope.parse(JSON.parse(textContent(result.message.content)));
            result.message.tool_calls = envelope.candidates
              .filter(
                (c) =>
                  c.scope !== 'person' || (c.direct && !c.sensitive && !task.chatKey.startsWith('private:')),
              )
              .map((c) => ({
                id: randomUUID(),
                type: 'function' as const,
                function: {
                  name: 'memory_write',
                  arguments: JSON.stringify({
                    tier: 'short',
                    scope: c.scope,
                    key: c.key,
                    content: c.text,
                    personId: c.personId ?? undefined,
                    sourceIds: c.sourceIds,
                    sensitive: c.sensitive,
                    importance: c.importance,
                  }),
                },
              }));
            result.message.tool_calls.push({
              id: randomUUID(),
              type: 'function',
              function: {
                name: 'memory_finish',
                arguments: JSON.stringify({ summary: '兼容提炼结果已处理' }),
              },
            });
          }
          const batch = result.message.tool_calls ?? [];
          const finishes = batch.filter((call) => call.function.name === 'memory_finish').length;
          if (
            batch.length > maintenanceLimits.callsPerRound ||
            toolCalls + batch.length - finishes > maintenanceLimits.callsPerTask
          ) {
            // Never partially execute a proposed transaction, nor carry discarded calls into history.
            blockingToolError = true;
            lastToolError = '维护工具调用超出预算，本轮未执行';
            trace?.record(run.id, 'context', '记忆工具批次超过预算', {
              count: batch.length,
              executed: toolCalls,
            });
            messages.push({
              role: 'user',
              content: `本轮未执行：每轮最多${maintenanceLimits.callsPerRound}个工具，任务剩余${Math.max(0, maintenanceLimits.callsPerTask - toolCalls)}个。缩小批次；无法完成时用memory_finish.clarification说明，不得宣称成功。`,
            });
            conclude = true;
            if (++errorRounds >= 2) throw Error(lastToolError);
            continue;
          }
          messages.push(result.message);
          trace?.record(run.id, 'model.response', '记忆维护模型输出', result);
          if (!result.message.tool_calls?.length) {
            if (++stalledRounds >= 2) conclude = true;
            if (++errorRounds >= 2) throw Error('模型连续未返回维护工具，已停止空转');
            messages.push({ role: 'user', content: '请使用维护工具；完成或无需修改时调用memory_finish。' });
            continue;
          }
          for (const call of result.message.tool_calls) {
            run.assertActive();
            if (call.function.name === 'memory_finish' && finishCalls >= 2)
              throw Error('维护收尾预算已用完：' + lastToolError);
            if (call.function.name === 'memory_finish') finishCalls++;
            else toolCalls++;
            let output: unknown;
            let sourceFailure: MemorySourceError | undefined;
            const signature = createHash('sha256')
              .update(call.function.name + '\0' + call.function.arguments)
              .digest('hex');
            trace?.record(run.id, 'tool.call', call.function.name, { arguments: call.function.arguments });
            try {
              if (finishOnly && call.function.name !== 'memory_finish')
                throw Error('当前仅允许memory_finish提交或clarification，不得继续检索或修改');
              if (terminal && call.function.name === 'memory_inspect')
                throw Error('检索阶段已结束，请完成候选处置后调用memory_finish');
              if (rejectedCalls.has(signature)) {
                repeatedRejection = true;
                throw Error(rejectedCalls.get(signature)!);
              }
              const raw: unknown = JSON.parse(call.function.arguments);
              switch (call.function.name) {
                case 'memory_inspect': {
                  const v = inspectSchema.parse(raw);
                  const cached = readResponses.get(signature);
                  if (cached) {
                    output = {
                      unchanged: true,
                      seen: cached,
                      instruction: '正文已在先前工具结果中提供，请直接处置或提交，不要重复检索',
                    };
                    break;
                  }
                  if (
                    ++inspectionCalls > maintenanceLimits.inspections ||
                    inspectionCharacters >= maintenanceLimits.inspectionCharacters
                  ) {
                    conclude = true;
                    throw Error('本批记忆读取预算已用完，请处置候选或请求澄清，不可覆盖未读正文');
                  }
                  let rows = list(task.chatKey, v.tier);
                  if (v.id) rows = rows.filter((r) => r.id === v.id);
                  if (v.query)
                    rows = rows.filter((r) =>
                      `${r.key} ${r.text}`.toLowerCase().includes(v.query!.toLowerCase()),
                    );
                  rows = rows.filter((r) => r.document?.role !== 'persona' || task.targetIds.includes(r.id));
                  rows = rows.slice(v.offset, v.offset + (v.id ? 1 : 5));
                  for (const r of rows) known.set(r.id, r);
                  const fresh = rows.filter(
                    (r) => !inspections.has(`${r.id}:${r.revision}:${v.id ? 8000 : 1200}`),
                  );
                  const previews = fresh.map((r) => memoryPreview(r, v.id ? 8000 : 1200));
                  const characters = previews.reduce((n, r) => n + r.text.length, 0);
                  if (inspectionCharacters + characters > maintenanceLimits.inspectionCharacters) {
                    conclude = true;
                    throw Error('本批记忆正文预算已用完，请defer未读文档，不可覆盖');
                  }
                  inspectionCharacters += characters;
                  for (const r of fresh) if (r.text.length <= (v.id ? 8000 : 1200)) fullyRead.add(r.id);
                  for (const r of rows) {
                    const key = `${r.id}:${r.revision}:${v.id ? 8000 : 1200}`;
                    if (!inspections.has(key)) {
                      inspections.add(key);
                      progress++;
                      // A read can satisfy a previously missing target/version.
                      // The identical write must be validated again in that state.
                      rejectedCalls.clear();
                    }
                  }
                  output = {
                    records: previews,
                    seen: rows
                      .filter((r) => !fresh.includes(r))
                      .map((r) => ({ id: r.id, revision: r.revision })),
                    hasMore: rows.length === 5,
                  };
                  readResponses.set(
                    signature,
                    rows.map((r) => ({ id: r.id, revision: r.revision })),
                  );
                  break;
                }
                case 'memory_write': {
                  const v = writeSchema.parse(raw);
                  const prior = v.id ? verifyTarget(v.id, v.expectedRevision) : undefined;
                  if (prior && !fullyRead.has(prior.id))
                    throw Error('目标正文曾截断，请先memory_inspect读取完整正文；超预算文档请defer而非覆盖');
                  if (task.tier && task.tier !== v.tier) throw Error('写入超出了申请指定的层级');
                  if (prior && (v.scope !== prior.scope || (v.personId ?? null) !== prior.personId))
                    throw new MemorySourceError('scope_mismatch', '修改不能改变记忆的可见范围');
                  if (v.tier === 'short' && v.content.length > 4000) throw Error('短期条目不能超过4000字');
                  if (v.sourceRecordIds.some((id) => !known.has(id))) throw Error('引用的记忆来源尚未读取');
                  if (v.noteIds.some((id) => !knownNotes.has(id)))
                    throw new MemorySourceError('source_unavailable', '引用的草稿来源不属于当前会话');
                  if (v.sourceIds.some((id) => !permittedSources.has(id)))
                    throw new MemorySourceError('source_unavailable', '引用了未读取或不属于当前申请的来源ID');
                  const inherited = v.sourceRecordIds.map((id) => known.get(id)!);
                  if (
                    inherited.some(
                      (r) =>
                        !sameSubject(r, { scope: v.scope, personId: v.personId ?? null }) ||
                        r.document?.role === 'persona',
                    )
                  )
                    throw new MemorySourceError(
                      'scope_mismatch',
                      '记忆来源必须属于相同群/群成员/人物主体，不得跨范围升级或消费人设',
                    );
                  if (inherited.some((r) => r.sources.some((s) => s.chatKey !== task.chatKey)))
                    throw new MemorySourceError('scope_mismatch', '不能使用其他群的来源进行当前群维护');
                  const sourceIds = [
                    ...new Set([
                      ...v.sourceIds,
                      ...v.noteIds.flatMap((id) => knownNotes.get(id)?.sourceIds ?? []),
                      ...inherited.flatMap((r) =>
                        r.sources.flatMap((s) =>
                          s.localId ? [s.localId] : (inheritedNote(s)?.sourceIds ?? []),
                        ),
                      ),
                    ]),
                  ];
                  const direct = directEvidence(sourceIds);
                  if (v.sourceIds.some((id) => !direct.some((m) => m.localId === id)))
                    throw new MemorySourceError('missing_evidence', '来源不包含获准读取的原始用户纯文本');
                  if (
                    v.scope === 'person' &&
                    (v.sensitive ||
                      task.chatKey.startsWith('private:') ||
                      !v.personId ||
                      !(
                        direct.length ||
                        (prior?.sources.length && prior.sources.every((s) => s.senderId === v.personId))
                      ) ||
                      direct.some((m) => m.senderId !== v.personId))
                  )
                    throw new MemorySourceError('person_source', '通用个人记忆需要群聊本人明确的非敏感来源');
                  if (
                    v.scope === 'person' &&
                    !prior &&
                    !direct.some((m) => /(?:我|本人|自己|\bI\b|\bmy\b)/iu.test(m.text))
                  )
                    throw new MemorySourceError(
                      'person_source',
                      '新增通用人物事实必须有本人第一人称明确表达；转述和推断应留在群内或defer',
                    );
                  if (
                    v.scope === 'chat_person' &&
                    (!v.personId || !storage.hasSender(task.chatKey, v.personId))
                  )
                    throw new MemorySourceError('person_membership', '成员必须来自当前会话');
                  for (const id of v.supersedes) {
                    const old = known.get(id);
                    verifyTarget(id, old?.revision, true);
                    if (old?.document?.role === 'persona') throw Error('不能替换删除初始人设文档');
                    if (old && !sameSubject(old, { scope: v.scope, personId: v.personId ?? null }))
                      throw new MemorySourceError('scope_mismatch', '不能替换其他范围或人物的记忆');
                  }
                  const quality = assessEvidence({
                    text: v.content,
                    tier: v.tier,
                    importance: v.importance,
                    direct,
                    inherited: prior ? [...inherited, prior] : inherited,
                    explicit: task.origin === 'user',
                    manualNote:
                      v.noteIds.some((id) => knownNotes.get(id)?.authoredBy === 'user') ||
                      inherited.some((r) => r.sources.some((s) => inheritedNote(s)?.authoredBy === 'user')),
                  });
                  if (quality.error) {
                    if (quality.sourceIssue) throw new MemorySourceError(quality.sourceIssue, quality.error);
                    throw Error(quality.error);
                  }
                  if (
                    prior?.document?.role === 'persona' &&
                    (task.origin !== 'user' || !task.targetIds.includes(prior.id))
                  )
                    throw Error('自动维护不能修改人设，只允许用户明确指定人设目标');
                  if (
                    load().forgotten.some(
                      (f) =>
                        f.chatKey === task.chatKey &&
                        (!f.scope || f.scope === v.scope) &&
                        (f.personId === undefined || f.personId === (v.personId ?? null)) &&
                        f.text.length > 0 &&
                        normalizedFact(v.content).includes(normalizedFact(f.text)),
                    )
                  )
                    throw Error('内容包含已明确遗忘的旧结论，请保留其他内容');
                  const existing =
                    !v.id &&
                    all.find(
                      (r) =>
                        (r.key === v.key || factFingerprint(r.text) === factFingerprint(v.content)) &&
                        r.tier === v.tier &&
                        r.scope === v.scope &&
                        r.personId === (v.scope === 'chat' ? null : (v.personId ?? null)),
                    );
                  if (existing) {
                    if (factFingerprint(existing.text) === factFingerprint(v.content)) {
                      for (const sourceId of v.sourceRecordIds)
                        dispositions.set(sourceId, {
                          id: sourceId,
                          expectedRevision: known.get(sourceId)!.revision,
                          action: 'keep',
                          reason: '相同事实已存在',
                        });
                      output = { duplicate: true, id: existing.id };
                      break;
                    }
                    throw Error(
                      `已有同主题记忆 ${existing.id} revision=${existing.revision}，请用id和expectedRevision更正`,
                    );
                  }
                  const id = v.id ?? randomUUID();
                  if (
                    [...staged.values()].some(
                      (s) =>
                        s.id !== id &&
                        s.scope === v.scope &&
                        s.personId === v.personId &&
                        s.tier === v.tier &&
                        (s.key === v.key || factFingerprint(s.content) === factFingerprint(v.content)),
                    )
                  )
                    throw Error('本批已经暂存同一主体的同义事实，请合并后提交');
                  if (
                    prior &&
                    prior.text === v.content &&
                    !v.sourceIds.length &&
                    !v.sourceRecordIds.length &&
                    !v.supersedes.length &&
                    !v.forgottenText
                  ) {
                    output = { unchanged: true, id };
                    break;
                  }
                  if (staged.size >= maintenanceLimits.candidates && !staged.has(id))
                    throw Error('本批候选已达到上限，请完成后处理下一批');
                  staged.set(id, { ...v, id });
                  const priorEvidenceIds = new Set(
                    prior?.sources.flatMap((s) =>
                      s.localId ? [s.localId] : (inheritedNote(s)?.sourceIds ?? []),
                    ) ?? [],
                  );
                  const hasNewEvidence = direct.some((m) => !priorEvidenceIds.has(m.localId));
                  let confidence = quality.confidence;
                  if (inherited.length && !v.sourceIds.length)
                    confidence = Math.min(confidence, ...inherited.map((r) => r.confidence));
                  if (prior && !hasNewEvidence) confidence = Math.min(confidence, prior.confidence);
                  confidences.set(id, confidence);
                  deleted.delete(id);
                  output = { staged: true, id };
                  break;
                }
                case 'memory_forget': {
                  const v = forgetSchema.parse(raw);
                  const note = knownNotes.get(v.id);
                  if (note) {
                    if (task.tier && task.tier !== 'scratchpad') throw Error('删除超出申请层级');
                    if (note.revision !== v.expectedRevision) throw Error('草稿版本冲突');
                  } else {
                    const prior = verifyTarget(v.id, v.expectedRevision);
                    if (prior.document?.role === 'persona') throw Error('人设文档应融合修改，不能整份删除');
                  }
                  deleted.set(v.id, v);
                  staged.delete(v.id);
                  output = { staged: true };
                  break;
                }
                case 'scratchpad_write': {
                  const v = noteSchema.parse(raw);
                  if (task.tier && task.tier !== 'scratchpad') throw Error('写入超出申请层级');
                  if (v.sourceIds.some((id) => !permittedSources.has(id))) throw Error('草稿来源无效');
                  if (v.id && knownNotes.get(v.id)?.revision !== v.expectedRevision)
                    throw Error('草稿版本冲突');
                  const id = v.id ?? randomUUID();
                  notes.set(id, { ...v, id });
                  output = { staged: true, id };
                  break;
                }
                case 'memory_dispose': {
                  const v = disposeSchema.parse(raw);
                  const candidate = candidates.find((r) => r.id === v.id);
                  if (!candidate || candidate.revision !== v.expectedRevision)
                    throw Error('只能处置本批候选及其当前revision');
                  verifyTarget(v.id, v.expectedRevision, true);
                  if (v.action === 'discard')
                    deleted.set(v.id, { id: v.id, expectedRevision: v.expectedRevision, reason: v.reason });
                  dispositions.set(v.id, v);
                  output = { staged: true, action: v.action };
                  break;
                }
                case 'memory_finish': {
                  const v = finishSchema.parse(raw);
                  if (v.outcome === 'no_change' && (staged.size || deleted.size || notes.size))
                    throw Error('no_change不能同时提交写入或删除，请使用complete或clarification');
                  const missing = candidates.filter(
                    (r) =>
                      !dispositions.has(r.id) &&
                      ![...staged.values()].some((v) => v.sourceRecordIds.includes(r.id)),
                  );
                  if (!v.clarification && missing.length)
                    throw Error(
                      `本批候选尚未逐项处置，请merge或memory_dispose：${missing.map((r) => r.id).join(',')}`,
                    );
                  if (
                    !v.clarification &&
                    lastToolError &&
                    !staged.size &&
                    !deleted.size &&
                    !notes.size &&
                    !dispositions.size &&
                    !(
                      v.outcome === 'no_change' &&
                      task.origin === 'schedule' &&
                      task.tier === 'short' &&
                      !blockingToolError
                    )
                  )
                    throw Error(
                      !blockingToolError && task.origin === 'schedule' && task.tier === 'short'
                        ? '本批提案未通过质量检查。若没有其他值得保存的内容，请明确调用memory_finish(outcome=no_change)；不要重复被拒提案。'
                        : '尚有未解决的工具错误，没有可提交的修改；请修正来源、参数或请求澄清。',
                    );
                  finished = v;
                  output = { ready: true };
                  break;
                }
                default:
                  throw Error('记忆Agent只能调用维护工具');
              }
              if (
                [
                  'memory_write',
                  'memory_forget',
                  'scratchpad_write',
                  'memory_dispose',
                  'memory_finish',
                ].includes(call.function.name)
              )
                progress++;
            } catch (error) {
              const reason = memoryError(error);
              // Finish validation depends on staged changes and dispositions. A
              // corrected proposal must be able to retry its finish within the two-call budget.
              if (call.function.name !== 'memory_finish') rejectedCalls.set(signature, reason);
              // An explicit no-change decision may acknowledge a rejected low-value
              // proposal, but must never hide format, provenance or scope failures.
              if (call.function.name !== 'memory_finish' && reason !== '低价值临时闲聊不进入记忆')
                blockingToolError = true;
              if (call.function.name !== 'memory_finish' || !lastToolError)
                lastToolError = memoryError(error);
              output = { isError: true, error: memoryError(error) };
              if (task.origin === 'schedule' && error instanceof MemorySourceError) sourceFailure = error;
            }
            trace?.record(run.id, 'tool.result', call.function.name, output);
            messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(output) });
            if (sourceFailure) {
              // Abort before another tool or paid round. The existing outer failure
              // path retains provenance, backoff and archive usage; no transaction or cursor commits.
              trace?.record(run.id, 'context', '来源校验失败，本批停止模型重试', {
                category: sourceFailure.issue,
                tool: call.function.name,
                discardedWrites: staged.size,
                discardedDeletes: deleted.size,
                discardedNotes: notes.size,
              });
              throw sourceFailure;
            }
            if (finished) break;
          }
          stalledRounds = progress ? 0 : stalledRounds + 1;
          errorRounds = !progress && lastToolError ? errorRounds + 1 : 0;
          if (errorRounds >= 2) throw Error('维护连续无有效进展，已停止重复调用：' + lastToolError);
          if (stalledRounds >= 2 || (repeatedRejection && !progress)) conclude = true;
        }
        if (!finished)
          throw Error(
            '记忆维护达到最大工具轮数，未提交任何修改' + (lastToolError ? '：' + lastToolError : ''),
          );
        if (load().personas[task.chatKey]?.epoch !== epoch) throw Error('PERSONA_CHANGED');
        if (
          !finished.clarification &&
          lastToolError &&
          !staged.size &&
          !deleted.size &&
          !notes.size &&
          !dispositions.size &&
          !(
            finished.outcome === 'no_change' &&
            task.origin === 'schedule' &&
            task.tier === 'short' &&
            !blockingToolError
          )
        )
          throw Error('没有可提交的修改：' + lastToolError);
        run.assertActive();
        check(task.chatKey);
        if (load().personas[task.chatKey]?.epoch !== epoch) throw Error('PERSONA_CHANGED');
        const changes: MemoryRequest['changes'] = [];
        repo.transaction(() => {
          if (!finished!.clarification) {
            // Check every dependency before the first mutation, including sources consumed by promotion.
            for (const v of staged.values()) {
              for (const id of [...v.sourceRecordIds, ...v.supersedes])
                if (repo.record(id)?.revision !== known.get(id)?.revision)
                  throw Error('记忆来源版本冲突，请重试申请');
              for (const id of v.noteIds)
                if (repo.note(id)?.revision !== knownNotes.get(id)?.revision)
                  throw Error('草稿来源版本冲突，请重试申请');
            }
            for (const [id, v] of dispositions)
              if (repo.record(id)?.revision !== v.expectedRevision) throw Error('候选版本冲突，请重试申请');
            for (const [id, v] of staged) {
              const prior = known.get(id);
              if (prior && repo.record(id)?.revision !== v.expectedRevision)
                throw Error('记忆版本冲突，请重试申请');
              const sources = v.sourceIds.length
                ? directEvidence(v.sourceIds).map((m) => ({
                    chatKey: task.chatKey,
                    localId: m.localId,
                    senderId: m.senderId,
                  }))
                : [...(prior?.sources ?? [])];
              for (const sourceId of v.sourceRecordIds)
                for (const source of known.get(sourceId)!.sources)
                  if (!sources.some((s) => JSON.stringify(s) === JSON.stringify(source)))
                    sources.push(source as any);
              sources.push(
                ...(v.noteIds.map((id) => ({
                  chatKey: task.chatKey,
                  noteId: id,
                  noteRevision: knownNotes.get(id)!.revision,
                })) as any),
              );
              const document =
                v.tier !== 'short'
                  ? {
                      title: v.title ?? prior?.document?.title ?? v.key,
                      topic: v.key,
                      role: prior?.document?.role ?? ('knowledge' as const),
                      ...(prior?.document?.personaEpoch ? { personaEpoch: epoch } : {}),
                    }
                  : undefined;
              const value = {
                derivedFrom: v.sourceRecordIds.map((id) => ({ id, revision: known.get(id)!.revision })),
                scope: v.scope,
                tier: v.tier,
                chatKey: v.scope === 'person' ? null : task.chatKey,
                personId: v.scope === 'chat' ? null : (v.personId ?? null),
                key: v.key,
                text: v.content,
                document,
                visibility: v.scope === 'person' ? ('cross_chat' as const) : ('chat_only' as const),
                sensitive: v.sensitive,
                confidence: confidences.get(id) ?? prior?.confidence ?? 0.55,
                importance: v.importance,
                pinned: prior?.pinned ?? false,
                sources: sources.slice(-100),
                origin:
                  task.origin === 'schedule'
                    ? ('automatic' as const)
                    : task.origin === 'user'
                      ? ('admin' as const)
                      : ('agent' as const),
                expiresAt:
                  v.tier === 'long'
                    ? null
                    : (prior?.expiresAt ??
                      Date.now() +
                        (v.tier === 'short'
                          ? config.effective(task.chatKey).memory.shortRetentionMs
                          : config.effective(task.chatKey).memory.mediumRetentionMs)),
              };
              let saved: MemoryRecord;
              if (prior)
                saved = memory.publish(
                  id,
                  { ...value, factVersion: (prior.factVersion ?? 1) + 1 },
                  v.expectedRevision,
                );
              else
                saved = memory.remember({ ...value, ...(document ? { factId: documentFactId(value) } : {}) });
              for (const sourceId of v.sourceRecordIds) {
                const old = repo.record(sourceId)!;
                if (
                  old.tier !== v.tier &&
                  sameSubject(old, saved) &&
                  old.status === 'active' &&
                  old.consolidatedAt === undefined
                )
                  memory.publish(old.id, { consolidatedAt: Date.now() }, old.revision);
              }
              for (const noteId of v.noteIds) {
                const note = repo.note(noteId)!;
                repo.saveNote(
                  { ...note, promotion: 'done', consolidatedAt: Date.now(), revision: note.revision + 1 },
                  note.revision,
                );
              }
              changes.push({
                id: saved.id,
                action: prior ? 'update' : 'create',
                before: prior?.text,
                after: saved.text,
              });
              for (const oldId of v.supersedes) {
                const old = known.get(oldId)!;
                const live = repo.record(oldId)!;
                if (live.status === 'active') memory.publish(oldId, { status: 'superseded' }, live.revision);
                changes.push({ id: oldId, action: 'supersede', before: old.text });
              }
            }
            for (const [id, v] of deleted) {
              const note = knownNotes.get(id);
              if (note) {
                if (repo.note(id)?.revision !== v.expectedRevision) throw Error('草稿版本冲突');
                repo.deleteNote(id);
                changes.push({ id, action: 'forget', before: note.text });
              } else {
                const old = known.get(id)!;
                memory.remove(id, v.expectedRevision);
                changes.push({ id, action: 'forget', before: old.text });
              }
            }
            for (const [id, v] of notes) {
              const old = knownNotes.get(id),
                now = Date.now();
              const note: ScratchpadNote = {
                id,
                chatKey: task.chatKey,
                text: v.text,
                sourceIds: v.sourceIds,
                important: v.important,
                authoredBy: task.origin === 'user' ? 'user' : 'agent',
                promotion: 'pending',
                createdAt: old?.createdAt ?? now,
                updatedAt: now,
                expiresAt: now + config.effective(task.chatKey).scratchpadMaxDays * day,
                revision: (old?.revision ?? 0) + 1,
                status: 'active',
              };
              repo.saveNote(note, old?.revision ?? 0);
              changes.push({ id, action: old ? 'update' : 'create', before: old?.text, after: v.text });
            }
            if (task.origin === 'schedule' && task.tier === 'short') {
              memory.publishDrafts(task.chatKey);
              if (scanned.length) repo.setCursor(task.chatKey, scanned.at(-1)!.localId);
            }
          }
          change((state) => {
            const t = state.tasks.find((t) => t.id === task.id)!;
            t.status = finished!.clarification ? 'needs_clarification' : 'completed';
            t.summary = finished!.clarification || finished!.summary;
            t.changes = changes;
            t.updatedAt = Date.now();
            if (!finished!.clarification) {
              state.reviews ??= {};
              for (const candidate of candidates) {
                let live = repo.record(candidate.id);
                if (!live) continue;
                const disposition = dispositions.get(candidate.id);
                const merged = [...staged.values()].some((v) => v.sourceRecordIds.includes(candidate.id));
                const action = merged ? 'merge' : disposition!.action;
                if (live.status === 'active' && live.consolidatedAt === undefined && action !== 'defer')
                  live = memory.publish(live.id, { consolidatedAt: Date.now() }, live.revision);
                const review: CandidateReview = {
                  chatKey: task.chatKey,
                  tier: task.tier!,
                  id: candidate.id,
                  revision: live.revision,
                  action,
                  at: Date.now(),
                  ...(action === 'defer'
                    ? { retryAt: Date.now() + (disposition?.retryAfterMs ?? 21600000) }
                    : {}),
                };
                // The review and cursor share the fact transaction, including rollback on failure.
                state.reviews[reviewKey(task.chatKey, task.tier!, live)] = review;
              }
              const reviews = Object.entries(state.reviews).sort((a, b) => b[1].at - a[1].at);
              state.reviews = Object.fromEntries(reviews.slice(0, 4000));
              for (const v of staged.values())
                if (v.forgottenText)
                  state.forgotten.push({
                    chatKey: task.chatKey,
                    tier: v.tier,
                    scope: v.scope,
                    personId: v.personId ?? null,
                    text: v.forgottenText,
                    at: Date.now(),
                  });
              for (const id of deleted.keys()) {
                const old = known.get(id);
                if (old)
                  state.forgotten.push({
                    chatKey: task.chatKey,
                    tier: old.tier,
                    scope: old.scope,
                    personId: old.personId,
                    text: old.text.slice(0, 4000),
                    at: Date.now(),
                  });
              }
            }
            if (task.origin === 'schedule' && task.tier && task.tier !== 'scratchpad') {
              const schedule = statusFrom(task.chatKey, state);
              const stage = schedule.stages[task.tier];
              stage.lastSuccessAt = Date.now();
              stage.error = undefined;
              const backlog =
                task.tier === 'short'
                  ? scanned.length === maintenanceLimits.evidence &&
                    scanMessages(task.chatKey, scanned.at(-1)!.localId, 1).length > 0
                  : pendingCandidates.length > candidates.length;
              stage.nextAt = Date.now() + (backlog ? 10000 : schedule.settings[`${task.tier}IntervalMs`]);
              state.schedules[task.chatKey] = schedule;
              (state.failures ??= {})[`${task.chatKey}:${task.tier}`] = 0;
            }
          });
        });
        actualChanges = changes.length > 0;
        archive.status = 'completed';
        archive.reason = finished.summary;
        trace?.record(run.id, 'finish', '记忆申请处理完成', {
          requestId: task.id,
          changes,
          summary: finished.summary,
        });
        void sync();
        return { requestId: task.id, changes };
      } catch (error) {
        const changedPersona = error instanceof Error && error.message === 'PERSONA_CHANGED';
        stopping ||=
          run.signal.aborted &&
          run.signal.reason instanceof Error &&
          run.signal.reason.message === '运行时关闭';
        archive.status = run.signal.aborted ? 'cancelled' : 'failed';
        if (
          archive.status === 'failed' &&
          error instanceof MemorySourceError &&
          (error.issue === 'missing_evidence' ||
            error.issue === 'evidence_requirement' ||
            error.issue === 'person_source')
        ) {
          archive.stopReason = 'memory_evidence';
        }
        archive.reason = memoryError(error);
        if (!ctx.signal.aborted)
          change((state) => {
            const t = state.tasks.find((t) => t.id === task.id)!;
            t.status = changedPersona || stopping ? 'queued' : run.signal.aborted ? 'cancelled' : 'failed';
            t.error = changedPersona || stopping ? undefined : memoryError(error);
            t.updatedAt = Date.now();
            if (!stopping && task.origin === 'schedule' && task.tier && task.tier !== 'scratchpad') {
              const schedule = statusFrom(task.chatKey, state);
              const failureKey = `${task.chatKey}:${task.tier}`;
              const attempts = Math.min(10, ((state.failures ??= {})[failureKey] ?? 0) + 1);
              state.failures[failureKey] = attempts;
              schedule.stages[task.tier].lastFailureAt = Date.now();
              schedule.stages[task.tier].error = t.error;
              schedule.stages[task.tier].nextAt =
                Date.now() + Math.min(21600000, 60000 * 2 ** (attempts - 1));
              state.schedules[task.chatKey] = schedule;
            }
          });
        trace?.record(run.id, 'error', '记忆维护失败', { message: archive.reason, requestId: task.id });
        if (!changedPersona) throw error;
      } finally {
        if (!ctx.signal.aborted) {
          archive.endedAt = Date.now();
          storage.archive(archive);
          ctx.host.publish('memory.request.changed', { chatKey: task.chatKey, requestId: task.id });
          if (actualChanges)
            ctx.host.publish('memory.changed', { chatKey: task.chatKey, requestId: task.id });
        }
        trace?.end(run.id, archive.status);
      }
    },
  });
  function pump() {
    if (ctx.signal.aborted || stopping || activeRun) return;
    const task = load().tasks.find((t) => t.status === 'queued');
    if (!task) return;
    if (!enabled(task.chatKey)) {
      change((state) => {
        const t = state.tasks.find((t) => t.id === task.id)!;
        t.status = 'cancelled';
        t.error = '会话记忆已关闭或撤销准入';
      });
      queueMicrotask(pump);
      return;
    }
    let run: ReturnType<typeof ctx.host.submit>;
    try {
      run = ctx.host.submit({
        mode: 'memory.agent',
        partitionKey: 'memory-maintenance',
        input: { id: task.id },
        timeoutMs: Math.min(300000, config.effective(task.chatKey).runTimeoutMs || 300000),
      });
    } catch (error) {
      // The request is already durable. Queue pressure must not turn acceptance into an HTTP failure.
      ctx.log('记忆申请已排队，等待运行容量：' + memoryError(error));
      return;
    }
    activeRun = run.id;
    change((state) => {
      const t = state.tasks.find((t) => t.id === task.id)!;
      t.runId = run.id;
    });
    void ctx.host
      .wait(run.id)
      .catch((error) => {
        if (!ctx.signal.aborted) ctx.log('记忆运行等待失败：' + memoryError(error));
      })
      .finally(() => {
        activeRun = undefined;
        if (!ctx.signal.aborted) queueMicrotask(pump);
      });
  }
  let nextExpirySweep = 0;
  const tick = () =>
    measureSyncOperation(
      (type, data) => ctx.host.publish(type, data),
      ctx.id,
      'scheduler.tick',
      () => {
        if (ctx.signal.aborted || stopping) return;
        // A read-only scheduling pass shares one detached snapshot. Writes still reload
        // inside their transaction, so failed commits cannot leak into a persistent cache.
        const state = load(),
          cfg = config.get();
        const plans: { key: string; schedule: MemoryConsolidationStatus }[] = [];
        const changedSchedules: Record<string, MemoryConsolidationStatus> = {};
        // Memory maintenance remains available while outward activity is offline.
        for (const key of new Set([...cfg.admissions, ...Object.keys(cfg.profiles), ...observedChats])) {
          const settings = config.effective(key);
          if (
            !access.allowed(key) ||
            settings.plugins[ctx.id] === false ||
            !settings.online ||
            !settings.memory.enabled
          )
            continue;
          const schedule = statusFrom(key, state, settings.memory);
          if (
            !state.schedules[key] ||
            JSON.stringify(state.schedules[key]?.settings) !== JSON.stringify(schedule.settings)
          )
            changedSchedules[key] = schedule;
          plans.push({ key, schedule });
        }
        // Initializing several chats must not clone the entire historical request
        // archive once per chat. Commit the scheduling metadata in one transaction.
        if (Object.keys(changedSchedules).length)
          change((current) => Object.assign(current.schedules, changedSchedules));
        for (const { key, schedule } of plans) {
          for (const tier of tiers)
            if (schedule.stages[tier].nextAt <= Date.now()) {
              const dirty =
                tier === 'short'
                  ? scanMessages(key, repo.cursor(key), 1).length > 0 ||
                    memory.drafts(key).some((d) => d.status === 'pending') ||
                    repo
                      .notes(key)
                      .some(
                        (n) =>
                          (!n.status || n.status === 'active') &&
                          n.expiresAt > Date.now() &&
                          n.promotion !== 'done',
                      )
                  : memory
                      .list(key)
                      .some(
                        (r) =>
                          r.tier === (tier === 'medium' ? 'short' : 'medium') &&
                          canMaintainPerson(key, r) &&
                          (r.consolidatedAt === undefined ||
                            state.reviews?.[reviewKey(key, tier, r)]?.action === 'defer') &&
                          candidateDue(state.reviews?.[reviewKey(key, tier, r)]) &&
                          r.document?.role !== 'persona',
                      );
              if (!dirty) {
                change((state) => {
                  const s = statusFrom(key, state);
                  s.stages[tier].nextAt = Date.now() + s.settings[`${tier}IntervalMs`];
                  state.schedules[key] = s;
                });
                continue;
              }
              request({
                chatKey: key,
                tier,
                origin: 'schedule',
                instruction:
                  tier === 'short'
                    ? '仅从原始用户纯文本和可信人工笔记提炼有复用价值的短期事实，排除图片、寒暄、复读和推测。'
                    : `将相关${tier === 'medium' ? '短期条目' : '中期文档'}与已有${tier}文档进行语义融合，选择保留的内容，并处理过期内容。`,
                idempotencyKey: `schedule:${tier}:${schedule.stages[tier].nextAt}`,
              });
            }
        }
        if (Date.now() >= nextExpirySweep) {
          const now = Date.now();
          const expired =
            repo.expiredRecords?.(now, 100) ??
            repo
              .records()
              .filter(
                (record) =>
                  record.status === 'active' &&
                  record.tier !== 'long' &&
                  record.document?.role !== 'persona' &&
                  record.expiresAt !== null &&
                  record.expiresAt <= now,
              )
              .slice(0, 100);
          // Drain backlogs in small transactions on subsequent ticks; never clone all bodies every minute.
          const expiredNotes = repo.expireNotes(now);
          nextExpirySweep = now + (expired.length === 100 || expiredNotes === 100 ? 1000 : 60000);
          repo.transaction(() => {
            // Archival must not re-validate or rewrite legacy fact bodies; only retire this revision.
            for (const record of expired)
              repo.saveRecord(
                { ...record, status: 'superseded', revision: record.revision + 1, updatedAt: now },
                record.revision,
              );
            const state = load();
            state.reviews = Object.fromEntries(
              Object.entries(state.reviews ?? {}).filter(([, review]) => {
                const record = repo.record(review.id);
                return record && retained(record, now) && record.revision === review.revision;
              }),
            );
            repo.saveControl(state);
          });
          if (expired.length) ctx.host.publish('memory.changed', { reason: 'expiry', count: expired.length });
          for (const key of new Set([
            ...config.get().admissions,
            ...Object.keys(config.get().profiles),
            ...observedChats,
          ])) {
            if (!enabled(key)) continue;
            for (const draft of memory
              .drafts(key)
              .filter((d) => d.status === 'pending' || d.status === 'conflict')) {
              const record = repo.record(draft.recordId);
              if (!record || !retained(record, now) || !memory.factCurrent(record))
                memory.cancelDraft(key, draft.id);
            }
          }
          if (expired.length || expiredNotes)
            ctx.log(`记忆过期清理：归档${expired.length}条事实、${expiredNotes}条草稿，历史修订保留`);
        }
        void sync();
        pump();
      },
    );
  const timer = setInterval(() => {
    try {
      tick();
    } catch (error) {
      if (!ctx.signal.aborted) ctx.log('记忆维护暂缓：' + memoryError(error));
    }
  }, 1000);
  timer.unref?.();
  ctx.effect(() => {
    clearInterval(timer);
    if (activeRun) ctx.host.cancel(activeRun);
  });
  const knownChats = () =>
    new Set([
      ...Object.keys(load().personas),
      ...config.get().admissions,
      ...Object.keys(config.get().profiles),
      ...observedChats,
    ]);
  ctx.effect(
    ctx.host.subscribe((event) => {
      if (event.type === 'messages.changed') {
        const key = (event.payload as { chatKey?: unknown })?.chatKey;
        if (typeof key === 'string') observedChats.add(key);
      }
      if (event.type === 'config.changed') for (const key of knownChats()) if (enabled(key)) persona(key);
    }),
  );
  queueMicrotask(() => {
    for (const key of knownChats()) if (enabled(key)) persona(key);
    tick();
    void index
      .rebuild(
        repo
          .records()
          .filter((r) => retained(r))
          .map(indexable),
      )
      .then(() => sync())
      .catch(() => {});
    pump();
  });
  const service: MemoryAgentService = {
    request,
    list,
    persona,
    status,
    requests: (chatKey) => {
      check(chatKey);
      return load()
        .tasks.filter((t) => t.chatKey === chatKey)
        .reverse();
    },
    clarify: (chatKey, id, instruction) => {
      check(chatKey);
      const task = change((state) => {
        const t = state.tasks.find((t) => t.id === id && t.chatKey === chatKey);
        if (!t || !['needs_clarification', 'failed', 'cancelled'].includes(t.status))
          throw Error('任务不能补充或重试');
        const combined =
          t.instruction + '\n补充说明：' + z.string().trim().min(1).max(10000).parse(instruction);
        if (combined.length > 30000) throw Error('记忆申请及补充说明合计不能超过30000字，请精简后重新申请');
        t.instruction = combined;
        t.status = 'queued';
        t.error = undefined;
        t.updatedAt = Date.now();
        return t;
      });
      queueMicrotask(pump);
      return task;
    },
    read: (chatKey, id) => {
      check(chatKey);
      return list(chatKey).find((r) => r.id === id) ?? repo.notes(chatKey).find((n) => n.id === id);
    },
  };
  return { service, sync };
}
