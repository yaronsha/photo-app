# Architecture

## Production (Cloudflare, Dec 2026)

```
browser ──► Cloudflare Access (sign-in) ──► Worker (worker/*.ts, TypeScript)
                                              ├─ static web app (assets)
                                              ├─ API: search, albums, photos, hide, me
                                              ├─ /thumb: R2 + edge cache, Images binding on a miss
                                              ├─► Hyperdrive ──► Supabase Postgres + pgvector
                                              ├─► R2 (originals photos/, thumbs/)
                                              └─► OpenAI (query embedding)
indexer (Python, run locally) ──► Supabase + R2 + OpenAI (captions, embeddings)
```

The whole API runs in the Worker; there is no backend server. The Python
FastAPI app below is the local-dev server and the reference the Worker is
parity-tested against ([API.md](API.md#where-the-api-runs)). Indexing, faces
and Alembic migrations stay in Python.

## Layers (Python app, local dev)

```
┌─────────────────────────────────────────────────────┐
│  Frontend (vanilla HTML/JS/CSS)                     │
│  app/web/ — search box, grid, lightbox              │
└──────────────────────┬──────────────────────────────┘
                       │ fetch /search, /thumb, /photo, /people
┌──────────────────────▼──────────────────────────────┐
│  FastAPI (app/api/main.py)                          │
│  endpoints + thumbnail cache + path traversal guard │
└──────────┬─────────────────────────────┬────────────┘
           │                             │
┌──────────▼──────────┐         ┌────────▼────────┐
│  Search             │         │  Indexer        │
│  app/search/query   │         │  app/indexer/   │
│  vector + filters   │         │  pipeline steps │
└──┬───────────────┬──┘         └──┬─────────┬────┘
   │               │               │         │
   │ query embed   │ join          │ writes  │ writes
   ▼               ▼               ▼         ▼
┌──────────┐   ┌────────┐     ┌────────┐  ┌──────────┐
│ ChromaDB │   │ SQLite │     │ SQLite │  │ ChromaDB │
│ vectors  │   │ meta   │     │ meta   │  │ vectors  │
└──────────┘   └────────┘     └────────┘  └──────────┘
```

## Stack

| Layer | Tech |
|---|---|
| Backend | Python 3.11+ · FastAPI · uvicorn |
| Metadata DB | SQLite via SQLAlchemy 2.0 ORM (WAL mode, foreign keys ON) — `DATABASE_URL` env can swap in Postgres later |
| Vector DB | ChromaDB (PersistentClient, cosine space) |
| Vision LLM | OpenAI `gpt-6-luna` (config: `caption_model`, `caption_reasoning_effort`) |
| Embeddings | OpenAI `text-embedding-3-small` (config: `embed_model`) |
| Reverse geocode | `reverse_geocoder` (offline GeoNames) |
| EXIF | `exifread` + `pillow-heif` for HEIC |
| Face recognition _(Phase 2)_ | `face_recognition` (dlib) |
| Frontend | Vanilla HTML / CSS / JS — no framework |
| Env | `uv` + `pyproject.toml` |

## Decoupling Rules

1. **Search vs display** — `search()` returns `SearchResult[]`. Frontend chooses gallery / slideshow / lightbox.
2. **Search vs indexing** — search reads only what indexer wrote. New game = new query, not new index.
3. **Vector DB vs SQLite** — ChromaDB does semantic similarity only. Filter/sort/join in SQLite. Joined on `photo_id`.
4. **Provider abstraction** — caption + embed go through `app/indexer/providers/`. OpenAI is current sole impl; interface preserved so Anthropic etc. can be added.

## Data Storage

### `data/` layout (gitignored)
```
data/
├── photos.db         SQLite (metadata, faces, scores)
├── chroma/           ChromaDB persistent folder
├── sidecars/         {photo_id}.json from Google Takeout
├── thumbs/           generated 400x400 JPEG thumbnails
└── anchors/          (Phase 2) face anchor photos per person
```

### `photos/` layout
Merged from Google Takeouts — organized by year subfolder:
```
photos/
├── 2010/
├── 2024/
└── unknown/          no date metadata
```

## SQLite Schema

ORM models live in `app/db/orm.py`; `Base.metadata.create_all` (called via `init_schema`) initializes the schema on app startup. The `JSONString` `TypeDecorator` round-trips list/dict columns (`tags`, `activities`, `google_people`, `face_bbox`) as JSON-encoded TEXT.

```sql
photos (
    id                          PK — sha256(file_bytes)[:16] (content hash)
    storage_path                UNIQUE — backend-agnostic key, e.g. "photos/2018/img.jpg"
    original_filename
    taken_at                    TIMESTAMP — EXIF or sidecar photoTakenTime (Jan 1 when year-only)
    taken_at_precision          NULL = exact, 'year' = only the year is known (scanned old print)
    location_name               "city, country_code" from reverse_geocoder
    lat, lng                    REAL
    caption                     TEXT — vision LLM output
    tags                        JSON array
    activities                  JSON array — visible verbs (dancing, eating)
    content_type                'photo' | 'document' | 'other'
    subject_type                portrait/group/landscape/food/...
    primary_focus               people/place/object/activity/unclear
    indoor_outdoor              indoor/outdoor/mixed/unclear
    setting_type                domestic_interior/restaurant/beach/...
    sharpness                   sharp/slightly_blurry/very_blurry
    face_clarity_score          INT 1-5 or NULL
    color_mode                  color | black_and_white | sepia_toned | unclear (caption v5)
    photo_source                digital | print_reproduction | unclear (caption v5)
    estimated_decade            INT decade, e.g. 1960, or NULL (caption v5)
    caption_schema_version      INT — bump to trigger re-caption
    happiness_score             REAL — Phase 3
    aesthetic_score             REAL — Phase 3
    description                 TEXT — user note from Google Photos
    google_people               JSON — raw Google face tags
    scan_indexed_at
    google_metadata_indexed_at
    caption_indexed_at
    vector_indexed_at
    face_indexed_at             — Phase 2
    hidden_at                   TIMESTAMP — admin hid it from the web UI (NULL = visible)
    hidden_by                   email of the admin who hid it
)

people (
    id          PK
    name
    family_id
)

photo_people (
    photo_id    FK photos
    person_id   FK people
    face_bbox   JSON [x,y,w,h] — Phase 2
    confidence  REAL — Phase 2 (NULL for Google-tagged)
    PK (photo_id, person_id)
)

albums (                        — Google Photos albums from Takeout (--step albums)
    id              PK "gp_" + sha256(folder_name)[:16]
    folder_name     UNIQUE, Takeout album folder name
    title           from metadata.json (falls back to folder_name)
    description
    album_date      ISO, from metadata.json date
    access          e.g. "protected"
    source          "google_takeout"
    google_metadata JSON — raw album metadata.json
    indexed_at
)

photo_albums (
    photo_id    FK photos (CASCADE)
    album_id    FK albums (CASCADE)
    PK (photo_id, album_id)
)
```

Indexes: `taken_at`, `photo_people.person_id`, `photo_albums.album_id`, `content_type`, `subject_type`, `setting_type`.

## ChromaDB

- Collection name: `photos`
- Distance: cosine
- Embeddings = `caption + " " + " ".join(activities)`
- Metadata stored: `{"year": int}` only (sentinel `0` when `taken_at` NULL)
- Collection metadata records `embed_model` — mismatch raises on next embed run
- Always `upsert()`, never `add()`

## Search Flow

```
query → embed → chroma.query(top N=overfetch) → SQLite IN (...ids)
                                              + filter (date, person, content_type)
                                              → preserve chroma rank order
                                              → SearchResult[]
```

Browse mode (no query, only filters): straight SQLite `ORDER BY taken_at DESC`.

Hidden photos (`hidden_at IS NOT NULL`, set by admins from the web UI) are always excluded from both paths, except in the admin-only `hidden=only` view.

Detail in `app/search/query.py`. People filter supports `any` (default) and `all` modes.

Album filter (`album_id`): browse adds `photo_id IN photo_albums`. With a query, the album's photo ids are passed to the vector backend as a candidate list (`query(..., photo_ids=...)`: Chroma `ids=`, pgvector `WHERE photo_id IN`), so ranking happens inside the album instead of hoping the global top-N overfetch hits it. pgvector ranks those rows exactly (a `MATERIALIZED` CTE), because the HNSW index scan only yields the global top `ef_search` rows before the `IN` filter. Album-scoped results have no 200-candidate cap and keep the album's undated photos and documents, so they match the album page. This is the one allowed exception to "filtering = SQLite" (see CLAUDE.md).

Album pages read through `app/search/albums.py` (list, one album with days and people, photos in taken order, a photo's albums). Albums count only non-hidden photos. Each album gets a `kind` for grouping in the UI: `google` (Google's own titles: "Spotlight on…", "Trip to…", "Weekend in…", or exactly two single names "A & B"), `people` (no year in the title and photos spanning more than 3 years, e.g. one person's album), else `own`.

## Frontend

React 18 + TypeScript + Vite + Tailwind, "Gallery Pro" design tokens (Inter, indigo `#2E3A59`, achromatic neutrals). Routes: `/` gallery (`?album=<id>` sets the album filter), `/albums` album list, `/albums/:albumId` album page, `/games` placeholder. Photo detail = overlay modal (no client URL).

- `app/web/src/layout/` — `SideNav`, `TopBar`, `MobileBottomNav`
- `app/web/src/features/gallery/` — `GalleryPage`, `PeopleFilter`, `DateRangeChip`, `DateRangePopover`, `AlbumFilter`, `PhotoGrid`, `Pagination`
- `app/web/src/features/albums/` — `AlbumsPage`, `AlbumPage`
- `app/web/src/features/detail/` — `PhotoDetailModal`, `PhotoSidebar`, `MobilePhotoSheet`, `PhotoLabels`, `PhotoAlbums` ("In albums" chips)
- `app/web/src/api/` — typed client + `@tanstack/react-query` hooks (`useInfiniteQuery` for paginated `/search`)
- Date picker = `react-day-picker` v9 in `@floating-ui/react` popover behind a chip

FastAPI mounts `app/web/dist/` at `/static/` and returns `dist/index.html` for `/`, `/games`, `/albums` and `/albums/{id}`. Album API routes live under `/api/albums` so they don't collide with the `/albums` page in the Worker's SPA routing. Dev: Vite on :5173 proxies `/people /search /thumb /photo` to FastAPI on :8000.

## Forkable Design

Each family = own `data/` + `config.json`. App code shared. No cross-family entanglement.

To fork:
1. Clone repo
2. New `config.json` (family_name, people, aliases)
3. New `data/` (created on first run)
4. Drop the family's photos under `data/photos/` (or set `STORAGE_BACKEND=r2` and point R2 env vars at the family's bucket)
