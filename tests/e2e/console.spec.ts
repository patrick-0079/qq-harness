import { expect, test } from '@playwright/test';

test('插件快照加载中收到的变更会在完成后合并刷新', async ({ page }) => {
  // Keep the initial snapshot in flight while a burst arrives. No reconnect
  // or further server event should be needed to discover the real pages.
  await page.addInitScript(() => {
    const original = window.fetch;
    let first = true;
    let events!: ReadableStreamDefaultController<Uint8Array>;
    window.fetch = async (input, init) => {
      if (input === '/api/events') {
        return new Response(
          new ReadableStream({
            start(controller) {
              events = controller;
            },
          }),
        );
      }
      if (input === '/api/plugins' && first) {
        first = false;
        await new Promise((resolve) => setTimeout(resolve, 0));
        events.enqueue(new TextEncoder().encode('event: plugins.changed\ndata: {}\n\n'.repeat(3)));
        await new Promise((resolve) => setTimeout(resolve, 200));
        return Response.json({ plugins: [] });
      }
      return original(input, init);
    };
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '运行总览' })).toBeVisible();
});

test('React 页面插件、完整聊天流程、前后端插件同时停用与加载', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '运行总览' })).toBeVisible();
  await page.getByRole('link', { name: '会话', exact: true }).click();
  await page.locator('.chat-detail .action-menu > summary').click();
  await page.getByRole('button', { name: '人工发送', exact: true }).click();
  await page.getByRole('textbox', { name: '演示消息' }).fill('浏览器验证消息');
  await page.getByRole('button', { name: '发送消息' }).click();
  await page.getByRole('tab', { name: '消息存档', exact: true }).click();
  await expect(page.locator('.bubble').filter({ hasText: '演示回复：' })).toBeVisible();
  await page.getByRole('tab', { name: '运行记录', exact: true }).click();
  await page
    .getByRole('button', { name: /^查看记录 / })
    .first()
    .click();
  const detail = page.getByRole('region', { name: '运行详情' });
  await detail.getByRole('tab', { name: '工具调用', exact: true }).click();
  await expect(detail.getByText('send_message', { exact: true }).first()).toBeVisible();

  await page.getByRole('link', { name: '插件', exact: true }).click();
  await page.getByRole('switch', { name: '启用 example-notes', exact: true }).check();
  await page.getByRole('link', { name: '会话', exact: true }).click();
  await page.getByRole('tab', { name: '插件便笺' }).click();
  await expect(page.getByText('这条便笺来自安装后的独立插件。', { exact: false })).toBeVisible();
  await page.getByRole('link', { name: '插件', exact: true }).click();
  await page.getByRole('switch', { name: '启用 example-notes', exact: true }).uncheck();
  await page.getByRole('switch', { name: '启用 run-inspector', exact: true }).uncheck();
  await page.getByRole('link', { name: '会话', exact: true }).click();
  await expect(page.getByRole('tab', { name: '运行记录', exact: true })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: '插件便笺' })).toHaveCount(0);
  await page.screenshot({
    path: 'test-results/console-chats.png',
    fullPage: true,
  });
  expect(errors).toEqual([]);
});

test('生产构建只共享一份 React 运行时，并提供适配器无关的插件界面', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '运行总览' })).toBeVisible();
  const exports = await page.evaluate(async () => {
    const url = '/runtime.js';
    const runtime = await import(url);
    return {
      react: typeof runtime.React.createElement,
      sdk: typeof runtime.ClientSDK.defineClientPlugin,
    };
  });
  expect(exports).toEqual({ react: 'function', sdk: 'function' });
  await page.screenshot({
    path: 'test-results/console-overview.png',
    fullPage: true,
  });
});
