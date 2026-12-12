import { test, expect, devices, type Page, type Locator } from '@playwright/test';

const PEOPLE = ['Yaron', 'Noa', 'Eti', 'Avi', 'Eran', 'Eli'].map((name, i) => ({ id: `p${i + 1}`, name }));

async function mockApi(page: Page, people: unknown[]) {
  await page.route('**/api/me', route => route.fulfill({ json: { auth_enabled: false, is_admin: false } }));
  await page.route('**/search**', route => route.fulfill({ json: { results: [], has_more: false } }));
  await page.route('**/people', route => route.fulfill({ json: people }));
}

async function openPicker(page: Page) {
  await page.getByRole('button', { name: 'Open date range picker' }).click();
  const dialog = page.getByRole('dialog', { name: 'Date range picker' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function expectInside(el: Locator, left: number, right: number) {
  const box = (await el.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(left);
  expect(box.x + box.width).toBeLessThanOrEqual(right);
}

test.describe('phone', () => {
  const { defaultBrowserType: _ignored, ...pixel } = devices['Pixel 7'];
  test.use({ ...pixel });

  for (const [label, people] of [['no people', []], ['people filter shown', PEOPLE]] as const) {
    test(`popover fits the screen and Done is above the bottom nav (${label})`, async ({ page }) => {
      await mockApi(page, [...people]);
      await page.goto('/static/');
      if (people.length) await expect(page.getByText('Yaron')).toBeVisible();
      const dialog = await openPicker(page);

      const width = page.viewportSize()!.width;
      for (const el of [dialog, page.getByTestId('from-picker'), page.getByTestId('to-picker')]) {
        await expectInside(el, 0, width);
      }

      const done = dialog.getByRole('button', { name: 'Done' });
      await expect(done).toBeInViewport();
      const doneBox = (await done.boundingBox())!;
      // The fixed bottom nav draws over the page, so Done must end above it.
      const navTop = await page.evaluate(() => {
        const nav = [...document.querySelectorAll('nav')].find(n => getComputedStyle(n).position === 'fixed');
        return nav!.getBoundingClientRect().top;
      });
      expect(doneBox.y + doneBox.height).toBeLessThanOrEqual(navTop);
      await page.screenshot({ path: test.info().outputPath('phone.png') });
    });
  }

  test('tapping the date chip again closes the popover', async ({ page }) => {
    await mockApi(page, []);
    await page.goto('/static/');
    const dialog = await openPicker(page);
    await page.getByRole('button', { name: 'Open date range picker' }).click();
    await expect(dialog).toBeHidden();
  });
});

test.describe('desktop', () => {
  for (const width of [800, 1280]) {
    test(`popover stays in the content area, clear of the side menu (${width}px)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await mockApi(page, []);
      await page.goto('/static/');
      const dialog = await openPicker(page);
      const main = (await page.locator('main').first().boundingBox())!;
      await expectInside(dialog, main.x, Math.min(main.x + main.width, width));
    });
  }
});
