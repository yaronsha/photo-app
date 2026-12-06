"""
Indexer step: recover Google Photos album membership from Takeout.

`merge` flattens Takeout into year folders and drops which albums a photo
was in. This step re-reads the original Takeout exports (unzipped folders
or the `.zip` files straight from Takeout, streamed, never extracted) and:

  - upserts one `albums` row per album folder (title, date, access, and the
    raw `metadata.json` in `google_metadata`)
  - links photos already in the DB to their albums via `photo_albums`,
    matching on photo_id = sha256(file bytes)[:16], the same id merge/scan use

It never copies photos or creates `photos` rows. Album photos not in the DB
are counted and reported (usually: that export was never merged). An album
with no photos in the DB is not saved, and album rows left with no linked
photos are removed, so the albums table only holds albums you can open.

A media file is in an album when its parent folder is not a year folder
("Photos from YYYY") and not the Takeout / Google Photos root (the folder
right under "Takeout", whatever its localized name). The album metadata file
is found by content (a JSON object with "title" and no "photoTakenTime"), so
localized names like "Metadaten.json" work too. Year folders are only
recognized in English; a year-like folder without album metadata gets a
warning instead of being silently treated as an album.
"""
from __future__ import annotations

import hashlib
import json
import re
import tarfile
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import IO, Callable, Iterator

from sqlalchemy import delete, inspect, select

from ..db import Album, Photo, PhotoAlbum, get_session, init_schema
from ..db.upsert import _insert
from .merge import ACCEPTED_EXTS, _year_from_folder

SOURCE = "google_takeout"
LINK_CHUNK = 500
# Album metadata files are tiny; cap reads so a hostile archive can't blow up memory.
MAX_JSON_BYTES = 1_000_000
VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".avi", ".3gp", ".mkv", ".webm", ".mts"}
ROOT_FOLDER_NAMES = {"takeout", "google photos"}
TAR_SUFFIXES = (".tgz", ".tar.gz", ".tar")
# "Fotos von 2019", "Photos de 2019": a likely localized year folder.
_YEAR_LIKE = re.compile(r"^\D{1,40}\s(18|19|20)\d{2}$")


@dataclass
class _AlbumScan:
    folder_name: str
    metadata: dict | None = None
    photo_ids: set[str] = field(default_factory=set)
    photo_files: int = 0
    videos: int = 0
    sources: set[str] = field(default_factory=set)
    metadata_source: str | None = None


def album_id_for(folder_name: str) -> str:
    """Stable id: the same album folder in several exports → one row."""
    return "gp_" + hashlib.sha256(folder_name.encode("utf-8")).hexdigest()[:16]


def _sha256_id_stream(fh: IO[bytes]) -> str:
    h = hashlib.sha256()
    for chunk in iter(lambda: fh.read(65536), b""):
        h.update(chunk)
    return h.hexdigest()[:16]


def _album_folder(parts: tuple[str, ...]) -> str | None:
    """Album folder name for a file at relative path `parts`, else None."""
    if len(parts) < 2:
        return None
    parent = parts[-2]
    if parent.lower() in ROOT_FOLDER_NAMES or _year_from_folder(parent) is not None:
        return None
    # Takeout/<product root, any language>/file → not an album.
    if len(parts) == 3 and parts[0].lower() == "takeout":
        return None
    return parent


def _is_junk(parts: tuple[str, ...]) -> bool:
    """macOS AppleDouble / zip artifacts (`._IMG.jpg`, `__MACOSX/`)."""
    return parts[-1].startswith("._") or "__MACOSX" in parts


def _album_metadata(data) -> dict | None:
    """Album metadata.json (any localized name) vs a per-photo sidecar."""
    if isinstance(data, dict) and "title" in data and "photoTakenTime" not in data:
        return data
    return None


def _iter_entries(source: Path) -> Iterator[tuple[tuple[str, ...], Callable[[], IO[bytes]]]]:
    """Yield (relative path parts, opener) for every file in a folder, zip or tar.

    Openers must be used before the next item is requested (tar is streamed).
    """
    name = source.name.lower()
    if source.is_file() and name.endswith(TAR_SUFFIXES):
        with tarfile.open(source, "r|*") as tf:
            for member in tf:
                if not member.isfile():
                    continue
                parts = PurePosixPath(member.name).parts
                yield parts, (lambda member=member: tf.extractfile(member))
        return
    if source.is_file() and name.endswith(".zip"):
        with zipfile.ZipFile(source) as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                parts = PurePosixPath(info.filename).parts
                yield parts, (lambda info=info: zf.open(info))
        return
    if source.is_file():
        raise ValueError(
            f"unsupported Takeout file {source} (use a folder, .zip, .tgz or .tar)"
        )
    for path in sorted(p for p in source.rglob("*") if p.is_file()):
        parts = path.relative_to(source).parts
        yield parts, (lambda path=path: open(path, "rb"))


def _ts_to_iso(value) -> str | None:
    try:
        return datetime.fromtimestamp(int(value), tz=timezone.utc).isoformat()
    except Exception:
        return None


def scan_takeout(sources: list[Path]) -> dict[str, _AlbumScan]:
    """Collect album folders, their metadata.json and photo ids. Read-only."""
    albums: dict[str, _AlbumScan] = {}
    for source in sources:
        if not source.exists():
            print(f"skip (not found): {source}")
            continue
        print(f"→ {source}")
        found = 0
        for parts, opener in _iter_entries(source):
            if _is_junk(parts):
                continue
            folder = _album_folder(parts)
            if folder is None:
                continue
            name = parts[-1]
            suffix = PurePosixPath(name).suffix.lower()
            scan = albums.setdefault(folder, _AlbumScan(folder_name=folder))
            if suffix == ".json":
                # Per-photo sidecars are "IMG.jpg(.supplemental-metadata).json";
                # the album file has no extra dot ("metadata.json"). Truncated
                # sidecars ("IMG_12.json") also match, so decide by content.
                if "." in PurePosixPath(name).stem:
                    continue
                try:
                    with opener() as fh:
                        raw = fh.read(MAX_JSON_BYTES + 1)
                    if len(raw) > MAX_JSON_BYTES:
                        print(f"  skip oversized JSON {name!r} in {folder!r}")
                        continue
                    meta = _album_metadata(json.loads(raw.decode("utf-8")))
                except Exception as exc:
                    print(f"  bad JSON {name!r} in {folder!r}: {exc}")
                    continue
                if meta is None:
                    continue
                if scan.metadata is not None and scan.metadata != meta:
                    print(
                        f"  warning: album folder {folder!r} has different metadata in "
                        f"{scan.metadata_source} and {source.name}; keeping the first. "
                        "Two different albums may share this folder name."
                    )
                    continue
                scan.metadata = meta
                scan.metadata_source = source.name
            elif suffix in ACCEPTED_EXTS:
                with opener() as fh:
                    scan.photo_ids.add(_sha256_id_stream(fh))
                scan.photo_files += 1
                scan.sources.add(source.name)
                found += 1
            elif suffix in VIDEO_EXTS:
                scan.videos += 1
        print(f"  {found} album photo files")
    for folder, scan in albums.items():
        if scan.metadata is None and _YEAR_LIKE.match(folder):
            print(
                f"  warning: {folder!r} has no album metadata and looks like a "
                "(localized?) year folder; it is treated as an album"
            )
    # A folder that only held sidecars (no photos, no metadata) isn't an album.
    return {
        k: v for k, v in albums.items() if v.photo_files or v.videos or v.metadata
    }


def run_albums(folders: list[Path], dry_run: bool = False, reindex: bool = False) -> dict:
    """`reindex` is accepted for CLI symmetry; every run re-reads the Takeout."""
    # A dry run must not change the DB, not even by creating the new tables.
    if not dry_run:
        init_schema()
    albums = scan_takeout(folders)

    all_ids = set().union(*(a.photo_ids for a in albums.values())) if albums else set()
    with get_session() as session:
        known: set[str] = set()
        id_list = list(all_ids)
        for i in range(0, len(id_list), 500):
            batch = id_list[i : i + 500]
            known.update(
                session.execute(select(Photo.id).where(Photo.id.in_(batch))).scalars()
            )

    now = datetime.now(timezone.utc).isoformat()
    linked_total = 0
    empty: list[str] = []
    linked_ids: set[str] = set()
    print(f"\n{'[DRY RUN] ' if dry_run else ''}{len(albums)} albums:")
    for folder in sorted(albums):
        scan = albums[folder]
        meta = scan.metadata or {}
        matched = scan.photo_ids & known
        title = meta.get("title") or folder
        date = meta.get("date")
        album_date = _ts_to_iso(date.get("timestamp")) if isinstance(date, dict) else None
        print(
            f"  {title!r}: {len(scan.photo_ids)} photos, {len(matched)} in DB, "
            f"{scan.videos} videos, date={album_date or '-'}"
        )
        linked_total += len(matched)
        if not matched:
            empty.append(title)
            continue
        linked_ids.add(album_id_for(folder))
        if dry_run:
            continue

        # One short transaction per album (lock discipline).
        with get_session() as session:
            insert = _insert(session)
            aid = album_id_for(folder)
            values = dict(
                id=aid,
                folder_name=folder,
                title=title,
                description=meta.get("description") or None,
                album_date=album_date,
                access=meta.get("access") or None,
                source=SOURCE,
                google_metadata=scan.metadata,
                indexed_at=now,
            )
            stmt = insert(Album).values(**values)
            # Without metadata this run (it may sit in a zip not passed now),
            # keep what an earlier run stored; only refresh indexed_at.
            update_cols = (
                [k for k in values if k != "id"] if scan.metadata else ["indexed_at"]
            )
            stmt = stmt.on_conflict_do_update(
                index_elements=[Album.id],
                set_={k: getattr(stmt.excluded, k) for k in update_cols},
            )
            session.execute(stmt)
            ids = sorted(matched)
            for i in range(0, len(ids), LINK_CHUNK):
                link = insert(PhotoAlbum).values(
                    [{"photo_id": pid, "album_id": aid} for pid in ids[i : i + LINK_CHUNK]]
                )
                session.execute(link.on_conflict_do_nothing())

    removed = _remove_empty_albums(dry_run, linked_ids)
    unmatched = all_ids - known
    print(f"\n{'[DRY RUN] ' if dry_run else ''}albums done:")
    print(f"  {len(albums)} albums found, {len(albums) - len(empty)} with photos in DB")
    if empty:
        print(
            f"  {len(empty)} albums skipped, no linked photos in DB "
            f"(missing export, or videos only): {', '.join(sorted(empty))}"
        )
    print(f"  {removed} empty album rows {'would be ' if dry_run else ''}removed")
    print(f"  {len(all_ids)} unique album photos, {len(all_ids & known)} in DB")
    print(f"  {len(unmatched)} album photos not in DB (export not merged?)")
    print(f"  {linked_total} photo-album links {'would be ' if dry_run else ''}written")
    return {
        "albums": len(albums),
        "saved": len(albums) - len(empty),
        "skipped_empty": len(empty),
        "removed_empty": removed,
        "album_photos": len(all_ids),
        "matched": len(all_ids & known),
        "unmatched": len(unmatched),
        "links": linked_total,
    }


def _remove_empty_albums(dry_run: bool, linked_this_run: set[str]) -> int:
    """Delete this step's album rows with no linked photos (count on a dry run).

    Links are never deleted by this step, so an album only ends up empty when
    it was saved before photos were required (or its photos were deleted).
    Only `source == SOURCE` rows are touched. A dry run leaves out albums this
    run would link, so its count matches what the real run deletes.
    """
    with get_session() as session:
        if not inspect(session.bind).has_table("albums"):
            return 0
        empty = (Album.source == SOURCE) & Album.id.not_in(select(PhotoAlbum.album_id))
        if dry_run:
            ids = session.execute(select(Album.id).where(empty)).scalars().all()
            return len([i for i in ids if i not in linked_this_run])
        result = session.execute(delete(Album).where(empty))
        return result.rowcount or 0
