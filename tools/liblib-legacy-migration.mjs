import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const serviceRoot = new URL('../image-console/src/', import.meta.url);
const [
  { Store, lockDirectory },
  { TaskManager },
  { defaults },
  { GenerationService },
  { modelRequest, modelStatusPath },
] = await Promise.all(
  ['store.js', 'manager.js', 'config.js', 'generation.js', 'image-models.js'].map(
    (file) => import(new URL(file, serviceRoot).href),
  ),
);
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function atomic(file, value) {
  const temp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temp, file);
}
export async function migrateQqHarness({ harnessDataDir, consoleDataDir, backupDirectory, apply = false }) {
  const file = path.join(harnessDataDir, 'config.json'),
    cfg = read(file);
  const db = new DatabaseSync(path.join(harnessDataDir, 'harness.sqlite'), {
    readOnly: !apply,
  });
  const get = (key) => {
    const row = db
      .prepare("SELECT payload FROM plugin_state WHERE namespace='image-generation' AND key=?")
      .get(key);
    return row ? JSON.parse(row.payload) : null;
  };
  const ledger = get('ledger'),
    tasks = ledger?.tasks ?? [];
  const unsafe = tasks.filter((t) => ['queued', 'preparing', 'reserved'].includes(t.state));
  const report = {
    tasks: tasks.length,
    pendingBeforeSubmission: unsafe.length,
    applied: false,
    imported: 0,
    images: 0,
  };
  if (!apply) {
    db.close();
    return report;
  }
  let unlock, store, manager;
  try {
    if (read(path.join(harnessDataDir, 'harness.lock')).pid !== process.pid)
      throw Error('迁移必须由持有 QQ Harness 数据锁的离线工具调用');
    if (unsafe.length) throw Error('旧队列仍有未提交任务，请先等待旧调度器处理完成再迁移');
    if (!backupDirectory || path.resolve(backupDirectory).startsWith(path.resolve(consoleDataDir) + path.sep))
      throw Error('必须指定独立备份目录');
    fs.mkdirSync(consoleDataDir, { recursive: true });
    unlock = lockDirectory(consoleDataDir);
    fs.mkdirSync(backupDirectory, { recursive: true });
    if (!fs.existsSync(path.join(backupDirectory, 'console')))
      fs.cpSync(consoleDataDir, path.join(backupDirectory, 'console'), {
        recursive: true,
        dereference: false,
        filter: (source) => {
          if (fs.lstatSync(source).isSymbolicLink()) throw Error('备份不跟随符号链接');
          return path.basename(source) !== 'console.lock';
        },
      });
    if (!fs.existsSync(path.join(backupDirectory, 'harness-config.json')))
      fs.copyFileSync(file, path.join(backupDirectory, 'harness-config.json'));
    fs.writeFileSync(path.join(backupDirectory, 'legacy-ledger.json'), JSON.stringify(ledger));
    const legacy = cfg.imageGeneration ?? {},
      consoleConfigFile = path.join(consoleDataDir, 'config.json');
    const creds = fs.existsSync(consoleConfigFile) ? read(consoleConfigFile) : {};
    if (
      (creds.accessKey && legacy.accessKey && creds.accessKey !== legacy.accessKey) ||
      (creds.secretKey && legacy.secretKey && creds.secretKey !== legacy.secretKey)
    )
      throw Error('两边供应商账号不同，拒绝自动覆盖密钥或合并任务');
    store = new Store(consoleDataDir, defaults);
    manager = new TaskManager(store, { env: {} });
    if (!creds.accessKey && legacy.accessKey)
      manager.credentialStore.save({
        accessKey: legacy.accessKey,
        secretKey: legacy.secretKey,
      });
    const explicitlyConfigured = store.getMeta('generation');
    const integration = new GenerationService(manager);
    if (!explicitlyConfigured && tasks.length) {
      const policy = {};
      for (const key of ['textModel', 'imageModel', 'promptInjection'])
        if (legacy[key] !== undefined) policy[key] = legacy[key];
      integration.configure(policy);
    }
    const bridge = get('bridge') ?? {
      instanceId: randomUUID(),
      bindings: [],
      callbacks: [],
    };
    for (const t of tasks) {
      if (!/^[a-f0-9-]{36}$/.test(t.id)) throw Error('旧任务标识无效');
      const old = store.getTask(t.id);
      if (old && !integration.own(old, 'qqharness', bridge.instanceId, t.chatKey))
        throw Error('任务标识与服务现有记录冲突，拒绝覆盖');
      if (!old) {
        let request = t.request;
        const archivedRequest = path.join(harnessDataDir, 'image-generation/tasks', t.id, 'request.json');
        if (!request && fs.existsSync(archivedRequest)) request = read(archivedRequest).request;
        const model = t.model ?? 'star3',
          aspect = request?.aspect ?? 'square',
          prompt = request?.prompt ?? '';
        const r = modelRequest({
          model,
          aspect,
          prompt,
          ...(request?.reference ? { sourceImage: 'https://legacy.invalid/reference' } : {}),
        });
        const status = { pending: 'running', submitting: 'unknown', reserved: 'failed' }[t.state] ?? t.state;
        const imported = {
          id: t.id,
          title: model + ' · ' + t.chatKey,
          status,
          input: {
            preset: 'raw',
            presetName: model,
            submitPath: r.path,
            statusPath: modelStatusPath(model),
            body: r.body,
            callbackUrl: null,
          },
          createdAt: request?.createdAt ?? t.submittedAt,
          updatedAt: Date.now(),
          startedAt: t.startedAt ?? null,
          finishedAt: t.completedAt ?? null,
          remoteId: t.providerId ?? null,
          progress: t.progress ?? 0,
          providerStatus: t.providerStatus,
          output: {
            generateStatus: t.providerStatus ?? (status === 'succeeded' ? 5 : status === 'failed' ? 6 : 2),
            ...(t.pointsCost !== undefined ? { pointsCost: t.pointsCost } : {}),
            ...(t.imageUrl ? { images: [{ imageUrl: t.imageUrl, auditStatus: 3 }] } : {}),
          },
          images: [],
          videos: [],
          files: [],
          lastError: t.failure?.message ?? null,
          errorCode: t.failure?.code,
          archiveStatus: status === 'succeeded' ? 'failed' : 'not_required',
          pollFailures: 0,
          pollCount: 0,
          nextPollAt: Date.now(),
          callback: null,
          credentialFingerprint: sha(manager.settings().accessKey ?? '').slice(0, 16),
          origin: {
            clientId: 'qqharness',
            instanceId: bridge.instanceId,
            requestId: 'legacy-' + t.id,
            scope: t.chatKey,
            correlationId: t.runId,
          },
          tags: ['qqharness', t.chatKey],
          integration: {
            limits: [
              ...(legacy.quota
                ? [{ key: 'qqharness:' + bridge.instanceId, label: '全局', ...legacy.quota }]
                : []),
              ...((cfg.profiles?.[t.chatKey]?.imageGeneration?.quota ?? legacy.chatQuota)
                ? [
                    {
                      key: 'qqharness:' + bridge.instanceId + ':' + t.chatKey,
                      label: '会话',
                      ...(cfg.profiles?.[t.chatKey]?.imageGeneration?.quota ?? legacy.chatQuota),
                    },
                  ]
                : []),
            ],
            model,
            aspect,
            rawPrompt: request?.rawPrompt ?? null,
            promptInjection: request?.promptInjection ?? null,
            prompt: request?.prompt ?? null,
            promptSource: request ? 'migrated' : 'unavailable-before-upgrade',
            fingerprint: t.fingerprint,
            reference: null,
            charged: t.charged,
            submittedAt: t.submittedAt,
            legacyDelivery: t.delivery,
            legacyFailure: t.failure,
          },
        };
        if (t.artifact) {
          const oldRoot = path.resolve(harnessDataDir, 'image-generation'),
            source = path.resolve(oldRoot, t.artifact.file),
            relative = path.relative(oldRoot, source);
          if (relative.startsWith('..') || path.isAbsolute(relative) || fs.lstatSync(source).isSymbolicLink())
            throw Error('旧图片归档路径无效');
          const bytes = fs.readFileSync(source);
          if (sha(bytes) !== t.artifact.sha256) throw Error('旧图片归档校验失败');
          const ext = path.extname(source).toLowerCase();
          if (!['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'].includes(ext))
            throw Error('旧图片格式需先转换后迁移');
          const relativePath = 'picture/' + t.id + '-1' + ext,
            target = path.join(consoleDataDir, relativePath);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, bytes, { mode: 0o600 });
          const image = {
            kind: 'image',
            index: 0,
            filename: path.basename(target),
            relativePath,
            path: target,
            url: '/files/' + relativePath,
            size: bytes.length,
            sha256: t.artifact.sha256,
            contentType: t.artifact.mime,
            savedAt: Date.now(),
          };
          imported.files = [image];
          imported.images = [{ imageUrl: image.url, localPath: target }];
          imported.archiveStatus = 'complete';
          report.images++;
        }
        store.transaction(() => {
          store.saveTask(imported);
          store.event(t.id, Date.now(), 'imported', {
            message: '从 QQ Harness 迁移；不重新生成或自动补发',
          });
        });
        integration.record(imported);
        report.imported++;
      }
      if (!bridge.bindings.some((b) => b.taskId === t.id))
        bridge.bindings.push({
          requestId: 'legacy-' + t.id,
          taskId: t.id,
          chatKey: t.chatKey,
          runId: t.runId,
          autoSend: false,
          delivery: t.delivery === 'sending' ? 'unknown' : t.delivery,
          messageId: t.messageId,
          attempts: t.deliveryAttempts ?? 0,
        });
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        "INSERT INTO plugin_state(namespace,key,payload) VALUES('image-generation','bridge',?) ON CONFLICT(namespace,key) DO UPDATE SET payload=excluded.payload",
      ).run(JSON.stringify(bridge));
      db.prepare(
        "INSERT INTO plugin_state(namespace,key,payload) VALUES('image-generation','migration',?) ON CONFLICT(namespace,key) DO UPDATE SET payload=excluded.payload",
      ).run(
        JSON.stringify({
          version: 1,
          consoleDataDir,
          at: Date.now(),
          taskIds: tasks.map((t) => t.id),
        }),
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    cfg.imageGeneration = {
      enabled: legacy.enabled ?? false,
      quota: legacy.quota ?? null,
      chatQuota: legacy.chatQuota ?? null,
      agentPrompts: legacy.agentPrompts ?? { generate: '', query: '' },
      policyVersion: 1,
      console: {
        ...legacy.console,
        directory: fileURLToPath(new URL('../', serviceRoot)),
        dataDirectory: path.resolve(consoleDataDir),
        port: legacy.console?.port ?? 3328,
        autoStart: legacy.console?.autoStart ?? true,
      },
    };
    atomic(file, cfg);
    report.applied = true;
    return report;
  } finally {
    await manager?.stop();
    store?.close();
    unlock?.();
    db.close();
  }
}
