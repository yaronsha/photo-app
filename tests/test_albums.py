"""Tests for app/indexer/albums.py — Takeout album folders → albums/photo_albums."""
import json
import shutil
import zipfile

from sqlalchemy import select

from app.db import Album, Photo, PhotoAlbum, get_session

from .conftest import make_png


def _takeout(tmp_path):
    """Build a tiny Takeout: one year folder, two albums, shared photo."""
    gp = tmp_path / "Takeout" / "Google Photos"
    year = gp / "Photos from 2019"
    peru = gp / "Peru"
    spot = gp / "Spotlight on Noa"
    for d in (year, peru, spot):
        d.mkdir(parents=True)
    make_png(year / "a.png")
    shutil.copy(year / "a.png", peru / "a.png")  # same bytes → same id
    make_png(peru / "b.png")
    shutil.copy(year / "a.png", spot / "a.png")
    make_png(spot / "not_imported.png")
    (peru / "b.png.supplemental-metadata.json").write_text("{}")
    (peru / "clip.mp4").write_bytes(b"video")
    (peru / "metadata.json").write_text(json.dumps({
        "title": "Peru 2019",
        "description": "",
        "access": "protected",
        "date": {"timestamp": "1558310400"},
        "enrichments": [{"narrativeEnrichment": {"text": "Day 1"}}],
    }, ensure_ascii=False))
    (spot / "metadata.json").write_text(json.dumps({"title": "Spotlight on Noa"}))
    return tmp_path / "Takeout", year, peru


def _import(tmp_env, *files):
    """Put files into the DB the way merge/scan would (same content id)."""
    for f in files:
        shutil.copy(f, tmp_env["photos_dir"] / f.name)
    import app.indexer.scan as scan_mod
    scan_mod.run_scan()


def _links():
    with get_session() as s:
        rows = s.execute(
            select(Album.title, Photo.original_filename)
            .join(PhotoAlbum, PhotoAlbum.album_id == Album.id)
            .join(Photo, Photo.id == PhotoAlbum.photo_id)
        ).all()
    return sorted(rows)


def test_albums_from_folder(tmp_env, tmp_path):
    root, year, peru = _takeout(tmp_path)
    _import(tmp_env, year / "a.png", peru / "b.png")

    from app.indexer.albums import run_albums
    result = run_albums([root])

    assert result["albums"] == 2
    assert result["album_photos"] == 3
    assert result["matched"] == 2
    assert result["unmatched"] == 1
    assert _links() == [
        ("Peru 2019", "a.png"),
        ("Peru 2019", "b.png"),
        ("Spotlight on Noa", "a.png"),
    ]
    with get_session() as s:
        peru_row = s.execute(select(Album).where(Album.folder_name == "Peru")).scalar_one()
    assert peru_row.album_date.startswith("2019-05-20")
    assert peru_row.access == "protected"
    assert peru_row.description is None
    assert peru_row.source == "google_takeout"
    assert peru_row.google_metadata["enrichments"][0]["narrativeEnrichment"]["text"] == "Day 1"


def test_albums_from_zip_and_rerun_is_idempotent(tmp_env, tmp_path):
    root, year, peru = _takeout(tmp_path)
    _import(tmp_env, year / "a.png", peru / "b.png")
    zip_path = tmp_path / "takeout-001.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        for f in root.rglob("*"):
            if f.is_file():
                zf.write(f, f.relative_to(tmp_path).as_posix())

    from app.indexer.albums import run_albums
    run_albums([zip_path])
    run_albums([zip_path, root])  # same album in two exports → one row

    with get_session() as s:
        assert s.query(Album).count() == 2
        assert s.query(PhotoAlbum).count() == 3


def test_albums_dry_run_writes_nothing(tmp_env, tmp_path):
    root, year, peru = _takeout(tmp_path)
    _import(tmp_env, year / "a.png")

    from app.indexer.albums import run_albums
    result = run_albums([root], dry_run=True)

    assert result["links"] == 2
    with get_session() as s:
        assert s.query(Album).count() == 0
        assert s.query(PhotoAlbum).count() == 0


def test_album_folder_rules():
    from app.indexer.albums import _album_folder
    assert _album_folder(("Takeout", "Google Photos", "Peru", "x.jpg")) == "Peru"
    assert _album_folder(("Takeout", "Google Photos", "Photos from 2019", "x.jpg")) is None
    assert _album_folder(("Takeout", "Google Photos", "x.jpg")) is None
    assert _album_folder(("x.jpg",)) is None


def test_rerun_without_metadata_keeps_album_fields(tmp_env, tmp_path):
    root, year, peru = _takeout(tmp_path)
    _import(tmp_env, year / "a.png", peru / "b.png")
    from app.indexer.albums import run_albums
    run_albums([root])

    (peru / "metadata.json").unlink()  # e.g. metadata sits in another zip
    run_albums([root])

    with get_session() as s:
        row = s.execute(select(Album).where(Album.folder_name == "Peru")).scalar_one()
    assert row.title == "Peru 2019"
    assert row.album_date.startswith("2019-05-20")
    assert row.google_metadata is not None


def test_localized_metadata_junk_and_tar(tmp_env, tmp_path):
    import tarfile

    gp = tmp_path / "Takeout" / "Google Fotos"
    album = gp / "Urlaub"
    album.mkdir(parents=True)
    make_png(album / "x.png")
    (album / "._x.png").write_bytes(b"appledouble")
    (album / "Metadaten.json").write_text(json.dumps({"title": "Urlaub 2020"}))
    (album / "x.png.json").write_text(json.dumps({"title": "x.png", "photoTakenTime": {}}))
    make_png(gp / "root.png")  # directly under the localized root: no album
    _import(tmp_env, album / "x.png")

    tar_path = tmp_path / "takeout-001.tgz"
    with tarfile.open(tar_path, "w:gz") as tf:
        tf.add(tmp_path / "Takeout", arcname="Takeout")

    from app.indexer.albums import run_albums
    result = run_albums([tar_path])

    assert result["albums"] == 1
    assert result["album_photos"] == 1
    assert result["matched"] == 1
    with get_session() as s:
        assert s.execute(select(Album.title)).scalar_one() == "Urlaub 2020"


def test_unsupported_file_and_bad_metadata(tmp_env, tmp_path):
    import pytest

    from app.indexer.albums import run_albums
    bad = tmp_path / "takeout.rar"
    bad.write_bytes(b"x")
    with pytest.raises(ValueError):
        run_albums([bad])

    album = tmp_path / "Takeout" / "Google Photos" / "Odd"
    album.mkdir(parents=True)
    make_png(album / "o.png")
    (album / "metadata.json").write_text("[]")
    result = run_albums([tmp_path / "Takeout"])
    assert result["albums"] == 1


def test_large_album_links_in_chunks(tmp_env, tmp_path, monkeypatch):
    import app.indexer.albums as albums_mod
    monkeypatch.setattr(albums_mod, "LINK_CHUNK", 2)
    root, year, peru = _takeout(tmp_path)
    for i in range(3):
        make_png(peru / f"extra{i}.png")
    _import(tmp_env, year / "a.png", peru / "b.png", *[peru / f"extra{i}.png" for i in range(3)])
    albums_mod.run_albums([root])
    with get_session() as s:
        assert s.query(PhotoAlbum).count() == 6


def test_albums_without_photos_in_db_are_not_saved(tmp_env, tmp_path):
    root, year, peru = _takeout(tmp_path)
    # Spotlight holds a.png and not_imported.png; import only b.png (Peru),
    # so Spotlight has no photos in the DB.
    _import(tmp_env, peru / "b.png")

    from app.indexer.albums import run_albums
    result = run_albums([root])

    assert result["albums"] == 2
    assert result["saved"] == 1
    assert result["skipped_empty"] == 1
    with get_session() as s:
        assert [a.folder_name for a in s.query(Album).all()] == ["Peru"]


def test_existing_empty_album_rows_are_removed(tmp_env, tmp_path):
    root, year, peru = _takeout(tmp_path)
    _import(tmp_env, peru / "b.png")
    from app.db import Album as A
    from app.indexer.albums import album_id_for, run_albums
    with get_session() as s:
        s.add(A(id=album_id_for("Thailand 2019"), folder_name="Thailand 2019",
                title="Thailand 2019", source="google_takeout"))
        s.commit()

    dry = run_albums([root], dry_run=True)
    assert dry["removed_empty"] == 1
    result = run_albums([root])
    assert result["removed_empty"] == 1
    with get_session() as s:
        assert s.query(A).filter(A.folder_name == "Thailand 2019").count() == 0


def test_dry_run_does_not_count_empty_row_this_run_would_fill(tmp_env, tmp_path):
    root, year, peru = _takeout(tmp_path)
    from app.db import Album as A
    from app.indexer.albums import album_id_for, run_albums
    _import(tmp_env, peru / "b.png")
    with get_session() as s:  # saved empty earlier, e.g. before export was merged
        s.add(A(id=album_id_for("Spotlight on Noa"), folder_name="Spotlight on Noa",
                title="Spotlight on Noa", source="google_takeout"))
        s.commit()
    _import(tmp_env, year / "a.png")  # the missing export gets merged

    assert run_albums([root], dry_run=True)["removed_empty"] == 0
    assert run_albums([root])["removed_empty"] == 0
    with get_session() as s:
        assert s.query(A).count() == 2


def test_run_over_other_takeout_keeps_earlier_albums(tmp_env, tmp_path):
    root, year, peru = _takeout(tmp_path / "first")
    _import(tmp_env, year / "a.png", peru / "b.png")
    from app.indexer.albums import run_albums
    run_albums([root])

    other = tmp_path / "second" / "Takeout" / "Google Photos" / "Other"
    other.mkdir(parents=True)
    make_png(other / "z.png")
    _import(tmp_env, other / "z.png")
    result = run_albums([tmp_path / "second" / "Takeout"])

    assert result["removed_empty"] == 0
    with get_session() as s:
        assert s.query(Album).count() == 3


def test_empty_rows_from_other_sources_are_kept(tmp_env, tmp_path):
    root, year, peru = _takeout(tmp_path)
    _import(tmp_env, peru / "b.png")
    from app.indexer.albums import run_albums
    with get_session() as s:
        s.add(Album(id="app_1", folder_name="made-in-app", title="New album", source="app"))
        s.commit()
    assert run_albums([root])["removed_empty"] == 0
    with get_session() as s:
        assert s.query(Album).filter(Album.id == "app_1").count() == 1
