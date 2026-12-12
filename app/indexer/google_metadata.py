"""
Indexer step: enrich photos from Google Takeout sidecar JSON files.

Reads data/sidecars/{photo_id}.json and populates:
  - taken_at        (photoTakenTime when EXIF has no date, or when Google's
                     date is more than a year older than EXIF: a scanned
                     print whose real year was typed into Google Photos.
                     See resolve_taken_at.)
  - taken_at_precision ("year" when only Google's year is trusted)
  - lat / lng       (geoData — supplements EXIF)
  - description     (user-written note from Google Photos)
  - google_people   (raw JSON of Google face tags)
  - photo_people    (mapped to person IDs via config google_name_aliases)
"""
import csv
import json
from datetime import datetime, timedelta, timezone, tzinfo
from pathlib import Path
from zoneinfo import ZoneInfo

from sqlalchemy import select, update

from ..config import get_settings
from ..db import Photo, get_session, init_schema
from ..db.upsert import upsert_person, upsert_photo_person
from ..storage import get_storage
from ..storage.base import KeyNotFound


# Google's date this much older than the EXIF date = the EXIF date is when an
# old print was scanned (Google PhotoScan, a phone photo of a print), and the
# family typed the real year into Google Photos. Only that year is kept.
SCAN_GAP = timedelta(days=365)
# Without EXIF, a Google date long before the upload is only treated as
# hand-typed (year-only) for photos older than this year; later ones are
# usually real digital photos uploaded late, with an exact date.
OLD_PHOTO_BEFORE_YEAR = 2000
YEAR = "year"

# Report labels: which rule changed a date.
RULE_EXIF_GAP = "exif_gap"
RULE_NO_EXIF_GAP = "no_exif_gap"
RULE_FOLLOW_YEAR = "follow_year"
RULE_FROM_GOOGLE = "from_google"


def _parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value)
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _ts_to_dt(value) -> datetime | None:
    try:
        return datetime.fromtimestamp(int(value), tz=timezone.utc)
    except (TypeError, ValueError, OverflowError, OSError):
        return None


def _timestamp(sidecar: dict, key: str) -> datetime | None:
    field = sidecar.get(key)
    return _ts_to_dt(field.get("timestamp")) if isinstance(field, dict) else None


def _local_year(dt: datetime, tz: tzinfo) -> int:
    return dt.astimezone(tz).year


def _year_only(year: int) -> str:
    return datetime(year, 1, 1, tzinfo=timezone.utc).isoformat()


def resolve_taken_at(
    taken_at: str | None,
    precision: str | None,
    sidecar: dict,
    tz: tzinfo = timezone.utc,
) -> tuple[str | None, str | None, str | None]:
    """Pick (taken_at, taken_at_precision, rule) from the current values + a sidecar.

    `rule` names why the date changed (None when it didn't). `tz` is the
    family's time zone; a hand-typed year is read there.

    - No Google date: keep what we have.
    - Already year-only (set from Google earlier): follow Google's year, which
      the family may have corrected since.
    - No date yet, or the date already is Google's: Google's date. Year-only
      when Google's year is before 2000 and more than a year before the upload
      (creationTime), i.e. an old photo whose year was typed by hand.
    - EXIF date present: keep it, unless Google's date is more than a year
      older; then it's a scanned print and only Google's year is real.
    """
    google = _timestamp(sidecar, "photoTakenTime")
    if google is None:
        return taken_at, precision, None
    year = _local_year(google, tz)
    if precision == YEAR:
        new = _year_only(year)
        return new, YEAR, (RULE_FOLLOW_YEAR if new != taken_at else None)

    current = _parse_iso(taken_at)
    if current is None or abs(current - google) < timedelta(seconds=1):
        created = _timestamp(sidecar, "creationTime")
        if (
            created is not None
            and created - google > SCAN_GAP
            and year < OLD_PHOTO_BEFORE_YEAR
        ):
            return _year_only(year), YEAR, RULE_NO_EXIF_GAP
        if current is None:
            return google.isoformat(), None, RULE_FROM_GOOGLE
        return taken_at, precision, None
    if current - google > SCAN_GAP:
        return _year_only(year), YEAR, RULE_EXIF_GAP
    return taken_at, precision, None


def _year_of(value: str | None) -> str | None:
    return value[:4] if value else None


def run_google_metadata(
    reindex: bool = False, dry_run: bool = False, report: Path | None = None
) -> int:
    """Enrich photos from their sidecars.

    dry_run: compute and report date changes only; write nothing to the DB.
    report: CSV of every taken_at change (id, filename, old, new, precision).
    """
    settings = get_settings()
    storage = get_storage()
    tz = ZoneInfo(settings.family_timezone)
    # Creates missing tables and, on old SQLite DBs, adds missing columns
    # (taken_at_precision is read below). Postgres is migrated by Alembic.
    init_schema()

    aliases: dict[str, str] = {
        k.lower(): v
        for k, v in getattr(settings, "google_name_aliases", {}).items()
    }

    with get_session() as session:
        # Seed people table from config (idempotent)
        for person in settings.people:
            upsert_person(
                session, id=person.id, name=person.name, family_id=person.family_id
            )

        stmt = select(
            Photo.id,
            Photo.original_filename,
            Photo.taken_at,
            Photo.taken_at_precision,
            Photo.lat,
            Photo.lng,
        )
        if not reindex:
            stmt = stmt.where(Photo.google_metadata_indexed_at.is_(None))
        rows = session.execute(stmt).all()

        enriched = skipped = no_sidecar = 0
        changes: list[tuple[str, str, str | None, str | None, str | None, str]] = []
        now = datetime.now(timezone.utc).isoformat()

        for photo_id, filename, taken_at, precision, lat, lng in rows:
            sidecar_key = f"sidecars/{photo_id}.json"

            if not storage.exists(sidecar_key):
                no_sidecar += 1
                if dry_run:
                    continue
                session.execute(
                    update(Photo)
                    .where(Photo.id == photo_id)
                    .values(google_metadata_indexed_at=now)
                )
                continue

            try:
                data = json.loads(storage.read_bytes(sidecar_key).decode("utf-8"))
                if not isinstance(data, dict):
                    raise ValueError("sidecar is not a JSON object")
            except KeyNotFound:
                # exists() said yes; gone now — treat as no_sidecar.
                no_sidecar += 1
                if dry_run:
                    continue
                session.execute(
                    update(Photo)
                    .where(Photo.id == photo_id)
                    .values(google_metadata_indexed_at=now)
                )
                continue
            except (ValueError, RecursionError) as exc:  # JSONDecodeError is a ValueError
                print(f"  google_metadata bad json {photo_id}: {exc}")
                skipped += 1
                continue
            except Exception as exc:
                print(
                    f"  google_metadata TRANSIENT read error {photo_id}: "
                    f"{type(exc).__name__}: {exc}"
                )
                skipped += 1
                continue

            new_taken_at, new_precision, rule = resolve_taken_at(taken_at, precision, data, tz)
            if rule is not None:
                changes.append((photo_id, filename, taken_at, new_taken_at, new_precision, rule))
            if dry_run:
                enriched += 1
                continue

            # lat/lng: sidecar supplements EXIF
            new_lat = lat
            new_lng = lng
            geo = data.get("geoData")
            if not isinstance(geo, dict):
                geo = {}
            if geo.get("latitude") and not new_lat:
                new_lat = geo["latitude"]
            if geo.get("longitude") and not new_lng:
                new_lng = geo["longitude"]

            description = data.get("description") or None
            google_people_raw = data.get("people")
            if not isinstance(google_people_raw, list):
                google_people_raw = None

            values: dict = {}
            if _year_of(new_taken_at) != _year_of(taken_at):
                # The vector index keeps the year for its pre-filter; send
                # the photo back through embed so that year is refreshed.
                values["embed_schema_version"] = None
            session.execute(
                update(Photo)
                .where(Photo.id == photo_id)
                .values(
                    **values,
                    taken_at=new_taken_at,
                    taken_at_precision=new_precision,
                    lat=new_lat,
                    lng=new_lng,
                    description=description,
                    google_people=google_people_raw if google_people_raw else None,
                    google_metadata_indexed_at=now,
                )
            )

            # Populate photo_people from Google face tags
            if google_people_raw and aliases:
                for entry in google_people_raw:
                    if not isinstance(entry, dict):
                        continue
                    raw_name = (entry.get("name") or "").strip().lower()
                    person_id = aliases.get(raw_name)
                    if not person_id:
                        continue
                    upsert_photo_person(
                        session, photo_id=photo_id, person_id=person_id
                    )

            enriched += 1

        if dry_run:
            # Nothing may be written; the people seeding above is idempotent
            # but still a write, so undo the whole transaction.
            session.rollback()

    by_rule: dict[str, int] = {}
    for c in changes:
        by_rule[c[5]] = by_rule.get(c[5], 0) + 1
    print(
        f"google_metadata{' [DRY RUN]' if dry_run else ''}: {enriched} enriched, "
        f"{no_sidecar} no sidecar, {skipped} errors, "
        f"{len(changes)} dates changed {by_rule}"
    )
    for photo_id, filename, old, new, prec, rule in changes[:20]:
        print(f"  {photo_id} {filename}: {old} -> {new}{' (year)' if prec else ''} [{rule}]")
    if report is not None:
        report.parent.mkdir(parents=True, exist_ok=True)
        with open(report, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["photo_id", "original_filename", "old_taken_at", "new_taken_at", "precision", "rule"])
            w.writerows(changes)
        print(f"  report: {report}")
    return enriched
