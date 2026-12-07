import { test, expect, type Page, type Route } from '@playwright/test';

// Runs against the auth-enabled dev server (port 5199, VITE_SUPABASE_URL =
// https://supabase.test). Every Supabase Auth call is mocked here, so this
// checks the login page's email-code flow, not Supabase itself.

const SUPABASE = 'https://supabase.test';
const EMAIL = 'tester@example.com';

function fakeJwt(payload: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'ES256', typ: 'JWT' })}.${b64(payload)}.sig`;
}

function sessionBody() {
  const now = Math.floor(Date.now() / 1000);
  const user = {
    id: '00000000-0000-0000-0000-000000000001',
    aud: 'authenticated',
    role: 'authenticated',
    email: EMAIL,
    app_metadata: { provider: 'email' },
    user_metadata: {},
    created_at: new Date().toISOString(),
  };
  return {
    access_token: fakeJwt({ sub: user.id, email: EMAIL, aud: 'authenticated', exp: now + 3600 }),
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: now + 3600,
    refresh_token: 'refresh-token',
    user,
  };
}

interface Calls {
  otp: Record<string, unknown>[];
  verify: Record<string, unknown>[];
}

async function mockBackend(
  page: Page,
  opts: { otpStatus?: number; otpNetworkError?: boolean; verifyOk?: boolean } = {},
): Promise<Calls> {
  const calls: Calls = { otp: [], verify: [] };
  // Catch-all for anything else on the fake Supabase host. Registered first
  // because Playwright tries the most recently added route first.
  await page.route(`${SUPABASE}/**`, (route) => route.fulfill({ json: {} }));
  await page.route(`${SUPABASE}/auth/v1/otp**`, async (route: Route) => {
    calls.otp.push(route.request().postDataJSON());
    if (opts.otpNetworkError) {
      await route.abort('internetdisconnected');
      return;
    }
    const status = opts.otpStatus ?? 200;
    await route.fulfill(
      status === 200
        ? { json: {} }
        : { status, json: { code: status, error_code: 'x', msg: 'nope' } },
    );
  });
  await page.route(`${SUPABASE}/auth/v1/verify**`, async (route: Route) => {
    calls.verify.push(route.request().postDataJSON());
    await route.fulfill(
      opts.verifyOk === false
        ? { status: 403, json: { code: 403, error_code: 'otp_expired', msg: 'Token has expired or is invalid' } }
        : { json: sessionBody() },
    );
  });
  await page.route('**/api/me', (route) => route.fulfill({ json: { email: EMAIL, is_admin: false } }));
  await page.route('**/search**', (route) => route.fulfill({ json: { results: [], has_more: false } }));
  await page.route('**/people', (route) => route.fulfill({ json: [] }));
  return calls;
}

test.describe('email code sign-in', () => {
  test('sends a code for an existing account only, then signs in with it', async ({ page }) => {
    const calls = await mockBackend(page);
    await page.goto('/');

    await page.getByRole('textbox', { name: 'Or get a sign-in code by email' }).fill('  Tester@Example.com ');
    await page.getByRole('button', { name: 'Email me a code' }).click();

    await expect(page.getByText('we sent it a sign-in code')).toBeVisible();
    expect(calls.otp).toHaveLength(1);
    expect(calls.otp[0].email).toBe(EMAIL);
    // Never sign up new users from this form.
    expect(calls.otp[0].create_user).toBe(false);

    await page.getByRole('textbox', { name: 'Sign-in code', exact: true }).fill('123 456');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    // Login page is gone once the session lands.
    await expect(page.getByRole('button', { name: 'Email me a code' })).toHaveCount(0);
    expect(calls.verify).toHaveLength(1);
    expect(calls.verify[0]).toMatchObject({ email: EMAIL, token: '123456', type: 'email' });
  });

  test('does not reveal whether the address has an account', async ({ page }) => {
    // Supabase answers "Signups not allowed for otp" for unknown addresses.
    await mockBackend(page, { otpStatus: 422 });
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Or get a sign-in code by email' }).fill('stranger@example.com');
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await expect(page.getByText('we sent it a sign-in code')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('treats the resend limit (429) like any other answer', async ({ page }) => {
    // Only existing accounts can hit Supabase's per-user 60s resend limit, so
    // a distinct message would reveal that the account exists.
    await mockBackend(page, { otpStatus: 429 });
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Or get a sign-in code by email' }).fill(EMAIL);
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await expect(page.getByText('we sent it a sign-in code')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('rejects a wrong or expired code with a generic message', async ({ page }) => {
    await mockBackend(page, { verifyOk: false });
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Or get a sign-in code by email' }).fill(EMAIL);
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await page.getByRole('textbox', { name: 'Sign-in code', exact: true }).fill('000000');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('alert')).toHaveText('That code is wrong or has expired.');
    await expect(page.locator('body')).not.toContainText('Token has expired');
  });

  test('a failed email send (500) also goes to the code step', async ({ page }) => {
    // Supabase only tries to send for existing accounts, so a send failure
    // must look the same as success.
    await mockBackend(page, { otpStatus: 500 });
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Or get a sign-in code by email' }).fill(EMAIL);
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await expect(page.getByText('we sent it a sign-in code')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  });

  test('says so when Supabase cannot be reached', async ({ page }) => {
    await mockBackend(page, { otpNetworkError: true });
    await page.goto('/');
    await page.getByRole('textbox', { name: 'Or get a sign-in code by email' }).fill(EMAIL);
    await page.getByRole('button', { name: 'Email me a code' }).click();
    await expect(page.getByRole('alert')).toHaveText("Couldn't send a code right now. Try again.");
    await expect(page.getByRole('textbox', { name: 'Sign-in code', exact: true })).toHaveCount(0);
  });
});

test('an expired emailed link says it expired, not cancelled', async ({ page }) => {
  await mockBackend(page);
  await page.goto('/#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired');
  await expect(page.getByRole('alert')).toHaveText(/link has expired or was already used/);
  expect(page.url()).not.toContain('otp_expired');
});
