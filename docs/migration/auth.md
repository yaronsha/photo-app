# Auth: Cloudflare Access (current) and Supabase Auth (fallback) + JWT checks

Lock down the API and the web app to the family allowlist.

**Status:** Cloudflare Access support shipped; it takes over as soon as `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set. Until then the Supabase Google login below stays in force.

## Cloudflare Access (current)

Cloudflare Access (Zero Trust, free for up to 50 users) puts its own sign-in page in front of the whole Worker: **Google**, or a **one-time PIN** emailed by Cloudflare (no email provider to set up). Only emails on the Access policy get past it.

Both checks fail closed. The **Access policy** is the lock on *who*; the server check makes sure every request really came through that policy for this app. (If `ALLOWED_EMAILS` is left set, it is a second email lock.)

1. **Access policy.** Anyone not on the list is stopped on Cloudflare's page. Protect both the `workers.dev` address and Preview URLs. If Cloudflare makes previews a separate Access application with its own AUD tag, list both tags in `ACCESS_AUD` (comma-separated); otherwise previews get 401, which is safe but unusable. Check a preview URL once after setup.
2. **Server check.** The Worker (`worker/auth.ts`) and the API container (`app/api/auth.py`) verify the `Cf-Access-Jwt-Assertion` header on every request: RS256 against `https://<team>/cdn-cgi/access/certs`, audience = the app's AUD tag, issuer = `https://<team>`. The token must carry an `email`. Cloudflare only issues an Access application's token to emails that application's policy allows, so the Access policy is the list of who may sign in. **Every AUD in `ACCESS_AUD` must use that same policy** (a preview app with a looser policy would let its users into prod). `ALLOWED_EMAILS` is not set in prod since Access was turned on (PR 86), so the policy is the single list; if someone sets it again, it is enforced as a backstop. Supabase tokens are **not** accepted in this mode, and the `CF_Authorization` cookie alone isn't either, so switching Access off by mistake locks everyone out instead of opening the app. Service tokens (no `email`) are refused.

**One list.** Keep the allowed emails in a Zero Trust email list (Zero Trust → Reusable components → Lists, e.g. "Family"; paste or upload a CSV) and have the Worker's Access policy allow "Emails in list: Family". That list is the one place to view and edit who can sign in, with no deploy. Adding someone works at once. **Removing someone takes two steps:** take them off the list *and* revoke their session under Zero Trust → Access → Users, or they keep access until their session (up to a month) expires. `ALLOWED_EMAILS` was removed from `wrangler.jsonc` when `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` were added. Never point this Worker at a temporary looser policy (e.g. *Cloudflare account* or an *Email domain* rule) once `ALLOWED_EMAILS` is gone. `ADMIN_EMAILS` (who can hide photos) stays in `wrangler.jsonc`.

**Never open by mistake.** Only one of `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` set counts as misconfigured: every request gets 500 `auth misconfigured`, with no fallback to Supabase or to open. `REQUIRE_AUTH=true` (set in `wrangler.jsonc`) does the same when no provider is configured at all, so a deployed Worker can't run open. `/api/auth-mode` then says `misconfigured` and the app shows "Sign in again".

**Cross-site requests.** Under Access the browser's only credential is the `CF_Authorization` cookie. The Worker refuses POST/PUT/PATCH/DELETE whose `Origin` isn't this site (or, with no `Origin`, whose `Sec-Fetch-Site` is cross-site or same-site), so a page elsewhere can't hide photos through a signed-in visitor. Also set the cookie to SameSite=Lax in setup step 2.

The web app asks `GET /api/auth-mode` (answered by the Worker) which sign-in is in force. With `access` it shows no login screen of its own, takes the email and admin flag from `/api/me`, and "Sign out" goes to `/cdn-cgi/access/logout`. So switching modes needs no frontend rebuild.

### Setup (dashboard, once)

1. **Zero Trust → Settings → Authentication → Login methods:** make sure **One-time PIN** is there. Add **Google**: paste a Google OAuth client ID and secret (the existing Supabase client works); in Google Cloud Console add `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback` to its Authorized redirect URIs.
2. **Workers & Pages → photo-app → Access tab → Protect this Worker behind Access → All traffic.** This dialog lists policies, not lists, so first create a reusable Access policy "Family" under **Zero Trust → Access controls → Policies** (Action *Allow*, Include the "Family" email list), then select it under *Access policies* in this dialog. **Every Access application whose AUD goes into `ACCESS_AUD` (production and previews: previews run the same Worker against prod data) must Include only "Emails in list: Family"** — not *Everyone*, *Email domain*, *Login methods* or *Cloudflare account*. Replace any temporary policy before the AUD goes into `wrangler.jsonc`. Don't put full addresses into *Email domain* rules: those expect a domain. In the application: both login methods on; session duration e.g. 1 month. Under **Advanced settings → Cookie settings** set **SameSite = Lax** and turn on **HttpOnly** ([docs](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/)). Protect Preview URLs too.
3. Copy the application's **Audience (AUD) tag** (and the preview application's, if it has its own) and the **team domain** (`<team>.cloudflareaccess.com`, under Zero Trust → Settings) into `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN` in `wrangler.jsonc` vars, and deploy. From that deploy on, only Access sign-ins work.

To add someone: add their email to the "Family" list. To remove someone: take them off the list **and** revoke their session under Zero Trust → Access → Users (required; the list change alone doesn't end an open session).

### Test account for end-to-end checks

A Gmail plus-alias (e.g. `<you>+phototest@gmail.com`) on the "Family" list, never in `ADMIN_EMAILS`. Claude signs in with "One-time PIN" and reads the PIN from that alias. Remove the alias from the "Family" list to turn it off.

### Rollback

Copy the current "Family" list into `ALLOWED_EMAILS` (people may have been added only in Cloudflare), remove `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` (and the Worker's Access protection), and deploy: the Supabase login below comes back.

---

# Supabase Auth (Google OAuth) — fallback

Used only while `ACCESS_TEAM_DOMAIN`/`ACCESS_AUD` are unset.

## Model

- Supabase Auth issues JWTs after Google OAuth completes
- Frontend stores session via `@supabase/supabase-js` (Google provider, no magic links)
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
- `app/web/src/features/auth/LoginPage.tsx` — single "Sign in with Google" button calling `supabase.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: window.location.origin } })`.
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
- **Empty allowlist = deny all:** with auth enabled, an unset/empty `ALLOWED_EMAILS` fails closed (every request 403s) rather than admitting any signed-in Google account. Set `ALLOWED_EMAILS` whenever the Supabase login is enabled (not used under Cloudflare Access).
- **Local `/local/` mount:** unauthenticated by design (dev only). The conditional skip when auth is enabled (`SUPABASE_URL` or `SUPABASE_JWT_SECRET` set) prevents accidentally exposing it next to JWT-gated routes.
