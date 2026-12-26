import { expect, test } from '@playwright/test';

// This suite uses the shared ephemeral demo server, never a live QQ session/model provider.
test('记忆 @ 开关全局和会话独立保存，聊天和记忆备用链可继承或显式关闭', async ({ page, request }) => {
  const chat = 'group:991243',
    encoded = encodeURIComponent(chat);
  const original = await (await request.get('/api/config')).json();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const setting = async () => await (await request.get(`/api/chats/${encoded}/settings`)).json();
  const save = async () => {
    await page.getByRole('button', { name: '保存会话设置', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '已保存' })).toBeVisible();
  };
  await request.post('/api/plugins/agent-memory/enabled', { data: { enabled: true } });
  await request.patch('/api/config', {
    data: {
      defaults: {
        memoryMentionRecall: false,
        modelSelection: {
          fallbackMode: 'override',
          fallbacks: [{ providerId: '', model: 'fixture-global-backup' }],
        },
        memoryModel: {
          useChatModel: true,
          providerId: '',
          model: 'fixture-memory',
          fallbackMode: 'inherit',
          fallbacks: [],
        },
      },
    },
  });
  try {
    await page.goto('/chats?chat=default&tab=memory&memoryPage=settings');
    const recall = page.getByRole('switch', { name: '被 @ 时自动带入触发者记忆', exact: true });
    await expect(recall).not.toBeChecked();
    await recall.check();
    await save();
    await expect
      .poll(async () => (await (await request.get('/api/config')).json()).defaults.memoryMentionRecall)
      .toBe(true);
    await page.reload();
    await expect(recall).toBeChecked();

    await request.patch(`/api/profiles/${encoded}`, {
      data: { modelSelection: { fallbackMode: 'inherit' } },
    });
    await page.goto(`/chats?chat=${encoded}&tab=memory&memoryPage=settings`);
    await expect(recall).toBeChecked();
    await recall.uncheck();
    await page.getByRole('switch', { name: '跟随会话聊天模型', exact: true }).uncheck();
    const memoryMode = page.getByRole('combobox', { name: '记忆整理备用模型策略', exact: true });
    const memoryFallbacks = page.getByRole('textbox', {
      name: '记忆备用模型（按顺序，每行 渠道ID|模型ID）',
      exact: true,
    });
    await expect(memoryMode).toHaveValue('inherit');
    await expect(memoryFallbacks).toBeDisabled();
    await memoryMode.selectOption('override');
    await memoryFallbacks.fill('|fixture-memory-first');
    await memoryFallbacks.press('End');
    await memoryFallbacks.press('Enter');
    await memoryFallbacks.pressSequentially('|fixture-memory-second');
    await expect(memoryFallbacks).toHaveValue('|fixture-memory-first\n|fixture-memory-second');
    await save();
    await expect.poll(setting).toMatchObject({
      memoryMentionRecall: false,
      memoryModel: {
        useChatModel: false,
        fallbackMode: 'override',
        fallbacks: [
          { providerId: '', model: 'fixture-memory-first' },
          { providerId: '', model: 'fixture-memory-second' },
        ],
      },
    });
    expect((await (await request.get('/api/config')).json()).defaults.memoryMentionRecall).toBe(true);
    await page.reload();
    await expect(recall).not.toBeChecked();
    await expect(memoryFallbacks).toHaveValue('|fixture-memory-first\n|fixture-memory-second');
    await memoryFallbacks.fill('');
    await save();
    await expect.poll(setting).toMatchObject({ memoryModel: { fallbackMode: 'override', fallbacks: [] } });
    await memoryMode.selectOption('inherit');
    await expect(memoryFallbacks).toBeDisabled();
    await save();
    await expect.poll(setting).toMatchObject({ memoryModel: { fallbackMode: 'inherit' } });

    await page.getByRole('tab', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '模型', exact: true }).click();
    const chatMode = page.getByRole('combobox', { name: '聊天备用模型策略', exact: true });
    const chatFallbacks = page.getByRole('textbox', {
      name: '备选模型（按顺序，每行 渠道ID|模型ID；渠道留空使用默认）',
      exact: true,
    });
    await expect(chatMode).toHaveValue('inherit');
    await expect(chatFallbacks).toBeDisabled();
    await expect(chatFallbacks).toHaveValue('|fixture-global-backup');
    await chatMode.selectOption('override');
    await chatFallbacks.fill('');
    await save();
    await expect.poll(setting).toMatchObject({ modelSelection: { fallbackMode: 'override', fallbacks: [] } });
    await chatMode.selectOption('inherit');
    await save();
    await expect
      .poll(setting)
      .toMatchObject({
        modelSelection: {
          fallbackMode: 'inherit',
          fallbacks: [{ providerId: '', model: 'fixture-global-backup' }],
        },
      });
    await page.reload();
    await page.getByRole('tab', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '模型', exact: true }).click();
    await expect(chatMode).toHaveValue('inherit');
    await expect(chatFallbacks).toBeDisabled();
    expect(errors).toEqual([]);
  } finally {
    await request.delete(`/api/chats/${encoded}`);
    await request.patch('/api/config', {
      data: {
        defaults: {
          memoryMentionRecall: original.defaults.memoryMentionRecall,
          modelSelection: original.defaults.modelSelection,
          memoryModel: original.defaults.memoryModel,
        },
      },
    });
  }
});
