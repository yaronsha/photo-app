"""
Indexer step: (re)load Google Takeout sidecars for photos already in the DB.

`merge` stores each photo's sidecar JSON as `sidecars/{photo_id}.json`, but
only when `merge._find_sidecar` could match it. Takeout's naming quirks made
that miss many photos (duplicates like `7(1).jpg` whose sidecar is
`7.jpg.supplemental-metadata(1).json`, names Google shortened to fit its
51-character limit, `-edited` copies). Dates typed into Google Photos after
an import are also missing from the stored copies.

This step re-reads Takeout exports (folders, or the `.zip` / `.tgz` files
straight from Takeout, streamed, never extracted), matches every photo to its
sidecar with `match_sidecar`, and writes `sidecars/{photo_id}.json` for
photos already in the DB when the stored copy is missing or different. When
several exports hold the same sidecar, the source listed LAST wins, so list
exports oldest first. Run `--step google_metadata --reindex` afterwards to
apply the dates.

It never creates `photos` rows or copies photos.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

from sqlalchemy import select

from ..db import Photo, get_session
from ..storage import get_storage
from ..storage.base import KeyNotFound
from .albums import MAX_JSON_BYTES, _is_junk, _iter_entries, _sha256_id_stream
from .merge import ACCEPTED_EXTS

SUPPLEMENTAL = ".supplemental-metadata"
# Google cuts a sidecar's whole file name (".json" included) to this length.
MAX_SIDECAR_NAME = 51
_DUP = re.compile(r"^(?P<stem>.*?)(?P<dup>\(\d+\))?$")
_EDITED = re.compile(r"-edited$", re.IGNORECASE)


def _split_dup(name: str) -> tuple[str, str]:
    """'IMG(1)' -> ('IMG', '(1)'); 'IMG' -> ('IMG', '')."""
    m = _DUP.match(name)
    return m.group("stem"), m.group("dup") or ""


def match_sidecar(photo_name: str, json_names: set[str] | dict) -> str | None:
    """Name of the sidecar JSON for `photo_name` among `json_names` (same folder).

    Tries, in order: the exact names merge always used, then Takeout's
    duplicate-counter form, then the "-edited" copy's original, then names
    Google truncated. Truncated matches pick the longest (most specific) name.
    """
    exact = [
        f"{photo_name}{SUPPLEMENTAL}.json",
        f"{photo_name}.json",
    ]
    p = Path(photo_name)
    stem, ext = p.stem, p.suffix
    if len(stem) > 1:
        exact.append(f"{stem[:-1]}.json")
    for cand in exact:
        if cand in json_names:
            return cand

    base_stem, dup = _split_dup(stem)
    bases = [f"{base_stem}{ext}"]
    unedited = _EDITED.sub("", base_stem)
    if unedited != base_stem:
        bases.append(f"{unedited}{ext}")

    for base in bases:
        for cand in (f"{base}{SUPPLEMENTAL}{dup}.json", f"{base}{dup}.json"):
            if cand in json_names:
                return cand

    best: str | None = None
    best_len = 0
    for jname in json_names:
        if not jname.endswith(".json"):
            continue
        jstem, jdup = _split_dup(jname[: -len(".json")])
        if jdup != dup:
            continue
        for base in bases:
            full = f"{base}{SUPPLEMENTAL}"
            if not full.startswith(jstem) or not jstem:
                continue
            # A prefix only counts when it covers the whole photo name, or
            # when Google had to cut it short to fit the length limit.
            cut_short = len(jname) >= MAX_SIDECAR_NAME - 2
            if (len(jstem) >= len(base) or cut_short) and len(jstem) > best_len:
                best, best_len = jname, len(jstem)
    return best


def _is_photo_sidecar(data) -> bool:
    return isinstance(data, dict) and "photoTakenTime" in data


def scan_sources(sources: list[Path]) -> dict[str, dict]:
    """photo_id -> sidecar data, read from Takeout sources. Read-only.

    Takeout splits one folder across several zips, so photos and sidecars from
    every source are pooled by their path inside the export before matching.
    When two sources hold the same sidecar path, the later one wins.
    """
    # folder parts -> {photo file name: photo ids (one per distinct file)}
    photos: dict[tuple[str, ...], dict[str, set[str]]] = {}
    # folder parts -> {json file name: parsed sidecar}
    sidecars: dict[tuple[str, ...], dict[str, dict]] = {}
    for source in sources:
        if not source.exists():
            print(f"skip (not found): {source}")
            continue
        print(f"→ {source}")
        for parts, opener in _iter_entries(source):
            if _is_junk(parts):
                continue
            folder, name = parts[:-1], parts[-1]
            suffix = Path(name).suffix.lower()
            if suffix in ACCEPTED_EXTS:
                with opener() as fh:
                    photos.setdefault(folder, {}).setdefault(name, set()).add(
                        _sha256_id_stream(fh)
                    )
            elif suffix == ".json":
                with opener() as fh:
                    raw = fh.read(MAX_JSON_BYTES + 1)
                if len(raw) > MAX_JSON_BYTES:
                    continue
                try:
                    data = json.loads(raw.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    continue
                if _is_photo_sidecar(data):
                    sidecars.setdefault(folder, {})[name] = data

    found: dict[str, dict] = {}
    matched = unmatched = 0
    for folder, names in photos.items():
        jsons = sidecars.get(folder, {})
        for name, ids in names.items():
            jname = match_sidecar(name, jsons)
            if jname is None:
                unmatched += len(ids)
                continue
            for photo_id in ids:
                found[photo_id] = jsons[jname]
            matched += len(ids)
    print(f"  {matched} photo files matched to a sidecar, {unmatched} without one")
    return found


def run_sidecars(folders: list[Path], dry_run: bool = False) -> dict:
    storage = get_storage()
    found = scan_sources(folders)

    with get_session() as session:
        db_ids = {r[0] for r in session.execute(select(Photo.id)).all()}

    added = replaced = same = 0
    date_changed = 0
    for photo_id, data in sorted(found.items()):
        if photo_id not in db_ids:
            continue
        key = f"sidecars/{photo_id}.json"
        try:
            old = json.loads(storage.read_bytes(key).decode("utf-8"))
        except KeyNotFound:
            old = None
        except (UnicodeDecodeError, json.JSONDecodeError):
            old = {}
        if old == data:
            same += 1
            continue
        if old is None:
            added += 1
        else:
            replaced += 1
            if (old.get("photoTakenTime") or {}).get("timestamp") != (
                data.get("photoTakenTime") or {}
            ).get("timestamp"):
                date_changed += 1
        if not dry_run:
            storage.write_bytes(
                key,
                json.dumps(data, ensure_ascii=False, indent=2).encode(),
                "application/json",
            )

    in_db = added + replaced + same
    print(
        f"\n{'[DRY RUN] ' if dry_run else ''}sidecars: {in_db} DB photos have a sidecar "
        f"in these exports — {added} new, {replaced} updated "
        f"({date_changed} with a different Google date), {same} unchanged; "
        f"{len(db_ids) - in_db} DB photos not found in these exports"
    )
    return {
        "added": added,
        "replaced": replaced,
        "date_changed": date_changed,
        "same": same,
        "missing": len(db_ids) - in_db,
    }
