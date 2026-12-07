# Auth: Supabase Auth (Google OAuth + email code) + JWT Middleware

Phase 3. Lock down API + frontend to family allowlist via Google sign-in or an emailed one-time code.

**Status:** ✅ shipped. Implementation in `app/api/auth.py`, `app/web/src/lib/{supabase,session}.ts`, `app/web/src/features/auth/LoginPage.tsx`.

## Model

- Supabase Auth issues JWTs after Google OAuth completes
- Frontend stores session via `@supabase/supabase-js`. Two ways in: Google, or a one-time code sent by email (see [Email code sign-in](#email-code-sign-in)). Both end in the same Supabase JWT, so the backend checks are identical.
- API endpoints (JSON) auth via `Authorization: Bearer <jwt>` header
- **Image endpoints (`/photo/{id}`, `/thumb/{id}`)** use **signed-URL redirect**: handler verifies JWT, then returns 302 to a short-TTL presigned R2 URL. `<img src="/photo/{id}">` follows the redirect transparently — no cookie needed, R2 keys stay hidden, function thread isn't tied up streaming bytes.
- A `POST /auth/exchange` endpoint exists as a fallback for cookie-based `<img>` auth (`require_auth` already accepts an `sb_jwt` cookie) but is not used by the default flow.
- FastAPI dependency verifies the token signature, then checks the `email` claim against `ALLOWED_EMAILS`. Verification picks the path by the token's `alg`: **ES256/RS256** (current Supabase default) against JWKS public keys fetched from `SUPABASE_URL`; **HS256** (legacy projects) against the `SUPABASE_JWT_SECRET` shared secret. Only configured trust material is honored.
- Cron endpoints exempt from JWT auth; gated by shared `CRON_SECRET`

## Opt-in by env var (rollback invariant)

Auth is **off by default**. If neither `SUPABASE_URL` (JWKS/asymmetric) nor `SUPABASE_JWT_SECRET` (HS256) is set, `require_auth` is a no-op and every endpoint is open — preserving the local-dev rollback path documented in [README.md](README.md). Setting either flips enforcement on. Same applies to `CRON_SECRET` for `require_cron`.

This means: existing local CLI + uvicorn workflow continues to work with zero config changes. Vercel deploy sets the env vars → enforcement on.

## Supabase setup

1. Dashboard → Authentication → Providers → enable **Google**, paste Google OAuth client id/secret from Google Cloud Console (Authorized redirect URI: `https://<ref>.supabase.co/auth/v1/callback`)
2. Authentication → URL Configuration → site URL = production Vercel URL; add `http://localhost:5173` to redirect allowlist for dev
3. Settings → API → copy:
   - `Project URL` → `SUPABASE_URL` (backend) / `VITE_SUPABASE_URL` (frontend)
   - `anon public key` → `VITE_SUPABASE_ANON_KEY` (frontend)
   - `SUPABASE_URL` is all the backend needs to verify current ES256/RS256 tokens (JWKS is fetched from it). Only set `SUPABASE_JWT_SECRET` (Settings → API → JWT Settings) if your project still signs with the **legacy HS256 secret**.
4. Env: `ALLOWED_EMAILS=mom@x.com,dad@x.com,...` (comma-separated, server-side allowlist)

Server-side allowlist matters even if you restrict Google sign-in by Workspace domain — Supabase issues tokens for any Google user that signs in successfully, so the email-claim check is the actual gate.

## Email code sign-in

The login page also offers "Email me a code" (`app/web/src/features/auth/EmailCodeSignIn.tsx`). It uses Supabase's passwordless email OTP: `signInWithOtp({ email, options: { shouldCreateUser: false } })`, then `verifyOtp({ email, token, type: 'email' })`.

- **No sign-ups from this form.** `shouldCreateUser: false` means the form only sends codes to users that already exist in Supabase Auth. Create the user first (Dashboard → Authentication → Users → Add user, auto-confirm). This is a client-side option: anyone holding the public anon key can still create Supabase users by calling the Auth API directly. That's harmless because `ALLOWED_EMAILS` decides access, not user existence. Keep **Confirm email** on (Authentication → Sign In / Providers → Email), so nobody can register a password account under an allowlisted address that hasn't signed in yet.
- **Allowlist still gates.** The email must also be in `ALLOWED_EMAILS`, exactly like a Google user. Don't add test accounts to `ADMIN_EMAILS`.
- **The form doesn't reveal which addresses have accounts.** It moves to the same code step whatever Supabase answers, including "no such user", the 60-second resend limit (a 429 only existing accounts can hit) and a failed email send. Only a failure to reach Supabase at all gets its own message. A bad code shows one generic message. This is about the UI only: someone calling `/auth/v1/otp` directly can still tell accounts apart from Supabase's responses.
- **Expired links.** An expired or used emailed link comes back as `access_denied` + `otp_expired`; the login page says the link expired instead of "Sign-in was cancelled."
- **Code vs link.** Supabase's default "Magic link" email contains a link, not a code. Add `{{ .Token }}` to the *Magic link or OTP* template (Dashboard → Authentication → Emails) and remove the link to get a 6-digit code. Clicking the link also signs in, because supabase-js reads the session from the URL on load, so the feature works before the template is changed. Note: free projects created after 3 June 2026 can't edit templates on the default email sender; custom SMTP removes that limit.
- **Email delivery limits.** Supabase's built-in sender only delivers to members of the Supabase organization's team and about 2 emails per hour. To send codes to anyone else (a test inbox, family members), set up custom SMTP (Dashboard → Authentication → Emails → SMTP settings). A code can be requested once per 60 seconds per user and is valid for 1 hour by default.

Docs: [Passwordless email sign-in](https://supabase.com/docs/guides/auth/passwordless-login/auth-email-otp), [Custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp).

### Test account for end-to-end checks

A dedicated test user lets Claude (or any automated check) sign in to production and test real flows without anyone's Google account:

1. Pick a test address whose mail Claude can read, and set up delivery to it (custom SMTP, or make it a Supabase team member).
2. Create that user in Supabase Auth and add the address to `ALLOWED_EMAILS` (not `ADMIN_EMAILS`).
3. To sign in: open the site, enter the test address under "Email me a code", read the code from the test inbox, enter it.

Remove the address from `ALLOWED_EMAILS` to turn the test account off instantly.

## Backend

### Dep

```toml
"pyjwt[crypto]>=2.9",
```

(Already in `pyproject.toml`.) No `supabase-py` SDK needed — we only verify, not call the API.

### Middleware — `app/api/auth.py`

Two FastAPI dependencies:

- `require_auth(request) -> dict` — verifies the JWT and returns claims, raising 401/403 on rejection. Bearer can come from the `Authorization` header OR the `sb_jwt` cookie. Bypassed when auth is disabled (neither `SUPABASE_URL` nor `SUPABASE_JWT_SECRET` set).
- `require_cron(request) -> None` — verifies `Authorization: Bearer <CRON_SECRET>` or `X-Cron-Secret`. Bypassed when `CRON_SECRET` unset. Uses `hmac.compare_digest` for constant-time comparison.

JWT verify is ~ms — no caching. Caching introduces a revoked-token-stays-valid window.

### Wiring

In `app/api/main.py` every data endpoint takes `_user=Depends(require_auth)`:

```python
@app.get("/people")
def people_endpoint(_user=Depends(require_auth)): ...

@app.get("/search")
def search_endpoint(..., _user=Depends(require_auth)): ...

@app.get("/photo/{photo_id}")
def photo(photo_id: str, _user=Depends(require_auth)): ...
```

Image endpoints (`/photo/{id}`, `/thumb/{id}`) return 302:

```python
@app.get("/photo/{photo_id}")
def photo(photo_id: str, _user=Depends(require_auth)):
    ...
    url = storage.presign_get(key, expires=3600)
    return RedirectResponse(url, status_code=302)
```

`Storage.presign_get(key, expires)` is implemented for both `LocalStorage` (returns `/local/{key}`) and `R2Storage` (calls `client.generate_presigned_url`).

For local dev with `STORAGE_BACKEND=local` we mount `/local/` as `StaticFiles(directory=data_dir)`. **Skipped when `SUPABASE_JWT_SECRET` is set** — `/local/` is unauthenticated by design, so we refuse to expose it alongside JWT-gated endpoints (use R2 in prod).

### Cron endpoints

`require_cron` is exported from `app/api/main` for phase 4 (compute refactor) to attach to `/api/index-batch`. Vercel Cron sends `Authorization: Bearer <CRON_SECRET>` automatically. Manual / GitHub Actions triggers can use `X-Cron-Secret`.

Do **not** rely on `User-Agent: vercel-cron/1.0` or `X-Vercel-Cron` — both can be spoofed by anyone hitting the public URL.

## Frontend

### Dep

```json
"@supabase/supabase-js": "^2.45"
```

### Files

- `app/web/src/lib/supabase.ts` — creates the client iff `VITE_SUPABASE_URL` + `VITE_SUPABASE_ANON_KEY` are set. Exports `supabase` (or `null`) and `isAuthEnabled`. Mirrors the backend's opt-in model.
- `app/web/src/lib/session.ts` — `useSession()` hook returns `{ session, loading }`. Subscribes to `onAuthStateChange`.
- `app/web/src/features/auth/EmailCodeSignIn.tsx` — email one-time-code form (see above).
- `app/web/src/features/auth/LoginPage.tsx` — "Sign in with Google" button, with `<EmailCodeSignIn/>` below it. The button calls `supabase.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: window.location.origin } })`.
- `app/web/src/App.tsx` — gates routes: if `isAuthEnabled && !session` → `<LoginPage/>`, else app.
- `app/web/src/api/client.ts` — `apiFetch` reads the active session and injects `Authorization: Bearer <access_token>` on every JSON request.

Env vars (Vite requires `VITE_` prefix): `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`.

`<img>` tags use `/photo/{id}` and `/thumb/{id}` — those issue a 302 redirect to a presigned URL, so no Authorization header is needed on the browser's redirect-following request.

## Verification

```bash
# 1. Unauthenticated rejected (with SUPABASE_JWT_SECRET set)
curl -i http://localhost:8000/search
# expect 401

# 2. Bad token rejected
curl -i -H "Authorization: Bearer junk" http://localhost:8000/search
# expect 401

# 3. Non-allowlisted email rejected
# manually craft JWT with non-allowed email
# expect 403

# 4. Valid Google OAuth flow
# - load frontend, click "Sign in with Google"
# - Google consent → redirect back, session set
# - /search returns results
# - <img> loads via /photo/{id} → 302 → R2

# 5. Cron header
curl -X POST -H "X-Cron-Secret: $CRON_SECRET" \
  "http://localhost:8000/api/index-batch?step=caption&limit=2"
# expect 200 (once phase 4 ships /api/index-batch)
curl -X POST "http://localhost:8000/api/index-batch"
# expect 403
```

Automated coverage: `tests/test_auth.py` (token rejection paths, allowlist, cookie auth, 302 redirect on photo/thumb, cron secret accept/reject).

## Critical files

- `app/api/auth.py` (new)
- `app/api/main.py` (added `Depends(require_auth)`; switched `/photo` + `/thumb` to 302 presign redirect; mounted `/local/` in dev)
- `app/web/src/lib/supabase.ts`, `app/web/src/lib/session.ts` (new)
- `app/web/src/features/auth/LoginPage.tsx` (new)
- `app/web/src/api/client.ts` (bearer injection)
- `pyproject.toml` (+`pyjwt[crypto]`)
- `app/web/package.json` (+`@supabase/supabase-js`)
- `tests/test_auth.py` (new)

## Risks

- **JWKS vs HS256 secret:** default path is asymmetric (ES256/RS256) — the backend holds only public keys, nothing to leak. If you fall back to HS256, `SUPABASE_JWT_SECRET` is a shared secret: anyone holding it can mint tokens, so treat it as a production secret and rotate via the dashboard if leaked. Prefer the JWKS path.
- **Cookie + CORS:** Vercel same-origin = fine. If the frontend ever moves to a separate domain, set `SameSite=None; Secure` + `Access-Control-Allow-Credentials`.
- **Allowlist drift:** `ALLOWED_EMAILS` env list = manual. Adding a person = redeploy. Future: move to Postgres table.
- **Empty allowlist = deny all:** with auth enabled, an unset/empty `ALLOWED_EMAILS` fails closed (every request 403s) rather than admitting any signed-in Google account. Set `ALLOWED_EMAILS` whenever auth is enabled.
- **Local `/local/` mount:** unauthenticated by design (dev only). The conditional skip when auth is enabled (`SUPABASE_URL` or `SUPABASE_JWT_SECRET` set) prevents accidentally exposing it next to JWT-gated routes.
