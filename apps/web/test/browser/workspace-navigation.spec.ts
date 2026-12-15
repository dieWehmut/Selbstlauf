import { expect, test } from '@playwright/test';

test('menu buttons toggle on repeat clicks and arrows skip unavailable commands', async ({ page }) => {
  await page.goto('/');
  const file = page.getByRole('button', { name: '文件', exact: true });
  const help = page.getByRole('button', { name: '帮助', exact: true });
  await file.click();
  await file.click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await file.focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: '返回应用' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: '返回应用' })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('menuitem', { name: '项目主页' })).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByRole('menuitem', { name: '关于 Selbstlauf' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(help).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab', { name: '关于', exact: true })).toHaveAttribute('aria-selected', 'true');
});

test('narrow title bar fits its menus, controls the drawer and restores focus', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto('/');
  for (const name of ['文件', '编辑', '视图', '帮助']) {
    const trigger = page.locator('.titlebar').getByRole('button', { name, exact: true });
    await trigger.click();
    const menu = page.getByRole('menu', { name });
    await expect(menu).toBeVisible();
    const box = await menu.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
    await trigger.click();
  }
  const toggle = page.locator('.titlebar__button').first();
  await toggle.click();
  await expect(page.locator('.sidebar-close')).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Control+,');
  await toggle.click();
  const search = page.getByRole('searchbox', { name: '搜索设置' });
  await search.fill('远控');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(search).toBeVisible();
  await search.fill('外观');
  await search.press('Enter');
  await expect(page.locator('.appearance-panel')).toBeVisible();
  await expect(page.locator('.sidebar')).toBeHidden();
});

test('settings navigation resets the scrolled panel and keeps active controls aligned', async ({ page }) => {
  await page.setViewportSize({ width: 1249, height: 704 });
  await page.goto('/');
  await expect(page.locator('.navigation-rail')).toBeVisible();
  await page.keyboard.press('Control+,');
  await expect(page.locator('.switch-row strong .tool-icon').first()).toBeVisible();
  const workspace = page.locator('.workspace');
  await workspace.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  expect(await workspace.evaluate((el) => el.scrollTop)).toBeGreaterThan(10);
  await page.getByRole('tab', { name: '外观' }).click();
  await expect(page.locator('.appearance-panel')).toBeVisible();
  await expect.poll(() => workspace.evaluate((el) => el.scrollTop)).toBe(0);
});
