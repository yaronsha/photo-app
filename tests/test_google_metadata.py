"""Tests for app/indexer/google_metadata.py — sidecar enrichment + people aliases."""
import json

from sqlalchemy import select, update

from app.db import Person, Photo, PhotoPerson, get_session

from .conftest import make_png, write_config


def _scan_photo(tmp_env, name: str = "img.png") -> str:
    """Drop a PNG in photos_dir, run scan, return its photo_id."""
    photo_path = tmp_env["photos_dir"] / name
    make_png(photo_path)
    import app.indexer.scan as scan_mod
    scan_mod.run_scan()

    with get_session() as s:
        photo_id = s.execute(
            select(Photo.id).where(Photo.original_filename == name)
        ).scalar_one()
    return photo_id


def _write_sidecar(tmp_env, photo_id: str, payload: dict) -> None:
    sidecars_dir = tmp_env["data_dir"] / "sidecars"
    sidecars_dir.mkdir(parents=True, exist_ok=True)
    (sidecars_dir / f"{photo_id}.json").write_text(json.dumps(payload, ensure_ascii=False))


def test_google_metadata_sets_taken_at_when_exif_missing(tmp_env):
    photo_id = _scan_photo(tmp_env)
    _write_sidecar(tmp_env, photo_id, {"photoTakenTime": {"timestamp": "1577880000"}})

    from app.indexer.google_metadata import run_google_metadata
    run_google_metadata()

    with get_session() as s:
        row = s.query(Photo).first()
    assert row.taken_at is not None
    assert "2020" in row.taken_at
    assert row.google_metadata_indexed_at is not None


def test_google_metadata_fills_lat_lng(tmp_env):
    photo_id = _scan_photo(tmp_env)
    _write_sidecar(tmp_env, photo_id, {
        "geoData": {"latitude": 32.0853, "longitude": 34.7818},
    })

    from app.indexer.google_metadata import run_google_metadata
    run_google_metadata()

    with get_session() as s:
        row = s.query(Photo).first()
    assert row.lat == 32.0853
    assert row.lng == 34.7818


def test_google_metadata_stores_description(tmp_env):
    photo_id = _scan_photo(tmp_env)
    _write_sidecar(tmp_env, photo_id, {"description": "birthday party"})

    from app.indexer.google_metadata import run_google_metadata
    run_google_metadata()

    with get_session() as s:
        row = s.query(Photo).first()
    assert row.description == "birthday party"


def test_google_metadata_populates_photo_people_via_aliases(tmp_env):
    write_config(
        tmp_env["cfg_path"],
        people=[
            {"id": "yaron", "name": "Yaron Shapira"},
            {"id": "noa", "name": "Noa Shapira"},
        ],
        google_name_aliases={
            "yaron shapira": "yaron",
            "נוי שפירא": "noa",
        },
    )
    photo_id = _scan_photo(tmp_env)
    _write_sidecar(tmp_env, photo_id, {
        "people": [{"name": "Yaron Shapira"}, {"name": "נוי שפירא"}],
    })

    from app.indexer.google_metadata import run_google_metadata
    run_google_metadata()

    with get_session() as s:
        rows = s.execute(
            select(PhotoPerson.person_id)
            .where(PhotoPerson.photo_id == photo_id)
            .order_by(PhotoPerson.person_id)
        ).all()
    assert {r[0] for r in rows} == {"yaron", "noa"}


def test_google_metadata_ignores_unknown_alias(tmp_env):
    write_config(tmp_env["cfg_path"],
                 people=[{"id": "yaron", "name": "Yaron Shapira"}],
                 google_name_aliases={"yaron shapira": "yaron"})
    photo_id = _scan_photo(tmp_env)
    _write_sidecar(tmp_env, photo_id, {
        "people": [{"name": "Random Stranger"}],
    })

    from app.indexer.google_metadata import run_google_metadata
    run_google_metadata()

    with get_session() as s:
        rows = s.query(PhotoPerson).all()
    assert rows == []


def test_google_metadata_no_sidecar_still_stamps(tmp_env):
    """Photos without matching sidecar file should still get google_metadata_indexed_at."""
    _scan_photo(tmp_env)
    # Create empty sidecars dir so the step runs (it early-returns if dir is missing)
    (tmp_env["data_dir"] / "sidecars").mkdir(parents=True, exist_ok=True)

    from app.indexer.google_metadata import run_google_metadata
    run_google_metadata()

    with get_session() as s:
        row = s.query(Photo).first()
    assert row.google_metadata_indexed_at is not None
    assert row.description is None


def test_google_metadata_idempotent(tmp_env):
    photo_id = _scan_photo(tmp_env)
    _write_sidecar(tmp_env, photo_id, {"description": "hi"})

    from app.indexer.google_metadata import run_google_metadata
    run_google_metadata()

    # Second run: no rows match `WHERE google_metadata_indexed_at IS NULL`
    count = run_google_metadata()
    assert count == 0


def test_google_metadata_seeds_people_table(tmp_env):
    """People from config should be inserted into people table."""
    write_config(tmp_env["cfg_path"],
                 people=[
                     {"id": "yaron", "name": "Yaron Shapira"},
                     {"id": "noa", "name": "Noa Shapira"},
                 ])
    _scan_photo(tmp_env)
    (tmp_env["data_dir"] / "sidecars").mkdir(parents=True, exist_ok=True)

    from app.indexer.google_metadata import run_google_metadata
    run_google_metadata()

    with get_session() as s:
        rows = s.execute(select(Person.id, Person.name).order_by(Person.id)).all()
    assert rows == [("noa", "Noa Shapira"), ("yaron", "Yaron Shapira")]


def test_google_metadata_does_not_overwrite_existing_taken_at(tmp_env):
    """If EXIF gave us a taken_at, sidecar should not overwrite."""
    photo_id = _scan_photo(tmp_env)
    # Manually set taken_at as if from EXIF
    with get_session() as s:
        s.execute(
            update(Photo)
            .where(Photo.id == photo_id)
            .values(taken_at="2015-05-15T10:00:00+00:00")
        )

    _write_sidecar(tmp_env, photo_id, {"photoTakenTime": {"timestamp": "1577880000"}})

    from app.indexer.google_metadata import run_google_metadata
    run_google_metadata()

    with get_session() as s:
        row = s.query(Photo).first()
    assert "2015" in row.taken_at


# --- Old prints: Google's hand-set year vs the scan date in EXIF ---

SCAN_2017 = "2017-11-24T21:11:00+00:00"
Y1964_TS = "-168652800"  # 1964-08-29 (the day/month are really the scan's)


def test_resolve_keeps_exif_when_google_agrees_or_is_newer():
    from app.indexer.google_metadata import resolve_taken_at
    assert resolve_taken_at(SCAN_2017, None, {"photoTakenTime": {"timestamp": "1511557860"}}) == (SCAN_2017, None)
    assert resolve_taken_at(SCAN_2017, None, {}) == (SCAN_2017, None)


def test_resolve_scanned_print_takes_google_year_only():
    from app.indexer.google_metadata import resolve_taken_at
    assert resolve_taken_at(SCAN_2017, None, {"photoTakenTime": {"timestamp": Y1964_TS}}) == (
        "1964-01-01T00:00:00+00:00", "year")


def test_resolve_year_only_follows_later_google_correction():
    from app.indexer.google_metadata import resolve_taken_at
    # 1989-09-05 after an earlier run stored 1991 as year-only.
    assert resolve_taken_at("1991-01-01T00:00:00+00:00", "year",
                            {"photoTakenTime": {"timestamp": "620956800"}}) == (
        "1989-01-01T00:00:00+00:00", "year")


def test_resolve_no_exif_hand_set_date_is_year_only():
    from app.indexer.google_metadata import resolve_taken_at
    side = {"photoTakenTime": {"timestamp": "620956800"},   # 1989-09-05
            "creationTime": {"timestamp": "1500681600"}}     # uploaded 2017
    assert resolve_taken_at(None, None, side) == ("1989-01-01T00:00:00+00:00", "year")
    # The same date stored exact by an earlier run is downgraded too.
    assert resolve_taken_at("1989-09-05T00:00:00+00:00", None, side) == (
        "1989-01-01T00:00:00+00:00", "year")


def test_resolve_no_exif_recent_upload_keeps_exact_date():
    from app.indexer.google_metadata import resolve_taken_at
    side = {"photoTakenTime": {"timestamp": "1577880000"},
            "creationTime": {"timestamp": "1577990000"}}
    assert resolve_taken_at(None, None, side) == ("2020-01-01T12:00:00+00:00", None)


def test_google_metadata_scanned_print_resets_embed_and_reports(tmp_env, tmp_path):
    photo_id = _scan_photo(tmp_env)
    with get_session() as s:
        s.execute(update(Photo).where(Photo.id == photo_id)
                  .values(taken_at=SCAN_2017, embed_schema_version=4))
    _write_sidecar(tmp_env, photo_id, {"photoTakenTime": {"timestamp": Y1964_TS}})

    from app.indexer.google_metadata import run_google_metadata
    report = tmp_path / "changes.csv"
    run_google_metadata(dry_run=True, report=report)

    with get_session() as s:
        row = s.query(Photo).first()
    assert row.taken_at == SCAN_2017 and row.google_metadata_indexed_at is None
    assert "1964-01-01" in report.read_text()

    run_google_metadata()
    with get_session() as s:
        row = s.query(Photo).first()
    assert row.taken_at == "1964-01-01T00:00:00+00:00"
    assert row.taken_at_precision == "year"
    assert row.embed_schema_version is None  # re-embed so the vector year follows

    # Idempotent: a re-run changes nothing.
    run_google_metadata(reindex=True)
    with get_session() as s:
        row = s.query(Photo).first()
    assert row.taken_at == "1964-01-01T00:00:00+00:00"
