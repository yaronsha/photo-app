"""Tests for app/indexer/sidecars.py — re-loading Takeout sidecars."""
import json
import shutil
import zipfile

from app.indexer.sidecars import match_sidecar

from .conftest import make_png


def _m(photo, names):
    r = match_sidecar(photo, set(names))
    return r[0] if r else None


def test_match_exact_names():
    assert match_sidecar("IMG_1.jpg", {"IMG_1.jpg.supplemental-metadata.json"}) == (
        "IMG_1.jpg.supplemental-metadata.json", True)
    assert match_sidecar("IMG_1.jpg", {"IMG_1.jpg.json"}) == ("IMG_1.jpg.json", True)


def test_match_duplicate_counter():
    jsons = {"7.jpg.supplemental-metadata.json", "7.jpg.supplemental-metadata(1).json"}
    assert _m("7(1).jpg", jsons) == "7.jpg.supplemental-metadata(1).json"
    assert _m("7.jpg", jsons) == "7.jpg.supplemental-metadata.json"
    assert _m("PIC00025(1).jpg", {"PIC00025.jpg(1).json"}) == "PIC00025.jpg(1).json"


def test_match_edited_copy_uses_original():
    assert _m("IMG_5-edited.jpg", {"IMG_5.jpg.supplemental-metadata.json"}) == (
        "IMG_5.jpg.supplemental-metadata.json")
    # Counter before or after "-edited".
    assert _m("IMG(1)-edited.jpg", {"IMG.jpg.supplemental-metadata(1).json"}) == (
        "IMG.jpg.supplemental-metadata(1).json")
    assert _m("IMG-edited(1).jpg", {"IMG.jpg.supplemental-metadata(1).json"}) == (
        "IMG.jpg.supplemental-metadata(1).json")


def test_match_truncated_suffix_and_name():
    assert match_sidecar("IMG_20190101_123456.jpg", {"IMG_20190101_123456.jpg.supplemental-me.json"}) == (
        "IMG_20190101_123456.jpg.supplemental-me.json", False)
    long = "5.9.198922072017_0013_scanned_from_grandmas_album.jpg"
    cut = long[:46] + ".json"  # Google keeps 51 characters
    assert _m(long, {cut}) == cut


def test_match_does_not_cross_photos():
    # IMG_1's sidecar must not be taken for IMG_12, nor a (1) sidecar for the plain photo.
    assert _m("IMG_12.jpg", {"IMG_1.jpg.supplemental-metadata.json"}) is None
    assert _m("7.jpg", {"7.jpg.supplemental-metadata(1).json"}) is None
    assert _m("IMG_1.jpg", {"IMG_12.jpg.supplemental-metadata.json"}) is None


def test_accept_match_uses_title():
    from app.indexer.sidecars import accept_match
    fuzzy = ("IMG_20190101_123456.jpg.supplemental-me.json", False)
    assert accept_match("IMG_20190101_123456.jpg", fuzzy, {"title": "IMG_20190101_123456.jpg"})
    assert not accept_match("IMG_20190101_123456.jpg", fuzzy, {"title": "other.jpg"})
    assert not accept_match("IMG_20190101_123456.jpg", fuzzy, {})  # no title: exact only
    assert accept_match("7(1).jpg", ("7.jpg.supplemental-metadata(1).json", True), {})
    assert not accept_match("7(1).jpg", ("7.jpg.supplemental-metadata(1).json", True), {"title": "8.jpg"})


def _takeout(tmp_path, name="Takeout"):
    folder = tmp_path / name / "Google Photos" / "Photos from 1964"
    folder.mkdir(parents=True)
    make_png(folder / "7(1).png")
    make_png(folder / "plain.png")
    make_png(folder / "broken.png")
    (folder / "7.png.supplemental-metadata(1).json").write_text(json.dumps(
        {"title": "7.png", "photoTakenTime": {"timestamp": "-168652800"}}))
    (folder / "plain.png.supplemental-metadata.json").write_text(json.dumps(
        {"title": "plain.png", "photoTakenTime": {"timestamp": "1577880000"}}))
    (folder / "broken.png.supplemental-metadata.json").write_text(json.dumps(
        {"title": "broken.png", "photoTakenTime": "123"}))
    return tmp_path / name, folder


def _import(tmp_env, *files):
    for f in files:
        shutil.copy(f, tmp_env["photos_dir"] / f.name)
    import app.indexer.scan as scan_mod
    scan_mod.run_scan()


def _stored(tmp_env):
    d = tmp_env["data_dir"] / "sidecars"
    return {p.stem: json.loads(p.read_text()) for p in d.glob("*.json")} if d.exists() else {}


def test_run_sidecars_dry_run_writes_nothing(tmp_env, tmp_path):
    root, folder = _takeout(tmp_path)
    _import(tmp_env, folder / "7(1).png", folder / "broken.png")

    from app.indexer.sidecars import run_sidecars
    result = run_sidecars([root], dry_run=True)

    # plain.png isn't in the DB; broken.png's sidecar is malformed and ignored.
    assert result["added"] == 1
    assert _stored(tmp_env) == {}


def test_run_sidecars_from_zip_split_across_parts(tmp_env, tmp_path):
    _root, folder = _takeout(tmp_path)
    _import(tmp_env, folder / "7(1).png", folder / "plain.png")
    # Takeout splits one folder across zips: photo in one, sidecar in another.
    z1 = tmp_path / "takeout-20250417T000000Z-001.zip"
    z2 = tmp_path / "takeout-20250417T000000Z-002.zip"
    rel = "Takeout/Google Photos/Photos from 1964/"
    with zipfile.ZipFile(z1, "w") as zf:
        zf.write(folder / "7(1).png", rel + "7(1).png")
        zf.write(folder / "plain.png", rel + "plain.png")
        zf.write(folder / "plain.png.supplemental-metadata.json",
                 rel + "plain.png.supplemental-metadata.json")
    with zipfile.ZipFile(z2, "w") as zf:
        zf.write(folder / "7.png.supplemental-metadata(1).json",
                 rel + "7.png.supplemental-metadata(1).json")

    from app.indexer.sidecars import run_sidecars
    result = run_sidecars([z1, z2])

    assert result["added"] == 2
    stored = _stored(tmp_env)
    assert sorted(d["photoTakenTime"]["timestamp"] for d in stored.values()) == [
        "-168652800", "1577880000"]

    # Re-run: nothing new. A later export with a corrected year replaces it.
    assert run_sidecars([z1, z2])["same"] == 2
    root2, folder2 = _takeout(tmp_path, "Takeout2")
    shutil.copy(folder / "7(1).png", folder2 / "7(1).png")
    (folder2 / "7.png.supplemental-metadata(1).json").write_text(json.dumps(
        {"title": "7.png", "photoTakenTime": {"timestamp": "-100000000"}}))
    result = run_sidecars([z1, z2, root2])
    assert result["replaced"] == 1 and result["date_changed"] == 1


def test_run_sidecars_keeps_exports_apart(tmp_env, tmp_path):
    """Same name in another export is another photo: no cross-matching."""
    a = tmp_path / "ExportA" / "Takeout" / "Google Photos" / "Photos from 2010"
    b = tmp_path / "ExportB" / "Takeout" / "Google Photos" / "Photos from 2010"
    a.mkdir(parents=True)
    b.mkdir(parents=True)
    make_png(a / "IMG_0001.png")
    (a / "IMG_0001.png.supplemental-metadata.json").write_text(json.dumps(
        {"title": "IMG_0001.png", "photoTakenTime": {"timestamp": "1262304000"}}))
    make_png(b / "IMG_0001.png")  # a different camera's file, same name
    (b / "IMG_0001.png.supplemental-metadata.json").write_text(json.dumps(
        {"title": "IMG_0001.png", "photoTakenTime": {"timestamp": "1280000000"}}))
    shutil.copy(a / "IMG_0001.png", tmp_env["photos_dir"] / "a.png")
    shutil.copy(b / "IMG_0001.png", tmp_env["photos_dir"] / "b.png")
    import app.indexer.scan as scan_mod
    scan_mod.run_scan()

    from app.indexer.sidecars import run_sidecars
    run_sidecars([tmp_path / "ExportA", tmp_path / "ExportB"])

    from app.db import Photo, get_session
    with get_session() as s:
        ids = {p.original_filename: p.id for p in s.query(Photo).all()}
    stored = _stored(tmp_env)
    assert stored[ids["a.png"]]["photoTakenTime"]["timestamp"] == "1262304000"
    assert stored[ids["b.png"]]["photoTakenTime"]["timestamp"] == "1280000000"


def test_run_sidecars_replaces_malformed_stored_copy(tmp_env, tmp_path):
    root, folder = _takeout(tmp_path)
    _import(tmp_env, folder / "plain.png")
    from app.db import Photo, get_session
    with get_session() as s:
        pid = s.query(Photo).one().id
    d = tmp_env["data_dir"] / "sidecars"
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{pid}.json").write_text(json.dumps({"photoTakenTime": "bad"}))

    from app.indexer.sidecars import run_sidecars
    result = run_sidecars([root])
    assert result["replaced"] == 1 and result["date_changed"] == 1
