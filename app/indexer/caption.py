import asyncio
from datetime import datetime, timezone

from sqlalchemy import or_, select, update

from ..db import Photo, get_session
from ..storage import get_storage
from ..storage.base import KeyNotFound
from .providers import get_caption_provider

DEFAULT_LIMIT = 50
CONCURRENCY = 5
# Version stamped on rows this code captions (v5: old-photo fields).
CAPTION_SCHEMA_VERSION = 5
# Routine runs only re-caption rows below this version. v5 is on hold for the
# full library until the targeted test is reviewed (Yaron, Dec 2026): raise
# this to CAPTION_SCHEMA_VERSION once he approves re-captioning everything.
# Runs given photo_ids re-caption anything below CAPTION_SCHEMA_VERSION.
RECAPTION_BELOW_VERSION = 4


def _decade(year) -> int | None:
    """1964 -> 1960. The model is asked for a decade but may give a year."""
    if not isinstance(year, int) or isinstance(year, bool):
        return None
    return year - year % 10


def run_caption(
    limit: int = DEFAULT_LIMIT, reindex: bool = False, photo_ids: list[str] | None = None
) -> int:
    """Caption up to `limit` photos that need it.

    photo_ids: only consider these photos (e.g. a hand-picked test set); they
    are re-captioned when below CAPTION_SCHEMA_VERSION. `limit` still applies.
    """
    return asyncio.run(_run_caption_async(limit=limit, reindex=reindex, photo_ids=photo_ids))


async def _run_caption_async(limit: int, reindex: bool, photo_ids: list[str] | None = None) -> int:
    provider = get_caption_provider()
    storage = get_storage()

    with get_session() as session:
        stmt = select(
            Photo.id, Photo.storage_path, Photo.lat, Photo.lng, Photo.location_name
        ).where(Photo.scan_indexed_at.is_not(None))
        if photo_ids is not None:
            stmt = stmt.where(Photo.id.in_(photo_ids))
        below = CAPTION_SCHEMA_VERSION if photo_ids is not None else RECAPTION_BELOW_VERSION
        if not reindex:
            stmt = stmt.where(
                or_(
                    Photo.caption_indexed_at.is_(None),
                    Photo.caption_schema_version.is_(None),
                    Photo.caption_schema_version < below,
                )
            )
        stmt = stmt.limit(limit)
        rows = session.execute(stmt).all()

    if photo_ids is not None:
        print(f"caption: {len(rows)} of {len(photo_ids)} listed ids selected (missing, already v{CAPTION_SCHEMA_VERSION} or over the limit are left out)")

    print(f"caption: processing {len(rows)} photos (concurrency={CONCURRENCY})")
    semaphore = asyncio.Semaphore(CONCURRENCY)
    captioned = 0
    skipped = 0
    transient_errors = 0

    async def process(row):
        nonlocal captioned, skipped, transient_errors

        try:
            image_data = storage.read_bytes(row.storage_path)
        except KeyNotFound:
            print(f"  missing: {row.storage_path} — skip")
            skipped += 1
            return
        except Exception as e:
            # Transient (network / 5xx) — log loud, do not stamp
            # caption_indexed_at, so next run retries.
            print(f"  TRANSIENT read error {row.id}: {type(e).__name__}: {e}")
            transient_errors += 1
            return

        location_hint = row.location_name or (
            f"{row.lat:.4f},{row.lng:.4f}" if row.lat and row.lng else None
        )

        async with semaphore:
            try:
                result = await provider.caption(image_data, location_hint=location_hint)
            except Exception as e:
                print(f"  error captioning {row.id}: {e}")
                skipped += 1
                return

        now = datetime.now(timezone.utc).isoformat()
        # Per-task session: each writer has its own short transaction.
        # Concurrent writers serialize via SQLite's busy timeout (engine timeout=30).
        with get_session() as task_session:
            task_session.execute(
                update(Photo)
                .where(Photo.id == row.id)
                .values(
                    caption=result["caption"],
                    tags=result["tags"],
                    activities=result["activities"],
                    content_type=result["content_type"],
                    subject_type=result["subject_type"],
                    primary_focus=result["primary_focus"],
                    indoor_outdoor=result["indoor_outdoor"],
                    setting_type=result["setting_type"],
                    sharpness=result["sharpness"],
                    face_clarity_score=result["face_clarity_score"],
                    color_mode=result.get("color_mode"),
                    photo_source=result.get("photo_source"),
                    estimated_decade=_decade(result.get("estimated_decade")),
                    caption_indexed_at=now,
                    caption_schema_version=CAPTION_SCHEMA_VERSION,
                )
            )
        captioned += 1

    await asyncio.gather(*[process(row) for row in rows])

    print(
        f"caption: {captioned} captioned, {skipped} skipped, "
        f"{transient_errors} transient (re-run to retry)"
    )
    return captioned
