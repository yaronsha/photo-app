import { test, expect, devices } from '@playwright/test';

const PHOTO = {
  id: 'p1',
  caption: 'Family celebrating a birthday with a cake in a festive setting, possibly at a community event.',
  taken_at: '2014-03-30T19:56:00+00:00',
  thumb_url: '/thumb/p1',
  score: 0,
  location_name: null,
  tags: ['birthday', 'cake', 'family'],
  people: [],
  activities: ['celebrating'],
  content_type: 'photo',
  subject_type: null,
  setting_type: null,
  sharpness: 'sharp',
  face_clarity_score: 4,
  primary_focus: null,
  indoor_outdoor: 'indoor',
  hidden: false,
};

const { defaultBrowserType: _ignored, ...pixel } = devices['Pixel 7'];
test.use({ ...pixel });

test('phone viewer gives the photo most of the screen and expands details on demand', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ json: { auth_enabled: false, is_admin: true } }));
  await page.route('**/people', route => route.fulfill({ json: [] }));
  await page.route('**/search**', route => route.fulfill({ json: { results: [PHOTO], has_more: false } }));
  await page.route('**/photo/p1/info', route => route.fulfill({ json: PHOTO }));
  await page.route(/\/(thumb|photo)\/p1$/, route => route.fulfill({ status: 404 }));

  await page.goto('/?q=birthday');
  await page.getByRole('img', { name: PHOTO.caption }).first().click();

  const viewer = page.getByRole('dialog', { name: 'Photo viewer' });
  const sheet = viewer.getByRole('region', { name: 'Photo details' });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('March 30, 2014')).toBeVisible();
  await expect(sheet.getByRole('link', { name: 'Download high res' })).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Hide photo' })).toBeVisible();
  // Labels wait until the sheet is opened.
  await expect(sheet.getByText('Labels', { exact: true })).toHaveCount(0);

  // Collapsed sheet leaves the photo at least 70% of the screen height.
  const viewport = page.viewportSize()!;
  const sheetBox = (await sheet.boundingBox())!;
  expect(sheetBox.height).toBeLessThan(viewport.height * 0.3);

  await sheet.getByRole('button', { name: 'Swipe up for labels and details' }).click();
  await expect(sheet.getByText('Labels', { exact: true })).toBeVisible();
  await expect(sheet.getByText('birthday', { exact: true })).toBeVisible();

  await sheet.getByRole('button', { name: 'Show less' }).click();
  await expect(sheet.getByText('Labels', { exact: true })).toHaveCount(0);

  await viewer.getByRole('button', { name: 'Close photo viewer' }).click();
  await expect(viewer).toHaveCount(0);
});
