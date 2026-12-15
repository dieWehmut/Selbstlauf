import { expect, test } from '@playwright/test';

test('pairing hides a blocked embed and reveals a freshly confirmed one after reload', async ({ page }, testInfo) => {
  const pairing = 'http://127.0.0.1:48921/pairing';
  await page.route((url) => url.pathname.startsWith('/api/'), (route) => route.abort('connectionrefused'));
  let attempts = 0;
  await page.route(pairing + '?embed=1', (route) => {
    attempts++;
    if (attempts === 1) return route.abort('blockedbyclient');
    return route.fulfill({
      contentType: 'text/html',
      body: '<script>parent.postMessage({type:"orchester-pairing-ready"}, "*")</script>',
    });
  });
  await page.goto('/');
  await expect(page.locator('.navigation-rail')).toBeVisible();
  await page.keyboard.press('Control+,');
  await page.getByRole('tab', { name: '手机配对' }).click();
  const panel = page.locator('.phone-pairing');
  await expect(panel.getByRole('status')).toContainText('正在连接');
  await expect(panel.locator('iframe')).toBeHidden();
  await expect(panel.getByRole('alert')).toContainText('Open.cmd');
  await expect(panel.locator('iframe')).toHaveCount(0);
  await expect(panel.getByRole('link', { name: '在浏览器中打开' })).toHaveAttribute('href', pairing);
  await page.screenshot({ path: testInfo.outputPath('pairing-unavailable.png') });
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(panel.getByRole('link')).toBeVisible();
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await panel.getByRole('button', { name: '重新加载' }).click();
  await expect(panel.getByRole('status')).toContainText('配对服务已就绪');
  await expect(panel.locator('iframe')).toBeVisible();
  expect(attempts).toBe(2);
});
