# Indexing Pipeline

CLI entry: `uv run photos-index --step <step> [--limit N] [--reindex]`
Implementation: `app/indexer/cli.py`

## Pipeline Steps

Each step is independent and idempotent. Track progress via `*_indexed_at` columns.

```
0. merge            → storage(photos/{year}/...) + storage(sidecars/{id}.json) (auto-runs scan + thumb after)
0b. albums          → Takeout album folders (dirs or .zip) → SQLite (albums, photo_albums)
0c. sidecars        → Takeout sidecars (dirs or .zip) → storage(sidecars/{id}.json) for photos already in the DB
1. scan             → EXIF → SQLite
2. google_metadata  → storage(sidecars/{id}.json) → SQLite
3. location         → reverse_geocoder (offline) → SQLite (location_name)
4. pre_caption      → scan + google_metadata + location (convenience)
5. caption          → Vision LLM + location hint → SQLite (caption, attributes)
6. embed            → caption text → ChromaDB / pgvector
7. thumb            → 400×400 JPEG → storage(thumbs/{id}.jpg)
8. faces            → face_recognition → SQLite (Phase 2 — not built)
9. scores           → LLM/model → SQLite (Phase 3 — not built)
all                 → 1+2+3+5+6+7
```

All filesystem-touching steps (`merge`, `scan`, `google_metadata`, `caption`, `thumb`) go through the `app/storage/` abstraction. The active backend is selected by `STORAGE_BACKEND=local|r2`. Keys are written into `Photo.storage_path` as backend-agnostic strings (`photos/{year}/{filename}`), resolved by the backend at read time.

## Step Detail

### 0. merge — `app/indexer/merge.py`

Merge one or more Google Takeout folders into `photos/`.

```bash
uv run photos-index --step merge \
  --folders ~/Downloads/Takeout/Google\ Photos ~/Downloads/Takeout\ 2/Google\ Photos
```

- Accepted exts: `.jpg .jpeg .png .heic` (no video/gif yet)
- HEIC decoding: `app/indexer/__init__.py` registers the `pillow-heif` opener for every step, so `scan`, `thumb` and `caption` each read HEIC when run on their own
- Dedupe by `sha256(file_bytes)[:16]` against existing DB rows + within run
- Organize destination by year (from sidecar `photoTakenTime` or "Photos from YYYY" folder)
- Sidecars copied to `data/sidecars/{photo_id}.json`
- `--dry-run` previews without copying
- Auto-runs `scan` after on success, then `thumb` for the photos it just merged, so new photos never wait for on-demand thumbnails

### 0b. albums — `app/indexer/albums.py`

Recover Google Photos album membership, which `merge` drops when it flattens Takeout into year folders. Re-reads the original Takeout exports: unzipped folders or the Takeout `.zip` / `.tgz` files (streamed, never extracted). Other file types are an error.

```bash
uv run photos-index --step albums --dry-run --folders ~/Downloads/takeout-*.zip
uv run photos-index --step albums --folders ~/Downloads/takeout-*.zip
```

- Album folder = the parent folder of a photo, unless it is a year folder (`Photos from YYYY`) or the `Takeout` / `Google Photos` root
- One `albums` row per folder name, id `gp_` + `sha256(folder_name)[:16]`, so the same album split across zips or exports is one row
- The album metadata file is found by content (a JSON object with `title` and no `photoTakenTime`), so localized names like `Metadaten.json` work. Year folders are only recognized in English; a year-like folder without metadata gets a warning
- macOS artifacts (`._*`, `__MACOSX/`) are skipped
- Album fields from the folder's `metadata.json`: `title` (falls back to folder name), `album_date`, `access`, `description`; the raw file is kept in `google_metadata` (enrichments, shared-album comments)
- Photos are matched to the DB by `sha256(file_bytes)[:16]`, the same id as merge/scan. Only photos already in `photos` are linked; others are counted as "not in DB" (usually an export that was never merged). It never creates `photos` rows or copies files
- An album with no linked photos in the DB (missing export, or videos only) is not saved, and this step's album rows (`source = google_takeout`) left with no linked photos are removed (a dry run reports how many). Re-run after merging a missing export to add those albums
- Videos are counted but not linked (the DB holds images only)
- Idempotent: albums upsert, links insert-or-ignore (chunks of 500). A run that doesn't see an album's metadata file keeps the stored title/date/metadata. Two sources giving one folder name different metadata print a warning. Duplicate-titled albums ("Name(1)") and Google auto albums ("Spotlight on …") are kept as they are
- One short transaction per album
- Not part of `--step all` (needs `--folders`)

### 0c. sidecars — `app/indexer/sidecars.py`

Re-loads Google's per-photo sidecar JSON from Takeout for photos already in the DB. Use it when `merge` missed sidecars, or after dates were edited in Google Photos, then run `google_metadata --reindex`.

```bash
uv run photos-index --step sidecars --dry-run --folders ~/Downloads/takeout-*.zip
uv run photos-index --step sidecars --folders ~/Downloads/takeout-*.zip
uv run photos-index --step google_metadata --reindex --dry-run --report /tmp/date-changes.csv
uv run photos-index --step google_metadata --reindex
uv run photos-index --step embed          # refresh the vector year of changed photos
```

- Takes folders, `.zip` or `.tgz` (streamed). The zip parts of one export (`takeout-<ts>-001.zip`, `-002.zip`, …) are pooled by path, since Takeout splits one folder across zips. Separate exports (and every folder) are matched on their own, because Google numbers duplicates per export; for a photo in several exports the one listed last wins (list exports oldest first)
- Matching (`match_sidecar`, also used by `merge`): the exact names, then the duplicate counter (`7(1).jpg` → `7.jpg.supplemental-metadata(1).json`), then an `-edited` copy's original, then names Google cut to its 51-character limit (longest prefix wins; never matches across a different counter). A sidecar is used only when its `title` fits the photo name; without a title, only full-name matches count (`accept_match`)
- Only per-photo sidecars (JSON with `photoTakenTime`) are used. Writes only when the stored copy is missing or different; reports new / updated / unchanged and how many stored Google dates changed
- Never creates photo rows. Not part of `--step all` (needs `--folders`)

### 1. scan — `app/indexer/scan.py`

Walk `photos_dir`, extract EXIF (`DateTimeOriginal`, GPS), upsert into `photos` table, stamp `scan_indexed_at`.

- Photo ID = `sha256(file_bytes)[:16]` — content hash, survives moves/renames
- Path collision (same path, different content) → delete old row, insert new
- Skip if `scan_indexed_at IS NOT NULL` unless `--reindex`

### 2. google_metadata — `app/indexer/google_metadata.py`

Read `data/sidecars/{photo_id}.json`. Populate:
- `taken_at` / `taken_at_precision` from `photoTakenTime` (`resolve_taken_at`):
  - no EXIF date → Google's date; year-only when that year is before 2000 and more than a year before the upload (`creationTime`), i.e. an old photo whose year was typed by hand. Later digital photos uploaded late keep their exact date
  - the year is read in `family_timezone` (config), since Google stores a hand-typed local date as UTC
  - EXIF date present → kept, unless Google's date is more than a year older: an old print scanned with PhotoScan or a phone, whose real year the family typed into Google Photos. Then only Google's year is kept
  - year-only dates are stored as Jan 1 of that year with `taken_at_precision = 'year'`, and follow later corrections of the year in Google
  - when the year changes, `embed_schema_version` is cleared so the next `embed` run refreshes the vector year
  - `--dry-run` reports date changes per rule (`exif_gap`, `no_exif_gap`, `follow_year`, `from_google`) without writing; `--report PATH` writes them all to a CSV with the rule
  - malformed sidecars (not an object, odd date fields) are skipped and counted as errors
- `lat` / `lng` from `geoData` if EXIF GPS empty
- `description` (user note)
- `google_people` (raw JSON)
- `photo_people` rows via `google_name_aliases` map (case-insensitive, Hebrew supported)

Photos without sidecar → still stamp `google_metadata_indexed_at` (skip work next run).

People rows seeded from `config.json` first (idempotent upsert).

### 3. location — `app/indexer/location.py`

Batch reverse geocode `lat`/`lng` → `"city, country_code"`. Offline via `reverse_geocoder` (GeoNames). Run after `google_metadata` so sidecar GPS is available.

### 4. pre_caption

Convenience: `scan` + `google_metadata` + `location` in one. Use before `caption`.

### 5. caption — `app/indexer/caption.py`

Async with `Semaphore(CONCURRENCY=6)`. OpenAI structured output via JSON Schema (`PHOTO_ATTRIBUTES_SCHEMA`).

Resizes image to `MAX_SIDE=512` JPEG before sending (OpenAI cost reduction).

Populates: `caption`, `tags`, `activities`, `content_type`, `subject_type`, `primary_focus`, `indoor_outdoor`, `setting_type`, `sharpness`, `face_clarity_score`, `color_mode`, `photo_source`, `estimated_decade`, `caption_schema_version`, `caption_indexed_at`.

Old-photo fields (schema v5): `color_mode` (`color` / `black_and_white` / `sepia_toned` / `unclear`; faded colour prints count as colour), `photo_source` (`digital` / `print_reproduction` = photo or scan of a physical print / `unclear`) and `estimated_decade` (the model's guess, rounded down to the decade, NULL when no clues). The caption sentence also says "black-and-white" / "old photo" when it applies, so text search finds them.

`--ids-file PATH` limits the run to the photo ids listed in the file (one per line), e.g. a test set; `--limit` and the skip predicate still apply.

v5 is on hold for the full library: routine runs only re-caption rows below `RECAPTION_BELOW_VERSION` (4), so v4 captions stay until that constant is raised. An `--ids-file` run re-captions its listed photos up to v5 and defaults `--limit` to the list's length.

Default `--limit 50`. Re-process when `caption_indexed_at IS NULL` OR `caption_schema_version < CAPTION_SCHEMA_VERSION` — bump the constant in `caption.py` to force re-run after prompt/schema change.

Location hint passed to model: `location_name` if present, else `lat,lng`.

Prompt rules: caption = one sentence, no names. Tags ≤ 8. Activities = verbs only, empty if posed. Conservative — prefer "unclear"/"other" over guessing.

### 6. embed — `app/indexer/embed.py`

Sync, sequential. Embeds `caption + " " + " ".join(activities)` so activity vocabulary participates in semantic space.

Skips rows where `content_type IN ('document', 'other')` — keeps semantic space clean.

ChromaDB upsert with `metadata={"year": int_or_0}`.

`assert_embed_model` records embed model name in collection metadata on first use; mismatch raises — refuse mixed-model corpus. Reset by deleting `data/chroma/`.

Commits SQLite per-row (`vector_indexed_at = now`) — short transaction → caption process can interleave without locking.

### 7. thumb — `app/indexer/thumb.py`

Pre-generate `thumbs/{photo_id}.jpg` (400×400 JPEG, quality 85) for every indexed, non-hidden photo and write through the storage backend. The API `/thumb/` endpoint has a fallback that generates on demand (2 at a time), but this step warms the cache so the first user request never pays the decode + resize cost. Album pages with many missing thumbs are slow on first visit without it.

- Skip if `storage.exists("thumbs/{id}.jpg")` unless `--reindex`
- Hidden photos (`hidden_at` set) are skipped: the Worker serves `thumbs/` from R2 without a DB check, so a stored thumb would leak a hidden photo
- `merge` runs this step for the photos it just merged
- `--workers N` (default 4) decodes in parallel threads; progress prints every 500 photos
- JPEG decodes at reduced scale (`draft`), like the API's on-demand path
- Each run first deletes any stored thumbs of hidden photos (best-effort, logged), and re-checks `hidden_at` after each write, deleting the thumb if the photo was hidden mid-run
- **Backfilling prod: you must use the prod `DATABASE_URL` together with `STORAGE_BACKEND=r2`.** A local or stale DB is missing prod's hidden flags, and hidden photos would get public thumbs. The step refuses to run with `r2` + SQLite
- Source bytes read via `storage.read_bytes(photo.storage_path)` — works for both local and R2 backends
- Decode errors → permanent skip; storage write errors → counted as transient (re-run to retry)

### 8. faces _(Phase 2 — not built)_

See [FACE_RECOGNITION.md](../FACE_RECOGNITION.md).

### 9. scores _(Phase 3 — not built)_

`happiness_score`, `aesthetic_score`. Stored in SQLite columns, not ChromaDB.

## Idempotency

Every step skips already-indexed rows by checking `*_indexed_at` columns. `--reindex` forces re-process.

Test: running `--step all` twice should make 0 API calls on second run.

## Schema Versioning

Pattern in `caption.py`:
```python
CAPTION_SCHEMA_VERSION = 2  # bump when prompt/schema/output structure changes
```

Re-run logic re-processes rows where `caption_schema_version < CAPTION_SCHEMA_VERSION`. Lets prompt updates ship without `--reindex` everything else.

Use the same pattern when adding versioned output to other steps.

## Concurrency Notes

- caption: async w/ `Semaphore(6)` — OpenAI API parallelism
- embed: sync, sequential — keeps SQLite transactions short, releases lock per row
- Both can run interleaved if both are short-tx
- See [app/indexer/CLAUDE.md](../app/indexer/CLAUDE.md) for full lock-contention rules

## Common Tasks

**Re-run captions with new prompt:**
```bash
# 1. Update prompt or schema in app/indexer/caption.py + bump CAPTION_SCHEMA_VERSION
# 2. Test small batch
uv run photos-index --step caption --reindex --limit 50
# 3. Run full set (omit --limit)
uv run photos-index --step caption --reindex
# 4. Re-embed updated captions
uv run photos-index --step embed --reindex
```

**Add a new person:**
1. Add to `config.json` people list
2. Add Google name alias(es) to `google_name_aliases`
3. `uv run photos-index --step google_metadata --reindex`
4. (Phase 2) Add anchors + `--step faces --reindex`

**Bring a fresh copy of photos into the system:**
```bash
uv run photos-index --step merge --folders /path/to/new/Takeout
# scan auto-runs
uv run photos-index --step pre_caption    # google_metadata + location
uv run photos-index --step caption --limit 50
uv run photos-index --step embed
```

## Idempotency Guarantees Reference

| Step | Skip condition | Forced by |
|---|---|---|
| merge | `id` already in DB or seen this run | (no force flag — re-run merges new files only) |
| albums | none, always re-reads the given Takeout; upserts albums, ignores existing links | (re-run) |
| sidecars | none, always re-reads the given Takeout; writes only missing or changed sidecars | (re-run) |
| scan | `scan_indexed_at IS NOT NULL` | `--reindex` |
| google_metadata | `google_metadata_indexed_at IS NOT NULL` | `--reindex` |
| location | `location_name IS NOT NULL` (and GPS present) | `--reindex` |
| caption | `caption_indexed_at NOT NULL AND caption_schema_version >= N` | `--reindex` or schema bump |
| embed | `vector_indexed_at IS NOT NULL` | `--reindex` |
| thumb | `storage.exists("thumbs/{id}.jpg")` | `--reindex` |
