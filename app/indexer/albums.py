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
are counted and reported (usually: that export was never merged).

A media file is in an album when its parent folder is not a year folder
("Photos from YYYY") and not the Takeout / Google Photos root.
"""
from __future__ import annotations

import hashlib
import json
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path, PurePosixPath
from typing import IO, Callable, Iterator

from sqlalchemy import select

from ..db import Album, Photo, PhotoAlbum, get_session, init_schema
from ..db.upsert import _insert
from .merge import ACCEPTED_EXTS, _year_from_folder

SOURCE = "google_takeout"
METADATA_NAME = "metadata.json"
VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".avi", ".3gp", ".mkv", ".webm", ".mts"}
ROOT_FOLDER_NAMES = {"takeout", "google photos"}


@dataclass
class _AlbumScan:
    folder_name: str
    metadata: dict | None = None
    photo_ids: set[str] = field(default_factory=set)
    photo_files: int = 0
    videos: int = 0
    sources: set[str] = field(default_factory=set)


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
    return parent


def _iter_entries(source: Path) -> Iterator[tuple[tuple[str, ...], Callable[[], IO[bytes]]]]:
    """Yield (relative path parts, opener) for every file in a folder or zip."""
    if source.is_file() and source.suffix.lower() == ".zip":
        with zipfile.ZipFile(source) as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                parts = PurePosixPath(info.filename).parts
                yield parts, (lambda info=info: zf.open(info))
        return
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
            folder = _album_folder(parts)
            if folder is None:
                continue
            name = parts[-1]
            suffix = PurePosixPath(name).suffix.lower()
            scan = albums.setdefault(folder, _AlbumScan(folder_name=folder))
            if name == METADATA_NAME:
                try:
                    with opener() as fh:
                        scan.metadata = json.loads(fh.read().decode("utf-8"))
                except Exception as exc:
                    print(f"  bad {METADATA_NAME} in {folder!r}: {exc}")
            elif suffix in ACCEPTED_EXTS:
                with opener() as fh:
                    scan.photo_ids.add(_sha256_id_stream(fh))
                scan.photo_files += 1
                scan.sources.add(source.name)
                found += 1
            elif suffix in VIDEO_EXTS:
                scan.videos += 1
        print(f"  {found} album photo files")
    # A folder that only held sidecars (no photos, no metadata) isn't an album.
    return {
        k: v for k, v in albums.items() if v.photo_files or v.videos or v.metadata
    }


def run_albums(folders: list[Path], dry_run: bool = False) -> dict:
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
    print(f"\n{'[DRY RUN] ' if dry_run else ''}{len(albums)} albums:")
    for folder in sorted(albums):
        scan = albums[folder]
        meta = scan.metadata or {}
        matched = scan.photo_ids & known
        title = meta.get("title") or folder
        album_date = _ts_to_iso((meta.get("date") or {}).get("timestamp"))
        print(
            f"  {title!r}: {len(scan.photo_ids)} photos, {len(matched)} in DB, "
            f"{scan.videos} videos, date={album_date or '-'}"
        )
        linked_total += len(matched)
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
            stmt = stmt.on_conflict_do_update(
                index_elements=[Album.id],
                set_={k: getattr(stmt.excluded, k) for k in values if k != "id"},
            )
            session.execute(stmt)
            if matched:
                link = insert(PhotoAlbum).values(
                    [{"photo_id": pid, "album_id": aid} for pid in sorted(matched)]
                )
                session.execute(link.on_conflict_do_nothing())

    unmatched = all_ids - known
    print(f"\n{'[DRY RUN] ' if dry_run else ''}albums done:")
    print(f"  {len(albums)} albums")
    print(f"  {len(all_ids)} unique album photos, {len(all_ids & known)} in DB")
    print(f"  {len(unmatched)} album photos not in DB (export not merged?)")
    print(f"  {linked_total} photo-album links {'would be ' if dry_run else ''}written")
    return {
        "albums": len(albums),
        "album_photos": len(all_ids),
        "matched": len(all_ids & known),
        "unmatched": len(unmatched),
        "links": linked_total,
    }
