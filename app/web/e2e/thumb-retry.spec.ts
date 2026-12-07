import { test, expect } from '@playwright/test';

// 1x1 transparent PNG
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

const photo = (id: string) => ({
  id, caption: `Caption of ${id}`, taken_at: '2019-05-07T09:00:00', thumb_url: `/thumb/${id}`,
  score: 0, location_name: null, tags: [], people: [], activities: [], content_type: 'photo',
  subject_type: null, setting_type: null, sharpness: null, face_clarity_score: null,
  primary_focus: null, indoor_outdoor: null, hidden: false,
});

test('a thumbnail that fails once is retried; one that keeps failing shows a placeholder', async ({ page }) => {
  await page.route('**/api/me', r => r.fulfill({ json: { auth_enabled: false, is_admin: false } }));
  await page.route('**/people', r => r.fulfill({ json: [] }));
  await page.route('**/api/albums', r => r.fulfill({ json: [] }));
  await page.route('**/search**', r => r.fulfill({ json: { results: [photo('flaky'), photo('gone')], has_more: false } }));

  let flakyCalls = 0;
  await page.route(/\/thumb\/flaky/, r => {
    flakyCalls += 1;
    return flakyCalls === 1
      ? r.fulfill({ status: 502 })
      : r.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });
  await page.route(/\/thumb\/gone/, r => r.fulfill({ status: 502 }));

  await page.goto('/?q=peru');

  const flaky = page.getByRole('listitem', { name: 'Caption of flaky' });
  await expect(flaky.locator('img')).toHaveJSProperty('naturalWidth', 1, { timeout: 6000 });
  expect(flakyCalls).toBe(2);

  const gone = page.getByRole('listitem', { name: 'Caption of gone' });
  const goneTile = gone.getByRole('img', { name: 'Caption of gone' });
  await expect(goneTile).toHaveAttribute('data-state', 'failed', { timeout: 6000 });
  await expect(goneTile).toBeVisible();
  await expect(gone.locator('img')).toHaveCount(0);
});
