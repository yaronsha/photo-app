"""Pre-generate thumbnails for indexed photos and store via storage backend."""
import io
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Iterable

from PIL import Image, ImageOps
from sqlalchemy import select

from ..db import Photo, get_engine, get_session
from ..storage import get_storage
from ..storage.r2 import R2Storage
from ..storage.base import KeyNotFound

THUMB_SIZE = (400, 400)
THUMB_QUALITY = 85
DEFAULT_WORKERS = 4
PROGRESS_EVERY = 500
ID_CHUNK = 500


def _make_thumb(src_bytes: bytes) -> bytes:
    img = Image.open(io.BytesIO(src_bytes))
    # JPEG: decode straight at a reduced scale (>= 800px, so the final resize
    # keeps detail), far less memory and CPU than all 12+ MP. Same as the
    # API's on-demand path. A no-op for other formats.
    img.draft(None, (THUMB_SIZE[0] * 2, THUMB_SIZE[1] * 2))
    img = ImageOps.exif_transpose(img)
    img.thumbnail(THUMB_SIZE)
    img = img.convert("RGB")
    out = io.BytesIO()
    img.save(out, "JPEG", quality=THUMB_QUALITY)
    return out.getvalue()


def _check_db_matches_storage(storage) -> None:
    """Refuse R2 + a local SQLite DB: hidden flags live in the prod DB, so a
    local DB would let this step upload thumbs of hidden photos to prod."""
    if isinstance(storage, R2Storage) and get_engine().dialect.name == "sqlite":
        raise RuntimeError(
            "thumb: STORAGE_BACKEND=r2 needs the prod DATABASE_URL. A local SQLite DB "
            "doesn't have prod's hidden flags, so hidden photos would get public thumbs."
        )


def _is_hidden(photo_id: str) -> bool:
    with get_session() as session:
        hidden_at = session.execute(
            select(Photo.hidden_at).where(Photo.id == photo_id)
        ).scalar_one_or_none()
    return hidden_at is not None


def _sweep_hidden(storage, photo_ids: Iterable[str] | None) -> int:
    """Delete stored thumbs of hidden photos (hidden before hide deleted
    thumbs, a failed best-effort delete, or an older run of this step).
    Best-effort: errors are logged and the run goes on."""
    stmt = select(Photo.id).where(Photo.hidden_at.is_not(None))
    with get_session() as session:
        hidden = [row.id for row in session.execute(stmt)]
    if photo_ids is not None:
        wanted = set(photo_ids)
        hidden = [pid for pid in hidden if pid in wanted]
    removed = 0
    for pid in hidden:
        key = f"thumbs/{pid}.jpg"
        try:
            if storage.exists(key):
                storage.delete(key)
                removed += 1
        except Exception as e:
            print(f"  hidden-thumb delete failed {pid}: {type(e).__name__}: {e}")
    if removed:
        print(f"thumb: removed {removed} stored thumbs of hidden photos")
    return removed


def _select_rows(photo_ids: Iterable[str] | None, limit: int | None) -> list:
    # Hidden photos never get a stored thumb: the Worker serves thumbs/
    # straight from R2 to any allowed user, without a DB check.
    base = select(Photo.id, Photo.storage_path).where(
        Photo.scan_indexed_at.is_not(None), Photo.hidden_at.is_(None)
    )
    with get_session() as session:
        if photo_ids is None:
            stmt = base.order_by(Photo.id)
            if limit is not None and limit > 0:
                stmt = stmt.limit(limit)
            return session.execute(stmt).all()
        ids = list(dict.fromkeys(photo_ids))
        rows = []
        for i in range(0, len(ids), ID_CHUNK):
            rows.extend(session.execute(base.where(Photo.id.in_(ids[i:i + ID_CHUNK]))).all())
        if limit is not None and limit > 0:
            rows = rows[:limit]
        return rows


def run_thumb(
    reindex: bool = False,
    limit: int | None = None,
    photo_ids: Iterable[str] | None = None,
    workers: int = DEFAULT_WORKERS,
) -> int:
    """Make thumbs/{id}.jpg for visible indexed photos (only ``photo_ids``
    when given). Skips existing thumbs unless ``reindex``. Returns how many
    were generated."""
    storage = get_storage()
    _check_db_matches_storage(storage)
    if photo_ids is not None:
        photo_ids = list(photo_ids)
    _sweep_hidden(storage, photo_ids)
    rows = _select_rows(photo_ids, limit)
    total = len(rows)
    workers = max(1, workers)
    print(f"thumb: {total} photos to check, {workers} workers")

    counts = {"generated": 0, "cached": 0, "skipped": 0, "transient": 0}
    lock = threading.Lock()
    started = time.monotonic()

    def _tally(kind: str) -> None:
        with lock:
            counts[kind] += 1
            done = sum(counts.values())
            if done % PROGRESS_EVERY == 0 or done == total:
                elapsed = time.monotonic() - started
                print(
                    f"  thumb progress: {done}/{total} "
                    f"({counts['generated']} generated, {counts['cached']} cached, "
                    f"{counts['skipped']} skipped, {counts['transient']} transient) "
                    f"{elapsed:.0f}s",
                    flush=True,
                )

    def _one(row) -> None:
        thumb_key = f"thumbs/{row.id}.jpg"
        try:
            if not reindex and storage.exists(thumb_key):
                return _tally("cached")
            src_bytes = storage.read_bytes(row.storage_path)
        except KeyNotFound:
            print(f"  missing: {row.storage_path} — skip")
            return _tally("skipped")
        except Exception as e:
            print(f"  TRANSIENT read error {row.id}: {type(e).__name__}: {e}")
            return _tally("transient")

        # Decode + thumbnail (deterministic on the bytes — permanent skip on failure).
        try:
            thumb_bytes = _make_thumb(src_bytes)
        except Exception as e:
            print(f"  decode error {row.id}: {type(e).__name__}: {e}")
            return _tally("skipped")

        # Write (storage-side — transient).
        try:
            storage.write_bytes(thumb_key, thumb_bytes, "image/jpeg")
        except Exception as e:
            print(f"  TRANSIENT write error {row.id}: {type(e).__name__}: {e}")
            return _tally("transient")

        # The photo may have been hidden after it was selected. If the hide's
        # thumb delete ran before this write, remove the thumb here; a write
        # before the hide is removed by the hide itself.
        try:
            if _is_hidden(row.id):
                storage.delete(thumb_key)
                print(f"  hidden during run {row.id}: thumb removed")
                return _tally("skipped")
        except Exception as e:
            print(f"  TRANSIENT hidden re-check failed {row.id}: {type(e).__name__}: {e}")
            try:
                storage.delete(thumb_key)
            except Exception:
                pass
            return _tally("transient")
        _tally("generated")

    if workers == 1:
        for row in rows:
            _one(row)
    else:
        with ThreadPoolExecutor(max_workers=workers) as pool:
            # list() so an unexpected exception in a worker surfaces here.
            list(pool.map(_one, rows))

    print(
        f"thumb: {counts['generated']} generated, {counts['cached']} cached, "
        f"{counts['skipped']} skipped, {counts['transient']} transient (re-run to retry)"
    )
    return counts["generated"]
