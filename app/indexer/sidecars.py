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
sidecar with `match_sidecar` (a truncated-name match must have a fitting
`title`), and writes `sidecars/{photo_id}.json` for
photos already in the DB when the stored copy is missing or different. Zip
parts of one export are pooled; separate exports are matched one by one and
the export listed LAST wins for a photo in several, so list exports oldest
first. Run `--step google_metadata --reindex` afterwards to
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


def _bases(stem: str) -> list[tuple[str, str]]:
    """(base stem, dup counter) readings of a photo stem, most literal first.

    Takeout writes both 'IMG-edited(1)' and 'IMG(1)-edited'; an '-edited'
    copy shares the original's sidecar.
    """
    out: list[tuple[str, str]] = []
    base, dup = _split_dup(stem)
    out.append((base, dup))
    unedited = _EDITED.sub("", base)
    if unedited != base:
        out.append((unedited, dup))
    if _EDITED.search(stem):
        b2, d2 = _split_dup(_EDITED.sub("", stem))
        if (b2, d2) not in out:
            out.append((b2, d2))
    return out


def match_sidecar(photo_name: str, json_names: set[str] | dict) -> tuple[str, bool] | None:
    """(name, exact) of the sidecar JSON for `photo_name` among `json_names`.

    `exact` is True for a full-name match (the names merge always used, the
    duplicate-counter form, an "-edited" copy's original) and False for a
    match on a name Google truncated, which callers should confirm with
    `title_agrees`. Truncated matches pick the longest (most specific) name.
    """
    p = Path(photo_name)
    stem, ext = p.stem, p.suffix
    exact = [f"{photo_name}{SUPPLEMENTAL}.json", f"{photo_name}.json"]
    if len(stem) > 1:
        exact.append(f"{stem[:-1]}.json")
    readings = _bases(stem)
    for base_stem, dup in readings:
        base = f"{base_stem}{ext}"
        exact += [f"{base}{SUPPLEMENTAL}{dup}.json", f"{base}{dup}.json"]
    for cand in exact:
        if cand in json_names:
            return cand, True

    best: str | None = None
    best_len = 0
    for jname in json_names:
        if not jname.endswith(".json"):
            continue
        jstem, jdup = _split_dup(jname[: -len(".json")])
        if not jstem:
            continue
        for base_stem, dup in readings:
            if jdup != dup:
                continue
            base = f"{base_stem}{ext}"
            if not f"{base}{SUPPLEMENTAL}".startswith(jstem):
                continue
            # A prefix only counts when it covers the whole photo name, or
            # when Google had to cut it short to fit the length limit.
            cut_short = len(jname) >= MAX_SIDECAR_NAME - 2
            if (len(jstem) >= len(base) or cut_short) and len(jstem) > best_len:
                best, best_len = jname, len(jstem)
    return (best, False) if best else None


def title_agrees(photo_name: str, data: dict) -> bool | None:
    """Does the sidecar's `title` (the uploaded file name) fit this photo?

    None when the sidecar has no title. Compares stems case-insensitively,
    ignoring the duplicate counter and "-edited"; a photo name Takeout
    shortened only has to be a prefix of the title.
    """
    title = data.get("title")
    if not isinstance(title, str) or not title:
        return None
    t = Path(title).stem.lower()
    for base_stem, _dup in _bases(Path(photo_name).stem):
        b = base_stem.lower()
        if t == b or (len(b) >= 20 and t.startswith(b)):
            return True
    return False


def accept_match(photo_name: str, match: tuple[str, bool], data: dict) -> bool:
    """A sidecar is used when its title fits, or (no title) the name matched in full."""
    agrees = title_agrees(photo_name, data)
    return agrees if agrees is not None else match[1]


def _is_photo_sidecar(data) -> bool:
    return isinstance(data, dict) and isinstance(data.get("photoTakenTime"), dict)


_PART = re.compile(r"^(?P<export>.+?)-\d{3}\.(zip|tgz|tar\.gz|tar)$", re.IGNORECASE)


def _export_key(source: Path) -> str:
    """Zip parts of one export ('takeout-20250417T..-001.zip', '-002.zip')
    share a key; every other file or folder is its own export."""
    if source.is_file():
        m = _PART.match(source.name)
        if m:
            return str(source.parent / m.group("export"))
    return str(source)


def _scan_export(sources: list[Path]) -> dict[str, dict]:
    """photo_id -> sidecar data for one export (all its parts pooled)."""
    # folder parts -> {photo file name: photo ids}
    photos: dict[tuple[str, ...], dict[str, set[str]]] = {}
    # folder parts -> {json file name: parsed sidecar}
    sidecars: dict[tuple[str, ...], dict[str, dict]] = {}
    for source in sources:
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
                except (UnicodeDecodeError, ValueError, RecursionError):
                    continue
                if _is_photo_sidecar(data):
                    sidecars.setdefault(folder, {})[name] = data

    found: dict[str, dict] = {}
    matched = unmatched = rejected = 0
    for folder, names in photos.items():
        jsons = sidecars.get(folder, {})
        for name, ids in names.items():
            match = match_sidecar(name, jsons)
            if match is None:
                unmatched += len(ids)
                continue
            data = jsons[match[0]]
            if not accept_match(name, match, data):
                rejected += len(ids)
                continue
            for photo_id in ids:
                found[photo_id] = data
            matched += len(ids)
    print(
        f"  {matched} photo files matched to a sidecar, {unmatched} without one, "
        f"{rejected} rejected (sidecar title didn't fit)"
    )
    return found


def scan_sources(sources: list[Path]) -> dict[str, dict]:
    """photo_id -> sidecar data, read from Takeout sources. Read-only.

    Takeout splits one export across several zips, so the parts of one export
    (same name before "-001.zip") are pooled before matching. Different
    exports are matched separately: Google numbers duplicates per export, so
    the same name can be a different photo there. For a photo in several
    exports, the export listed last wins.
    """
    exports: dict[str, list[Path]] = {}
    for source in sources:
        if not source.exists():
            print(f"skip (not found): {source}")
            continue
        exports.setdefault(_export_key(source), []).append(source)
    found: dict[str, dict] = {}
    for parts in exports.values():
        found.update(_scan_export(parts))
    return found


def _taken_ts(data: dict):
    field = data.get("photoTakenTime")
    return field.get("timestamp") if isinstance(field, dict) else None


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
        except (UnicodeDecodeError, ValueError, RecursionError):
            old = {}
        if not isinstance(old, dict) and old is not None:
            old = {}
        if old == data:
            same += 1
            continue
        if old is None:
            added += 1
        else:
            replaced += 1
            if _taken_ts(old) != _taken_ts(data):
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
