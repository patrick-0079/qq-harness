import { expect, test } from '@playwright/test';

test('图片工坊设置随插件启停移除和恢复，保留快照与分区恢复', async ({ page, request }) => {
  const chatKey = 'group:993301';
  const setEnabled = async (enabled: boolean) => {
    expect((await request.post('/api/plugins/image-studio/enabled', { data: { enabled } })).ok()).toBe(true);
  };
  const section = page.getByRole('button', { name: '图片工坊', exact: true });
  const maxSends = page.getByRole('spinbutton', { name: '每轮最多发送几张', exact: true });
  try {
    expect(
      (
        await request.patch('/api/config', {
          data: { defaults: { legacySession: { skills: { 'image-studio': { maxSendsPerRun: 4 } } } } },
        })
      ).ok(),
    ).toBe(true);
    await setEnabled(false);
    await page.goto(`/chats?chat=${chatKey}&tab=settings`);
    await expect(page.getByRole('button', { name: '人设与提示词', exact: true })).toBeVisible();
    await expect(section).toHaveCount(0);

    await setEnabled(true);
    await expect(section).toBeVisible();
    await section.click();
    await expect(maxSends).toHaveValue('4');
    await maxSends.fill('7');
    await page.getByRole('button', { name: '保存会话设置', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '会话独立快照已保存' })).toBeVisible();

    // Unload while the section is open: both navigation and the mounted form must leave.
    await setEnabled(false);
    await expect(section).toHaveCount(0);
    await expect(maxSends).toHaveCount(0);
    await expect(page.getByRole('button', { name: '人设与提示词', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await page.reload();
    await expect(page.getByRole('button', { name: '人设与提示词', exact: true })).toBeVisible();
    await expect(section).toHaveCount(0);

    await setEnabled(true);
    await expect(section).toBeVisible();
    await section.click();
    await expect(maxSends).toHaveValue('7');
    await page.getByRole('button', { name: '恢复本分区默认', exact: true }).click();
    await expect(maxSends).toHaveValue('4');

    await page.goto('/chats?chat=default&tab=settings');
    await section.click();
    await expect(maxSends).toHaveValue('4');
    await maxSends.fill('5');
    await page.getByRole('button', { name: '保存会话设置', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '默认设置已保存' })).toBeVisible();
    await page.reload();
    await section.click();
    await expect(maxSends).toHaveValue('5');
  } finally {
    await setEnabled(true);
    await request.delete(`/api/profiles/${encodeURIComponent(chatKey)}`);
    await request.patch('/api/config', {
      data: { defaults: { legacySession: { skills: { 'image-studio': { maxSendsPerRun: 3 } } } } },
    });
  }
});
