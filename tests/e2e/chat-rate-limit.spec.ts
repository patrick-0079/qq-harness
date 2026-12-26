import { expect, test } from '@playwright/test';

test('聊天策略可启用独立窗口限流、配置堆积上限，保存刷新后保持且其他会话默认关闭', async ({
  page,
  request,
}) => {
  const chat = 'group:991236';
  const open = async (key: string) => {
    await page.goto('/chats?chat=' + key);
    await page.getByRole('tab', { name: '设置', exact: true }).click();
    await page.getByRole('button', { name: '聊天策略', exact: true }).click();
  };
  try {
    await open(chat);
    const toggle = page.getByRole('switch', { name: '启用会话发送限流', exact: true });
    await expect(toggle).not.toBeChecked();
    await expect(page.getByRole('spinbutton', { name: '限流窗口（分钟）', exact: true })).toBeDisabled();
    await toggle.click();
    await page.getByRole('spinbutton', { name: '限流窗口（分钟）', exact: true }).fill('3');
    await page.getByRole('spinbutton', { name: '窗口内最多发送条数', exact: true }).fill('7');
    await page.getByRole('spinbutton', { name: /^限流堆积消息上限/ }).fill('50');
    await page.getByRole('button', { name: '保存会话设置', exact: true }).click();
    await expect
      .poll(
        async () =>
          (await (await request.get('/api/chats/' + encodeURIComponent(chat) + '/settings')).json()).behavior
            .rateLimit,
      )
      .toEqual({ enabled: true, windowMinutes: 3, maxMessages: 7, maxPendingMessages: 50 });
    await open(chat);
    await expect(toggle).toBeChecked();
    await expect(page.getByRole('spinbutton', { name: '限流窗口（分钟）', exact: true })).toHaveValue('3');
    await expect(page.getByRole('spinbutton', { name: '窗口内最多发送条数', exact: true })).toHaveValue('7');
    await expect(page.getByRole('spinbutton', { name: /^限流堆积消息上限/ })).toHaveValue('50');
    await toggle.scrollIntoViewIfNeeded();
    await page.screenshot({ path: 'test-results/chat-rate-limit-settings.png' });
    await open('group:991237');
    await expect(toggle).not.toBeChecked();
  } finally {
    await request.delete('/api/profiles/' + encodeURIComponent(chat));
    await request.delete('/api/profiles/' + encodeURIComponent('group:991237'));
  }
});
