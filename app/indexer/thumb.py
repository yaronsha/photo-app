"""Pre-generate thumbnails for indexed photos and store via storage backend."""
import io
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Iterable

from PIL import Image, ImageOps
from sqlalchemy import select

from ..db import Photo, get_session
from ..storage import get_storage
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
