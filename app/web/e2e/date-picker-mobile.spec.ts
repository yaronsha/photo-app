import { test, expect, devices } from '@playwright/test';

const { defaultBrowserType: _ignored, ...pixel } = devices['Pixel 7'];
test.use({ ...pixel });

test('date range popover stays inside the phone screen', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: { auth_enabled: false, is_admin: false } }));
  await page.route('**/search**', route => route.fulfill({ json: { results: [], has_more: false } }));
  await page.route('**/people', route => route.fulfill({ json: [] }));
  await page.goto('/static/');

  await page.getByRole('button', { name: 'Open date range picker' }).click();
  const dialog = page.getByRole('dialog', { name: 'Date range picker' });
  await expect(dialog).toBeVisible();

  const viewport = page.viewportSize()!;
  for (const el of [dialog, page.getByTestId('from-picker'), page.getByTestId('to-picker')]) {
    const box = (await el.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  }

  await page.screenshot({ path: test.info().outputPath('phone.png'), fullPage: true });
});
