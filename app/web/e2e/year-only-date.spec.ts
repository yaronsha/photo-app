import { test, expect, devices } from '@playwright/test';

// An old print whose real year was typed into Google Photos: only the year is known.
const OLD = {
  id: 'old1',
  caption: 'Black-and-white portrait of a couple on their wedding day.',
  taken_at: '1964-01-01T00:00:00+00:00',
  taken_at_precision: 'year',
  thumb_url: '/thumb/old1',
  score: 0,
  location_name: null,
  tags: ['wedding'],
  people: [],
  activities: [],
  content_type: 'photo',
  subject_type: 'group',
  setting_type: null,
  sharpness: 'sharp',
  face_clarity_score: 3,
  primary_focus: 'people',
  indoor_outdoor: 'indoor',
  hidden: false,
};

async function mockApi(page) {
  await page.route('**/api/me', route => route.fulfill({ json: { auth_enabled: false, is_admin: false } }));
  await page.route('**/people', route => route.fulfill({ json: [] }));
  await page.route('**/search**', route => route.fulfill({ json: { results: [OLD], has_more: false } }));
  await page.route('**/photo/old1/info', route => route.fulfill({ json: OLD }));
  await page.route(/\/(thumb|photo)\/old1$/, route => route.fulfill({ status: 404 }));
}

test.describe('phone', () => {
  const { defaultBrowserType: _ignored, ...pixel } = devices['Pixel 7'];
  test.use({ ...pixel, timezoneId: 'UTC' });

  test('a year-only date shows just the year, with no weekday or time', async ({ page }) => {
    await mockApi(page);
    await page.goto('/?q=wedding');
    await page.getByRole('img', { name: OLD.caption }).first().click();

    const sheet = page.getByRole('dialog', { name: 'Photo viewer' }).getByRole('region', { name: 'Photo details' });
    await expect(sheet.getByText('1964', { exact: true })).toBeVisible();
    await expect(sheet.getByText(/January|Wednesday|12:00/)).toHaveCount(0);
  });
});

test('desktop sidebar shows just the year for a year-only date', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockApi(page);
  await page.goto('/?q=wedding');
  await page.getByRole('img', { name: OLD.caption }).first().click();

  const sidebar = page.locator('aside');
  await expect(sidebar.getByText('1964', { exact: true })).toBeVisible();
  await expect(sidebar.getByText(/January|12:00/)).toHaveCount(0);
});
