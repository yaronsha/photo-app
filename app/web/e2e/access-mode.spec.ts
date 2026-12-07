import { test, expect, type Page } from '@playwright/test';

// The server says it uses Cloudflare Access (GET /api/auth-mode). Access has
// already signed the visitor in on Cloudflare's page, so the app shows no
// login screen and relies on /api/me (the server's check of Access's token).

async function mockApi(page: Page, me: { status: number; body?: unknown }) {
  await page.route('**/api/auth-mode', (r) => r.fulfill({ json: { mode: 'access' } }));
  await page.route('**/api/me', (r) =>
    r.fulfill({ status: me.status, json: me.body ?? { detail: 'x' } }),
  );
  await page.route('**/search**', (r) => r.fulfill({ json: { results: [], has_more: false } }));
  await page.route('**/people', (r) => r.fulfill({ json: [] }));
  await page.route('**/cdn-cgi/access/logout', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<p>signed out of access</p>' }),
  );
}

test('signed-in allowed email sees the app, with no login screen', async ({ page }) => {
  await mockApi(page, {
    status: 200,
    body: { email: 'alice@example.com', auth_enabled: true, is_admin: false },
  });
  await page.goto('/');
  await expect(page.getByText('alice@example.com').first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Sign in with Google/ })).toHaveCount(0);
});

test('sign out ends the Cloudflare Access session', async ({ page }) => {
  await mockApi(page, { status: 200, body: { email: 'alice@example.com', auth_enabled: true } });
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  await expect(page).toHaveURL(/\/cdn-cgi\/access\/logout$/);
});

test('an email the server does not allow gets Access denied', async ({ page }) => {
  await mockApi(page, { status: 403 });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Access denied' })).toBeVisible();
  await expect(page.getByText('alice@example.com')).toHaveCount(0);
});

test('no Access token (expired session) offers to sign in again', async ({ page }) => {
  await mockApi(page, { status: 401 });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Sign in again' })).toBeVisible();
});

test('a misconfigured server shows Sign in again, not a login that cannot work', async ({ page }) => {
  await page.route('**/api/auth-mode', (r) => r.fulfill({ json: { mode: 'misconfigured' } }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Sign in again' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Sign in with Google/ })).toHaveCount(0);
});
