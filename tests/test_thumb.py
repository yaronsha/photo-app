"""Tests for app/indexer/thumb.py — pre-generated thumbnails."""
import io
import json
import sys
from datetime import datetime, timezone

from PIL import Image

from app.db import Photo, get_session, init_schema

from .conftest import make_png


def _seed(tmp_env, photo_id: str, hidden: bool = False, scanned: bool = True) -> None:
    rel = f"photos/{photo_id}.png"
    make_png(tmp_env["data_dir"] / rel)
    init_schema()
    now = datetime.now(timezone.utc).isoformat()
    with get_session() as s:
        s.add(Photo(
            id=photo_id,
            storage_path=rel,
            original_filename=f"{photo_id}.png",
            scan_indexed_at=now if scanned else None,
            hidden_at=now if hidden else None,
        ))
        s.commit()


def _thumb(tmp_env, photo_id: str):
    return tmp_env["data_dir"] / "thumbs" / f"{photo_id}.jpg"


def test_generates_and_skips_existing(tmp_env):
    from app.indexer.thumb import run_thumb

    _seed(tmp_env, "a" * 16)
    _seed(tmp_env, "b" * 16)
    assert run_thumb(workers=2) == 2
    assert Image.open(_thumb(tmp_env, "a" * 16)).format == "JPEG"
    # Second run finds both stored.
    assert run_thumb(workers=2) == 0
    assert run_thumb(reindex=True, workers=1) == 2


def test_hidden_and_unscanned_photos_get_no_thumb(tmp_env):
    from app.indexer.thumb import run_thumb

    _seed(tmp_env, "c" * 16, hidden=True)
    _seed(tmp_env, "d" * 16, scanned=False)
    assert run_thumb() == 0
    assert not _thumb(tmp_env, "c" * 16).exists()
    assert not _thumb(tmp_env, "d" * 16).exists()


def test_photo_ids_limits_the_run(tmp_env):
    from app.indexer.thumb import run_thumb

    _seed(tmp_env, "e" * 16)
    _seed(tmp_env, "f" * 16)
    assert run_thumb(photo_ids=["e" * 16, "e" * 16]) == 1
    assert _thumb(tmp_env, "e" * 16).exists()
    assert not _thumb(tmp_env, "f" * 16).exists()
    assert run_thumb(photo_ids=[]) == 0


def test_missing_and_undecodable_sources_are_skipped(tmp_env):
    from app.indexer.thumb import run_thumb

    _seed(tmp_env, "1" * 16)
    (tmp_env["data_dir"] / "photos" / f"{'1' * 16}.png").unlink()
    _seed(tmp_env, "2" * 16)
    (tmp_env["data_dir"] / "photos" / f"{'2' * 16}.png").write_bytes(b"not an image")
    assert run_thumb() == 0


def test_large_jpeg_is_shrunk_to_thumb_size(tmp_env):
    from app.indexer.thumb import THUMB_SIZE, _make_thumb

    buf = io.BytesIO()
    Image.new("RGB", (4000, 3000), "green").save(buf, "JPEG")
    out = Image.open(io.BytesIO(_make_thumb(buf.getvalue())))
    assert out.size == (400, 300)
    assert max(out.size) == max(THUMB_SIZE)


def test_merge_makes_thumbs_for_new_photos(tmp_env, tmp_path, monkeypatch):
    folder = tmp_path / "Takeout" / "Photos from 2018"
    folder.mkdir(parents=True)
    make_png(folder / "img.png")
    (folder / "img.png.supplemental-metadata.json").write_text(
        json.dumps({"photoTakenTime": {"timestamp": "1530000000"}})
    )

    from app.indexer import cli

    monkeypatch.setattr(
        sys, "argv",
        ["photos-index", "--step", "merge", "--workers", "1", "--folders", str(tmp_path / "Takeout")],
    )
    cli.main()

    thumbs = list((tmp_env["data_dir"] / "thumbs").glob("*.jpg"))
    assert len(thumbs) == 1


def test_photo_hidden_during_run_loses_its_thumb(tmp_env, monkeypatch):
    from app.indexer import thumb as thumb_mod
    from app.storage import get_storage

    pid = "3" * 16
    _seed(tmp_env, pid)
    storage = get_storage()
    real_write = storage.write_bytes

    def write_then_hide(key, data, content_type=None):
        real_write(key, data, content_type)
        with get_session() as s:
            s.get(Photo, pid).hidden_at = datetime.now(timezone.utc).isoformat()
            s.commit()

    monkeypatch.setattr(storage, "write_bytes", write_then_hide)
    assert thumb_mod.run_thumb(workers=1) == 0
    assert not _thumb(tmp_env, pid).exists()


def test_stored_thumbs_of_hidden_photos_are_swept(tmp_env):
    from app.indexer.thumb import run_thumb

    pid = "4" * 16
    _seed(tmp_env, pid, hidden=True)
    _thumb(tmp_env, pid).parent.mkdir(parents=True, exist_ok=True)
    _thumb(tmp_env, pid).write_bytes(b"old-thumb")
    run_thumb()
    assert not _thumb(tmp_env, pid).exists()


def test_refuses_r2_storage_with_sqlite_db(tmp_env, monkeypatch):
    import pytest

    from app.indexer import thumb as thumb_mod
    from app.storage.r2 import R2Storage

    init_schema()
    fake_r2 = R2Storage.__new__(R2Storage)
    monkeypatch.setattr(thumb_mod, "get_storage", lambda: fake_r2)
    with pytest.raises(RuntimeError, match="prod DATABASE_URL"):
        thumb_mod.run_thumb()


def test_local_write_leaves_no_temp_files(tmp_env):
    from app.storage import get_storage

    storage = get_storage()
    storage.write_bytes("thumbs/x.jpg", b"one")
    storage.write_bytes("thumbs/x.jpg", b"two")
    folder = tmp_env["data_dir"] / "thumbs"
    assert (folder / "x.jpg").read_bytes() == b"two"
    assert [p.name for p in folder.iterdir()] == ["x.jpg"]
