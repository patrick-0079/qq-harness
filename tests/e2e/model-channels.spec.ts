import { expect, test } from '@playwright/test';

test('聊天与记忆直接选择渠道模型，未保存即可测试，保存后刷新保留选择', async ({ page, request }) => {
  const original = await (await request.get('/api/config')).json();
  const providers = [
    {
      id: 'picker-chat',
      name: '测试聊天渠道',
      baseUrl: 'https://chat.invalid/v1',
      apiKey: 'fixture-only',
      models: ['chat-one', 'chat-two'],
    },
    {
      id: 'picker-memory',
      name: '测试记忆渠道',
      baseUrl: 'https://memory.invalid/v1',
      apiKey: 'fixture-only',
      models: ['memory-one'],
    },
  ];
  await request.patch('/api/config', { data: { providers: [...original.providers, ...providers] } });
  try {
    await page.goto('/settings/model');
    await expect(page.getByRole('textbox', { name: 'API Base URL', exact: true })).not.toBeVisible();
    await page.getByRole('combobox', { name: '聊天模型渠道', exact: true }).selectOption('picker-chat');
    await expect(page.getByRole('combobox', { name: '聊天模型', exact: true })).toHaveValue('chat-one');
    await page.getByRole('combobox', { name: '聊天模型', exact: true }).selectOption('chat-two');
    let tested: Record<string, unknown> = {};
    let finish: (() => void) | undefined;
    await page.route('**/api/models/test', async (route) => {
      tested = route.request().postDataJSON();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      await route.fulfill({ json: { model: tested.model, reply: '你好，连接正常。', elapsedMs: 123 } });
    });
    await page.getByRole('button', { name: '测试聊天模型连通性', exact: true }).click();
    await expect(page.getByRole('button', { name: '正在测试…', exact: true })).toBeDisabled();
    expect(tested).toEqual({ providerId: 'picker-chat', model: 'chat-two', useManual: false });
    expect((await (await request.get('/api/config')).json()).defaults.modelSelection).toEqual(
      original.defaults.modelSelection,
    );
    finish!();
    await expect(page.getByRole('status').filter({ hasText: '连通成功' })).toContainText('你好，连接正常。');
    await expect(page.getByRole('status').filter({ hasText: '连通成功' })).toContainText('123 ms');
    await page.getByRole('combobox', { name: '聊天模型渠道', exact: true }).selectOption('picker-memory');
    await expect(page.getByRole('combobox', { name: '聊天模型', exact: true })).toHaveValue('memory-one');
    await expect(page.getByText('连通成功', { exact: false })).toHaveCount(0);
    await page.getByRole('combobox', { name: '聊天模型渠道', exact: true }).selectOption('picker-chat');
    await page.getByRole('combobox', { name: '聊天模型', exact: true }).selectOption('chat-two');
    await page.getByRole('switch', { name: '跟随聊天模型', exact: true }).uncheck();
    await page.getByRole('combobox', { name: '记忆整理渠道', exact: true }).selectOption('picker-memory');
    await expect(page.getByRole('combobox', { name: '记忆整理模型', exact: true })).toHaveValue('memory-one');
    await page.unroute('**/api/models/test');
    await page.route('**/api/models/test', async (route) => {
      tested = route.request().postDataJSON();
      await route.fulfill({
        status: 409,
        json: { error: { code: 'MODEL_TEST_FAILED', message: '连通测试失败：模型接口 HTTP 401' } },
      });
    });
    await page.getByRole('button', { name: '测试记忆模型连通性', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: '连通测试失败' })).toContainText('HTTP 401');
    expect(tested).toEqual({ providerId: 'picker-memory', model: 'memory-one', useManual: false });
    await page.getByRole('button', { name: '保存设置', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '设置已保存' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('combobox', { name: '聊天模型', exact: true })).toHaveValue('chat-two');
    await expect(page.getByRole('combobox', { name: '记忆整理模型', exact: true })).toHaveValue('memory-one');
    await page.screenshot({ path: 'test-results/model-channels.png', fullPage: true });

    await page.goto('/chats?chat=group:979900');
    await page.getByRole('tab', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '模型', exact: true }).click();
    await page.getByRole('combobox', { name: '模型渠道', exact: true }).selectOption('picker-chat');
    await page.getByRole('combobox', { name: '会话主模型', exact: true }).selectOption('chat-one');
    await page.getByRole('button', { name: '保存会话设置', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '独立快照已保存' })).toBeVisible();
    const settings = await (await request.get('/api/chats/group%3A979900/settings')).json();
    expect(settings.modelSelection).toMatchObject({ providerId: 'picker-chat', model: 'chat-one' });
    await page.getByRole('button', { name: '记忆', exact: true }).click();
    await expect(page.getByRole('combobox', { name: '记忆整理渠道', exact: true })).toHaveValue(
      'picker-memory',
    );
    await expect(page.getByRole('combobox', { name: '记忆整理模型', exact: true })).toHaveValue('memory-one');
  } finally {
    await request.delete('/api/chats/group%3A979900');
    await request.patch('/api/config', {
      data: {
        defaults: {
          modelSelection: original.defaults.modelSelection,
          memoryModel: original.defaults.memoryModel,
        },
        providers: original.providers,
      },
    });
  }
});
