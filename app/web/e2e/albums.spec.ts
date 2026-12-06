import { test, expect, devices, type Page } from '@playwright/test';

const photo = (id: string, taken_at: string) => ({
  id,
  caption: `Photo ${id}`,
  taken_at,
  thumb_url: `/thumb/${id}`,
  score: 0,
  location_name: null,
  tags: [],
  people: [],
  activities: [],
  content_type: 'photo',
  subject_type: null,
  setting_type: null,
  sharpness: null,
  face_clarity_score: null,
  primary_focus: null,
  indoor_outdoor: null,
  hidden: false,
});

const base = { album_date: '2019-06-01T00:00:00+00:00', access: 'protected', source: 'google_takeout' };
const ALBUMS = [
  { ...base, id: 'gp_eti', title: 'אתי', photo_count: 3335, start: '1990-01-01T00:00:00', end: '2024-01-01T00:00:00', kind: 'people', cover_ids: ['e1'] },
  { ...base, id: 'gp_peru', title: 'Peru', photo_count: 783, start: '2019-05-07T09:00:00', end: '2019-05-30T18:00:00', kind: 'own', cover_ids: ['p1', 'p2', 'p3'] },
  { ...base, id: 'gp_lap', title: 'לפלנד 2019', photo_count: 293, start: '2019-02-19T09:00:00', end: '2019-02-25T18:00:00', kind: 'own', cover_ids: ['l1'] },
  { ...base, id: 'gp_spot', title: 'Spotlight on Noa', photo_count: 12, start: '2018-01-01T09:00:00', end: '2018-03-01T18:00:00', kind: 'google', cover_ids: ['s1'] },
];
const PERU = {
  ...ALBUMS[1],
  days: [
    { date: '2019-05-07', count: 2 },
    { date: '2019-05-08', count: 1 },
  ],
  people: [{ id: 'noa', name: 'Noa Shapira', count: 2 }],
};
const PERU_PHOTOS = [photo('p1', '2019-05-07T09:00:00'), photo('p2', '2019-05-07T12:00:00'), photo('p3', '2019-05-08T10:00:00')];

async function mockApi(page: Page) {
  await page.route('**/api/me', r => r.fulfill({ json: { auth_enabled: false, is_admin: false } }));
  await page.route('**/people', r => r.fulfill({ json: [{ id: 'noa', name: 'Noa Shapira' }] }));
  await page.route('**/api/albums', r => r.fulfill({ json: ALBUMS }));
  await page.route('**/api/albums/gp_peru', r => r.fulfill({ json: PERU }));
  await page.route('**/api/albums/gp_peru/photos**', r => {
    const day = new URL(r.request().url()).searchParams.get('day');
    const results = day ? PERU_PHOTOS.filter(p => p.taken_at.startsWith(day)) : PERU_PHOTOS;
    return r.fulfill({ json: { results, has_more: false } });
  });
  await page.route('**/photo/*/info', r => {
    const id = r.request().url().split('/photo/')[1].split('/')[0];
    return r.fulfill({
      json: { ...photo(id, '2019-05-07T09:00:00'), description: null, albums: [{ id: 'gp_peru', title: 'Peru' }, { id: 'gp_eti', title: 'אתי' }] },
    });
  });
  await page.route(/\/(thumb|photo)\/[^/]+$/, r => r.fulfill({ status: 404 }));
}

test('Albums page lists own and people albums, Google-made ones folded', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await page.getByRole('link', { name: 'Albums' }).first().click();
  await expect(page).toHaveURL(/\/albums$/);

  await expect(page.getByRole('heading', { name: 'Albums', level: 1 })).toBeVisible();
  await expect(page.getByText('4 albums from Google Photos')).toBeVisible();
  await expect(page.getByRole('link', { name: /Peru.*May 2019 · 783 photos/ })).toBeVisible();
  await expect(page.getByRole('link', { name: /לפלנד 2019/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'People' })).toBeVisible();

  const spot = page.getByRole('link', { name: /Spotlight on Noa/ });
  await expect(spot).toBeHidden();
  await page.getByRole('button', { name: 'Show' }).click();
  await expect(spot).toBeVisible();
});

test('album page groups photos by day and opens search inside the album', async ({ page }) => {
  await mockApi(page);
  const searches: URL[] = [];
  await page.route('**/search**', r => {
    searches.push(new URL(r.request().url()));
    return r.fulfill({ json: { results: [PERU_PHOTOS[2]], has_more: false } });
  });

  await page.goto('/albums/gp_peru');
  await expect(page.getByRole('heading', { name: 'Peru', level: 1 })).toBeVisible();
  await expect(page.getByText('May 7–30, 2019 · 783 photos')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Tue, May 7' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Wed, May 8' })).toBeVisible();
  await expect(page.getByText('Private link')).toBeVisible();

  // Day tabs narrow to one day.
  const days = page.getByRole('navigation', { name: 'Days' });
  await days.getByRole('button', { name: 'Wed, May 8' }).click();
  await expect(page.getByRole('listitem')).toHaveCount(1);
  await days.getByRole('button', { name: 'All days' }).click();
  await expect(page.getByRole('listitem')).toHaveCount(3);

  await page.getByRole('link', { name: 'Search in this album' }).click();
  await expect(page).toHaveURL(/\/\?album=gp_peru$/);
  await expect(page.getByRole('button', { name: 'Remove album filter' })).toBeVisible();
  await expect(page.getByText('Album: Peru')).toBeVisible();
  await expect.poll(() => searches.at(-1)?.searchParams.get('album_id')).toBe('gp_peru');

  await page.getByRole('button', { name: 'Remove album filter' }).click();
  await expect(page).toHaveURL(/\/$/);
});

test('Album filter picker: own albums newest first, more under More, type to find', async ({ page }) => {
  await mockApi(page);
  const searches: URL[] = [];
  await page.route('**/search**', r => {
    searches.push(new URL(r.request().url()));
    return r.fulfill({ json: { results: [], has_more: false } });
  });

  await page.goto('/?q=llamas');
  await page.getByRole('button', { name: 'Album', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Pick an album' });
  await expect(picker.getByText('Your albums · newest first')).toBeVisible();
  const own = picker.getByRole('listitem');
  await expect(own).toHaveCount(2);
  await expect(own.nth(0)).toContainText('Peru');
  await expect(own.nth(1)).toContainText('לפלנד 2019');

  await picker.getByRole('button', { name: /More: made by Google/ }).click();
  await expect(picker.getByRole('button', { name: /Spotlight on Noa/ })).toBeVisible();

  await picker.getByRole('searchbox', { name: 'Search albums' }).fill('אתי');
  await expect(picker.getByRole('listitem')).toHaveCount(1);
  await picker.getByRole('searchbox', { name: 'Search albums' }).fill('per');
  await picker.getByRole('button', { name: /Peru/ }).click();

  await expect(picker).toBeHidden();
  await expect(page.getByText('Album: Peru')).toBeVisible();
  await expect.poll(() => searches.at(-1)?.searchParams.get('album_id')).toBe('gp_peru');
  expect(searches.at(-1)?.searchParams.get('q')).toBe('llamas');
});

test('an unknown album id in the URL says so on the chip', async ({ page }) => {
  await mockApi(page);
  await page.route('**/search**', r => r.fulfill({ json: { results: [], has_more: false } }));
  await page.goto('/?album=gp_gone');
  await expect(page.getByText('Album: not found')).toBeVisible();
});

test('photo details show In albums chips that open the album', async ({ page }) => {
  await mockApi(page);
  await page.route('**/search**', r => r.fulfill({ json: { results: [PERU_PHOTOS[0]], has_more: false } }));

  await page.goto('/?q=llamas');
  await page.getByRole('listitem', { name: 'Photo p1' }).click();
  const viewer = page.getByRole('dialog', { name: 'Photo viewer' });
  const inAlbums = viewer.getByRole('region', { name: 'In albums' }).first();
  await expect(inAlbums.getByRole('link', { name: 'Peru' })).toBeVisible();
  await inAlbums.getByRole('link', { name: 'Peru' }).click();
  await expect(viewer).toBeHidden();
  await expect(page).toHaveURL(/\/albums\/gp_peru$/);
  await expect(page.getByRole('heading', { name: 'Peru', level: 1 })).toBeVisible();
});

test.describe('phone', () => {
  const { defaultBrowserType: _ignored, ...pixel } = devices['Pixel 7'];
  test.use({ ...pixel, timezoneId: 'UTC' });

  test('bottom menu has Albums; the swipe-up sheet lists In albums', async ({ page }) => {
    await mockApi(page);
    await page.goto('/');
    const nav = page.locator('nav').filter({ hasText: 'Library' }).last();
    await nav.getByRole('link', { name: 'Albums' }).click();
    await expect(page).toHaveURL(/\/albums$/);
    await page.getByRole('link', { name: /Peru/ }).click();
    await expect(page.getByRole('heading', { name: 'Peru', level: 1 })).toBeVisible();

    await page.getByRole('listitem', { name: 'Photo p1' }).click();
    const sheet = page.getByRole('region', { name: 'Photo details' });
    await sheet.getByRole('button', { name: 'Show labels and details' }).click();
    await expect(sheet.getByRole('region', { name: 'In albums' }).getByRole('link', { name: 'אתי' })).toBeVisible();
  });
});
