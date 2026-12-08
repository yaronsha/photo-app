# API Reference

FastAPI app: `app/api/main.py`. Run via `uv run uvicorn app.api.main:app --reload --port 8000`.

Schema initialized on startup. Thumbnail cache dir created on startup.

## Where each endpoint runs (JavaScript port in progress)

The API is moving from the Python container into the Cloudflare Worker, one group of endpoints at a time. Endpoints marked **Worker** below are answered by `worker/api.ts` (SQL in `worker/queries.ts` and `worker/search.ts`) when the Worker has a `HYPERDRIVE` binding; without one they still go to the container. Responses and error bodies (`{"detail": "..."}`) are the same on both paths, except 422 validation errors (an out-of-range `limit`/`offset`; non-integer spellings go to the container), where the Worker's `detail` is a plain message instead of FastAPI's list of error objects, pinned by a shared golden file (`tests/fixtures/worker_parity/`, checked by `tests/test_worker_parity.py` and `worker/queries.pg.test.ts`).

`/search` on the Worker embeds the query with OpenAI (the Worker's `OPENAI_API_KEY` secret, base64 float32 like the Python SDK) and runs the same pgvector SQL, so scores match. It goes to the container when the key isn't set, when the OpenAI call or the database fails, for `date_to=9999-12-31` (Python overflows on the day after), and for parameter spellings only Python parses (`date_from=20190701`, week dates, `include_docs` words other than pydantic's, `limit`/`offset` like `5.0` or `+5`). The model is `embed_model` from `config.json`, the same one the indexer uses.

- Worker responses carry `X-Api-Backend: worker`.
- A request with `X-Api-Backend: container` skips the Worker path (side-by-side checks).
- A database error on the Worker path is logged and the request is retried on the container.

| Endpoint | Served by |
|---|---|
| `GET /search`, `GET /people`, `GET /api/albums`, `GET /api/albums/{id}`, `GET /api/albums/{id}/photos`, `GET /photo/{id}/info`, `GET /photo/{id}`, `POST /photo/{id}/hide`, `POST /photo/{id}/unhide` | **Worker** |
| `GET /api/me`, `POST /auth/exchange` | **Worker** (from the verified token, no database) |
| `GET /thumb/{id}` | Worker (R2 + edge cache; on an R2 miss it makes the thumb with the Images binding). Container only when that fails (no `IMAGES` binding, an original over 20 MB, a format Images can't read) |

## Endpoints

### `GET /`
Serves `app/web/index.html` (single-page UI).

### `GET /static/*`
Serves `app/web/` (CSS, JS).

### `GET /people`
List all known people from `config.json`.

**Response:**
```json
[
  {"id": "yaron", "name": "Yaron Shapira"},
  {"id": "noa",   "name": "Noa Shapira"}
]
```

### `GET /search`
Hybrid semantic + filter search.

**Query params:**

| Param | Type | Default | Notes |
|---|---|---|---|
| `q` | string | _none_ | Natural language query. If empty/missing, falls back to browse mode (filter-only) |
| `limit` | int | `50` | Range 1-200 |
| `offset` | int | `0` | Skip this many results. Use with `has_more` for "Load more" pagination |
| `date_from` | ISO date `YYYY-MM-DD` | _none_ | Inclusive |
| `date_to` | ISO date `YYYY-MM-DD` | _none_ | Inclusive (server adds 1 day for half-open compare) |
| `person_id` | string (repeatable) | _none_ | Multiple `?person_id=yaron&person_id=noa` |
| `people_mode` | `any` \| `all` | `any` | `all` = photos containing every listed person |
| `include_docs` | bool | `false` | When false, excludes `content_type IN ('document','other')` |
| `album_id` | string | _none_ | Only photos in this album. Counts as a filter, so it works alone (browse the album). With `q`, ranking is done inside the album, with no 200-result cap. Album-scoped results keep undated photos and documents |
| `hidden` | `exclude` \| `only` | `exclude` | `exclude` leaves out admin-hidden photos (for everyone, admins included). `only` = admin "Hidden" view: just hidden photos, including documents and undated ones, and works with no other filter. Non-admins get 403 for `only` |

**Behavior:**
- Empty query + no filters → returns `[]`
- Empty query + filters → browse mode (SQLite only, ordered by `taken_at DESC`)
- Non-empty query → vector search (overfetch 4× then filter, preserve chroma rank)

**Response:**
```json
{
  "results": [
    {
      "id": "abc123def456...",
      "caption": "Family gathered on a beach at sunset.",
      "taken_at": "2018-07-12T19:32:15+00:00",
      "thumb_url": "/thumb/abc123def456",
      "score": 0.78,
      "location_name": "Tel Aviv-Yafo, IL",
      "tags": ["beach", "sunset", "group"],
      "people": [{"id": "yaron", "name": "Yaron Shapira"}],
      "activities": ["walking"],
      "content_type": "photo",
      "subject_type": "group",
      "primary_focus": "people",
      "indoor_outdoor": "outdoor",
      "setting_type": "beach",
      "sharpness": "sharp",
      "face_clarity_score": 4,
      "hidden": false
    }
  ],
  "has_more": false
}
```

`score` is `1.0 - cosine_distance` for vector search; `0.0` for browse mode.

`has_more` is `true` when more results exist beyond the current `offset + limit` window. Use with `offset` to implement "Load more" pagination.

### `GET /api/albums`
Albums with at least one non-hidden photo, newest last photo first.

```json
[{"id": "gp_…", "title": "Peru", "photo_count": 783,
  "start": "2019-05-07T09:12:00", "end": "2019-05-30T18:01:00",
  "album_date": "2019-06-01T…", "access": "protected", "source": "google_takeout",
  "kind": "own", "cover_ids": ["…", "…", "…"]}]
```

`start`/`end` = taken_at of the first and last photo. `kind`: `own`, `google` (made by Google Photos) or `people` (see ARCHITECTURE.md). `cover_ids` = up to 3 first photos.

### `GET /api/albums/{album_id}`
One album (same fields minus `cover_ids`) plus `days: [{date, count}]` (by taken date) and `people: [{id, name, count}]` (top 8). 404 if unknown or with no visible photos.

### `GET /api/albums/{album_id}/photos`
The album's non-hidden photos, oldest first (undated last), in the `/search` result shape: `{"results": [...], "has_more": bool}`. Params: `day` (exactly `YYYY-MM-DD`, one day only; 400 otherwise), `limit` (1-200, default 100), `offset`.

### `GET /thumb/{photo_id}`
Returns the 400×400 JPEG thumbnail bytes for `photo_id` (16 hex chars), cached at `thumbs/{photo_id}.jpg` in the storage backend. EXIF orientation is baked in at generation time (`ImageOps.exif_transpose`).

**In production this endpoint is served by the Cloudflare Worker isolate, not the container** (see issue #51 / `worker/thumb.ts`):

- The Worker verifies auth (JWT + email allowlist, ported from `app/api/auth.py`) on **every** request, then checks the edge cache (`caches.default`), then reads the object from the `R2_THUMBS` binding.
- A hit returns the JPEG bytes directly with `Content-Type: image/jpeg` and `Cache-Control: public, max-age=31536000, immutable` (safe because `photo_id` is a content hash, so a key never maps to different bytes). Responses are stored at the edge via `ctx.waitUntil(caches.default.put(...))`, so repeat/cross-user requests are served from cache.
- If the object isn't in R2 yet (thumb not pre-generated by `--step thumb`), the Worker makes it (`worker/thumbgen.ts`): same visibility rules as the container (unknown or hidden-to-non-admin → 404 `Photo not found`), the original is read from R2 and resized by the `IMAGES` (Cloudflare Images) binding to fit 400×400 (never upscaled), JPEG quality 85, EXIF orientation applied. It's stored at `thumbs/{photo_id}.jpg` (the next request edge-caches it from R2). After the write the Worker checks `hidden_at` again: if a hide landed meanwhile, it deletes the stored thumb. A hidden photo opened by an admin is returned with `Cache-Control: private, no-store` and never stored. If the Worker can't make it (no `IMAGES` or `HYPERDRIVE` binding, a non-image such as a video, an original over the binding's 20 MB input limit, a format Images can't read, a database error, or a request with `X-Api-Backend: container`), the Worker **falls through to the container** `/thumb/{photo_id}` endpoint below. The 302 from that path is not cached.

The container endpoint (`app/api/main.py`) is now only the fall-through for those failures. It returns a **302 redirect** to a short-TTL presigned URL: with `STORAGE_BACKEND=r2` the redirect points to R2 directly; with `STORAGE_BACKEND=local` it points to `/local/<key>` served as static files. (When auth is disabled or running purely against the container, this is also the path you get.)

### `GET /photo/{photo_id}`
The original file. **Worker:** streamed from the R2 binding (Content-Type from R2 metadata only when it is `image/*` or `video/*` and not SVG, else from the extension; `X-Content-Type-Options: nosniff`; `Range` and `If-None-Match` (304) supported; ids must be 16 hex characters, else 404; `Cache-Control: private, max-age=3600`, or `private, no-store` for a hidden photo an admin opens). **Container (local dev / fallback):** a **302 redirect** to a 1-hour presigned URL. 404 `Photo not found` for an unknown id or a hidden photo and a non-admin; 404 `Photo bytes not found` when the object is missing.

**Storage-key guard:** `storage_path` must start with `photos/` and contain no `..` segments. Otherwise 403.

### `GET /api/auth-mode`

Answered by the Worker (no container). `{"mode": "access" | "supabase" | "none" | "misconfigured"}`: which sign-in the server enforces, so the web app knows whether to show its own login screen. No auth needed (under Cloudflare Access it is behind Access like everything else). Not served by FastAPI in local dev; the web app then falls back to its Supabase/none behavior.

### `GET /api/me`
Returns the authenticated caller's identity (email, sub, whether auth is enforced, whether they're an admin). Useful for frontend sanity check. The UI uses `is_admin` to show hide controls; the server re-checks on every admin call.

```json
{"email": "user@example.com", "sub": "...", "auth_enabled": true, "is_admin": false}
```

### `POST /photo/{photo_id}/hide` and `POST /photo/{photo_id}/unhide`
**Admin only** (`require_admin`: email in `ADMIN_EMAILS`, else 403). Hides a photo from every non-admin, or makes it visible again. On the Worker, the admin check and the 16-hex id check run before any database connection opens. Idempotent. Sets `photos.hidden_at` / `hidden_by` (cleared on unhide). Returns `{"id": "...", "hidden": true}`. 404 if the photo doesn't exist.

For non-admins a hidden photo behaves as if it didn't exist: it's left out of `/search`, and `/photo/{id}/info`, `/photo/{id}` and the container `/thumb/{id}` return 404. Thumbnails: the Worker's `/thumb/*` fast path serves straight from R2 + edge cache without a DB check, so hiding also deletes `thumbs/{id}.jpg` from storage, and the Worker purges its edge-cache entry after a successful hide (`setHidden` in `worker/photos.ts`; `handleHide` in `worker/thumb.ts` on the container fallback). `hidden_at` keeps Python's `isoformat()` shape (`2026-12-07T22:25:40.123000+00:00`), and a second hide keeps the first `hidden_at` / `hidden_by`. Later requests fall through to the container, which 404s for non-admins. For admins the container returns a hidden photo's thumb bytes directly (`Cache-Control: private, no-store`) and never stores it. Unhide needs nothing: the next request regenerates the thumb. Remaining gap: other edge locations and browsers that already cached the thumb (1-year immutable) keep it until their cache expires. The same goes for originals: a browser that opened one in the hour before the hide keeps it until its `max-age=3600` runs out.

### `POST /auth/exchange`
Fallback for cookie-based `<img>` auth (the default flow uses signed-URL redirects and doesn't need this). Validates the bearer in `Authorization: Bearer <jwt>` and returns `{"ok": true, "email": "..."}`. Frontend would set `sb_jwt` httpOnly cookie via this endpoint if it needed cookie-carrying `<img>` requests.

### `GET /photo/{photo_id}/info`
Full metadata for one photo. Returns everything in `photos` row plus joined `people`.

**Response fields:**
```
id, caption, taken_at, location_name, description, tags, activities,
people: [{id, name}], content_type, subject_type, primary_focus,
indoor_outdoor, setting_type, sharpness, face_clarity_score, hidden,
albums: [{id, title}]   (only albums that have a visible photo)
```

404 for non-admins when the photo is hidden.

## Error Responses

| Status | When |
|---|---|
| 302 | Photo/thumb endpoints — redirect to presigned storage URL |
| 400 | Invalid `date_from`/`date_to` format, invalid `people_mode`, or malformed `/thumb/{id}` (not 16 hex chars) |
| 401 | Missing / invalid / expired JWT (when auth enabled) |
| 403 | Allowlisted-email check failed, or path-traversal attempted on `/photo` or `/thumb`, or bad cron secret |
| 404 | Photo ID not in DB, or file missing on disk |

## Adding a New Endpoint

1. Add function in `app/api/main.py` with `@app.get(...)` / `@app.post(...)`
2. If photo file access — use `_resolve_photo_path()` to enforce traversal guard
3. If DB read — use `get_conn()` and close after; `row_to_dict()` to serialize JSON columns
4. Update this doc

## Auth

**Cloudflare Access mode** (`ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` set): Access signs people in (Google or emailed one-time PIN) in front of the whole site. Every data endpoint then requires a valid `Cf-Access-Jwt-Assertion` header (RS256, this app's AUD, this team's issuer) that carries an `email`. The Access policy is the allowlist; `ALLOWED_EMAILS` is enforced too only if it is set. Supabase tokens are refused in this mode. With only one of the two Access values set, or `REQUIRE_AUTH=true` and no provider, every request gets 500 `auth misconfigured`. The Worker refuses state-changing requests (POST/PUT/PATCH/DELETE) from another origin with 403.

Otherwise, JWT verification via Supabase Auth (Google OAuth). All data endpoints (`/people`, `/search`, `/api/albums*`, `/photo/*`, `/thumb/*`, `/api/me`, `/auth/exchange`) require `Authorization: Bearer <jwt>` or an `sb_jwt` cookie.

Tokens are verified by algorithm: **ES256/RS256** (current Supabase default) against the project's JWKS public keys, derived from `SUPABASE_URL`; **HS256** (legacy) against the `SUPABASE_JWT_SECRET` shared secret. Only configured trust material is honored, so the two paths can't be confused.

Auth is **opt-in**: with neither `SUPABASE_URL` (JWKS) nor `SUPABASE_JWT_SECRET` (HS256) set, `require_auth` is a no-op — preserves local-dev rollback path. Setting either + `ALLOWED_EMAILS` flips enforcement on.

Admin endpoints (hide/unhide, `hidden=only`) additionally require the email to be in `ADMIN_EMAILS`. Empty `ADMIN_EMAILS` = nobody is admin. With auth disabled (local dev) everyone is admin.

Cron endpoints (`/api/index-batch`, phase 4) use `require_cron` instead — `Authorization: Bearer <CRON_SECRET>` or `X-Cron-Secret` header.

See [docs/migration/auth.md](migration/auth.md) for the full design.

## CORS

None configured — assumes same-origin frontend (Vercel static + functions). Add `CORSMiddleware` if API is split to a different domain.
