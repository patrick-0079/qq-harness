import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { createApplication } from '../apps/server/src/app.js';
import { definePlugin } from '@qq-harness/plugin-sdk';
import {
  storageService,
  accessService,
  configService,
  toolService,
  mediaService,
  findStoredMessage,
  visibleMessagePage,
  type ToolContext,
} from '@qq-harness/domain';
import { messageMarkers } from '../plugins/basic-tools/src/message-markers.js';
const apps: Awaited<ReturnType<typeof createApplication>>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) await app.stop();
});
test.each(['sqlite', 'files'] as const)(
  '%s tool queries do not hydrate full history; IDs, access and filtered offsets are preserved',
  async (storage) => {
    const app = await createApplication({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tool-pages-')),
      storage,
      v2Managers: false,
      extensionHotReload: false,
      initialConfig: { acceptAllSessions: true },
    });
    apps.push(app);
    const store = app.runtime.use(storageService),
      access = app.runtime.use(accessService);
    const append = (id: string, senderId = '2', metadata = {}) =>
      store.append({
        id,
        chatKey: 'group:1',
        senderId,
        senderName: 'fixture',
        text: 'fixture-' + id,
        atMe: false,
        timestamp: Date.now(),
        metadata,
      });
    const first = append('2', '2', {
        segments: [{ type: 'image', data: { file: 'base64://' + 'A'.repeat(1024 * 1024) } }],
      }),
      second = append('other');
    for (let i = 0; i < 340; i++) append('msg-' + i, i % 2 ? '2' : '3');
    store.append({
      id: 'foreign',
      chatKey: 'group:2',
      senderId: '2',
      senderName: 'fixture',
      text: 'foreign',
      atMe: false,
      timestamp: Date.now(),
    });
    const expected = store
      .messages('group:1')
      .filter((m) => m.senderId === '2')
      .slice(-145, -140)
      .map((m) => m.id);
    app.runtime.use(configService).patch({ deniedUsers: ['3'] });
    vi.spyOn(store, 'messages').mockImplementation(() => {
      throw Error('full history forbidden');
    });
    expect(findStoredMessage(store, 'group:1', '2')?.localId).toBe(first.localId);
    expect(findStoredMessage(store, 'group:1', String(second.localId))?.localId).toBe(first.localId);
    expect(findStoredMessage(store, 'group:1', 'foreign')).toBeUndefined();
    expect(messageMarkers('⟦reply:2⟧fixture', 'group:1', store).segments[0]?.data.id).toBe(first.id);
    const heartbeat = vi.fn();
    setTimeout(heartbeat, 0);
    expect(
      (await visibleMessagePage(store, 'group:1', (m) => access.allowed('group:1', m.senderId), 5, 140)).map(
        (m) => m.id,
      ),
    ).toEqual(expected);
    expect(heartbeat).toHaveBeenCalled();
    vi.spyOn(app.runtime.use(mediaService), 'references').mockReturnValue([]);
    app.runtime.install(
      definePlugin({
        id: 'tool-pages-fixture',
        setup(ctx) {
          ctx.mode({
            id: 'tool-pages-fixture',
            input: z.object({}),
            execute: async (run) => {
              const c: ToolContext = {
                run,
                chatKey: 'group:1',
                settings: app.runtime.use(configService).effective('group:1'),
                sent: 0,
                trace() {},
              };
              const tools = app.runtime.use(toolService),
                call = (name: string, args: unknown) => tools.execute(c, name, JSON.stringify(args));
              expect(JSON.stringify(await call('get_message_detail', { messageId: first.id }))).not.toContain(
                'A'.repeat(1024),
              );
              expect(JSON.stringify(await call('get_recent_messages', { limit: 5, offset: 140 }))).toContain(
                'fixture-' + expected[0],
              );
              await call('get_chats', {});
              await call('get_active_members', {});
              // Even a missing-image path must locate only the target and retain access checks.
              expect(await call('get_message_images', { messageId: 'msg-339' })).toHaveProperty(
                'isError',
                true,
              );
              expect(await call('get_message_detail', { messageId: 'msg-338' })).toHaveProperty(
                'isError',
                true,
              );
              return {};
            },
          });
        },
      }),
    );
    await app.runtime.start();
    const run = app.runtime.submit({ mode: 'tool-pages-fixture', partitionKey: 'group:1', input: {} });
    const result = await app.runtime.wait(run.id);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe('completed');
  },
);
