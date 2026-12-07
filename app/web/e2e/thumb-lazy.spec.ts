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

const ALBUM = {
  id: 'gp_big', title: 'Big trip', photo_count: 100, start: '2019-05-07T09:00:00', end: '2019-05-07T18:00:00',
  kind: 'own', cover_ids: ['b0'], album_date: '2019-06-01T00:00:00+00:00', access: 'protected', source: 'google_takeout',
  days: [{ date: '2019-05-07', count: 100 }], people: [],
};
const PHOTOS = Array.from({ length: 100 }, (_, i) => photo(`b${i}`));

test('a big album requests only the thumbs on or near the screen, then more as you scroll', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route('**/api/me', r => r.fulfill({ json: { auth_enabled: false, is_admin: false } }));
  await page.route('**/people', r => r.fulfill({ json: [] }));
  await page.route('**/api/albums', r => r.fulfill({ json: [ALBUM] }));
  await page.route('**/api/albums/gp_big', r => r.fulfill({ json: ALBUM }));
  await page.route('**/api/albums/gp_big/photos**', r => r.fulfill({ json: { results: PHOTOS, has_more: false } }));

  const requested = new Set<string>();
  await page.route(/\/thumb\/b\d+$/, r => {
    requested.add(r.request().url().split('/thumb/')[1]);
    return r.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });

  await page.goto('/albums/gp_big');
  const first = page.getByRole('listitem', { name: 'Caption of b0' });
  await expect(first.locator('img')).toHaveJSProperty('naturalWidth', 1);

  // Tiles within the viewport plus the 300px lead: exactly those should load.
  const inRange = await page.getByRole('listitem').evaluateAll(items =>
    items
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.bottom >= -300 && r.top <= window.innerHeight + 300;
      })
      .map(el => el.getAttribute('aria-label')!.replace('Caption of ', '')),
  );
  expect(inRange.length).toBeGreaterThan(0);
  expect(inRange.length).toBeLessThan(PHOTOS.length);
  await expect.poll(() => [...requested].sort()).toEqual([...inRange].sort());
  expect(requested.has('b99')).toBe(false);
  await expect(page.getByRole('listitem', { name: 'Caption of b99' }).locator('img')).toHaveCount(0);

  const last = page.getByRole('listitem', { name: 'Caption of b99' });
  await last.scrollIntoViewIfNeeded();
  await expect(last.locator('img')).toHaveJSProperty('naturalWidth', 1);
  expect(requested.has('b99')).toBe(true);
});
