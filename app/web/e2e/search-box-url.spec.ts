import { test, expect, type Page } from '@playwright/test';

// The search box is the source of truth for `q`: the URL (and every /search
// request) follows what the box shows, not the other way round.

async function mockApi(page: Page) {
  const searches: URL[] = [];
  await page.route('**/api/me', r => r.fulfill({ json: { auth_enabled: false, is_admin: false } }));
  await page.route('**/people', r => r.fulfill({ json: [{ id: 'eran', name: 'Eran' }, { id: 'noa', name: 'Noa' }] }));
  await page.route('**/api/albums', r => r.fulfill({ json: [] }));
  await page.route('**/search**', r => {
    searches.push(new URL(r.request().url()));
    return r.fulfill({ json: { results: [], has_more: false } });
  });
  return searches;
}

const box = (page: Page) => page.getByRole('searchbox', { name: 'Search photos' });
const qParam = (page: Page) => new URL(page.url()).searchParams.get('q');

test('a shared link fills the box', async ({ page }) => {
  await mockApi(page);
  await page.goto('/?q=green&person_id=eran');
  await expect(box(page)).toHaveValue('green');
});

test('clearing the box with Escape drops q from the URL and the search', async ({ page }) => {
  const searches = await mockApi(page);
  await page.goto('/?q=green&person_id=eran');
  await expect(box(page)).toHaveValue('green');
  await box(page).press('Escape');
  await expect(box(page)).toHaveValue('');
  await expect.poll(() => qParam(page)).toBeNull();
  await expect.poll(() => searches.at(-1)?.searchParams.get('q') ?? null).toBeNull();
  expect(new URL(page.url()).searchParams.getAll('person_id')).toEqual(['eran']);
});

test('typed text goes to the URL on blur', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await box(page).fill('beach');
  expect(qParam(page)).toBeNull();
  await page.getByRole('heading', { name: /people/i }).click();
  await expect.poll(() => qParam(page)).toBe('beach');
});

test('picking a person searches with what the box shows', async ({ page }) => {
  const searches = await mockApi(page);
  await page.goto('/?q=green');
  await box(page).fill('red');
  await page.getByRole('button', { name: /Eran/ }).click();
  await expect.poll(() => qParam(page)).toBe('red');
  await expect.poll(() => searches.at(-1)?.searchParams.get('q')).toBe('red');
  expect(searches.at(-1)?.searchParams.getAll('person_id')).toEqual(['eran']);
  expect(searches.filter(u => u.searchParams.get('q') === 'red')).toHaveLength(1);
  expect(new URL(page.url()).searchParams.getAll('person_id')).toEqual(['eran']);
  await expect(box(page)).toHaveValue('red');
});

test('clicking a suggestion with text in the box searches the suggestion', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await box(page).fill('bea');
  await page.getByRole('button', { name: 'birthday party' }).click();
  await expect.poll(() => qParam(page)).toBe('birthday party');
  await expect(box(page)).toHaveValue('birthday party');
});

test('deleting the text to retype does not search mid-edit', async ({ page }) => {
  const searches = await mockApi(page);
  await page.goto('/?q=green&person_id=eran');
  await expect(box(page)).toHaveValue('green');
  await expect.poll(() => searches.length).toBeGreaterThan(0);
  const before = searches.length;
  await box(page).fill('');
  await box(page).pressSequentially('blue');
  expect(qParam(page)).toBe('green');
  expect(searches.length).toBe(before);
  await box(page).press('Enter');
  await expect.poll(() => qParam(page)).toBe('blue');
});
