import { expect, test } from '@playwright/test';

for (const entry of [
  { route: '/qq-portable', label: '随后端自动启动', save: '保存便携 QQ 设置' },
  { route: '/snowluma', label: '随插件启用自动启动', save: '保存 SnowLuma 设置' },
]) {
  test(`${entry.route} 自动启动与重试策略可编辑并持久化`, async ({ page }) => {
    await page.goto(entry.route);
    await page.getByRole('switch', { name: entry.label, exact: true }).check();
    await page.getByRole('switch', { name: '退出或启动失败后自动重试', exact: true }).check();
    await page.getByLabel('连续失败上限', { exact: true }).fill('2');
    await page.getByLabel('重试间隔（秒）', { exact: true }).fill('7');
    await page.getByRole('button', { name: entry.save, exact: true }).click();
    await expect(page.getByRole('status')).toContainText('已保存');
    await page.reload();
    await expect(page.getByRole('switch', { name: entry.label, exact: true })).toBeChecked();
    await expect(page.getByRole('switch', { name: '退出或启动失败后自动重试', exact: true })).toBeChecked();
    await expect(page.getByLabel('连续失败上限', { exact: true })).toHaveValue('2');
    await expect(page.getByLabel('重试间隔（秒）', { exact: true })).toHaveValue('7');
    await page.getByRole('switch', { name: entry.label, exact: true }).uncheck();
    await page.getByRole('switch', { name: '退出或启动失败后自动重试', exact: true }).uncheck();
    await page.getByLabel('连续失败上限', { exact: true }).fill('3');
    await page.getByLabel('重试间隔（秒）', { exact: true }).fill('5');
    await page.getByRole('button', { name: entry.save, exact: true }).click();
    await expect(page.getByRole('status')).toContainText('已保存');
  });
}
