"""Tests for app/indexer/sidecars.py — re-loading Takeout sidecars."""
import json
import shutil
import zipfile

from app.indexer.sidecars import match_sidecar

from .conftest import make_png


def test_match_exact_names():
    assert match_sidecar("IMG_1.jpg", {"IMG_1.jpg.supplemental-metadata.json"}) == (
        "IMG_1.jpg.supplemental-metadata.json"
    )
    assert match_sidecar("IMG_1.jpg", {"IMG_1.jpg.json"}) == "IMG_1.jpg.json"


def test_match_duplicate_counter():
    jsons = {"7.jpg.supplemental-metadata.json", "7.jpg.supplemental-metadata(1).json"}
    assert match_sidecar("7(1).jpg", jsons) == "7.jpg.supplemental-metadata(1).json"
    assert match_sidecar("7.jpg", jsons) == "7.jpg.supplemental-metadata.json"
    assert match_sidecar("PIC00025(1).jpg", {"PIC00025.jpg(1).json"}) == "PIC00025.jpg(1).json"


def test_match_edited_copy_uses_original():
    assert match_sidecar("IMG_5-edited.jpg", {"IMG_5.jpg.supplemental-metadata.json"}) == (
        "IMG_5.jpg.supplemental-metadata.json"
    )


def test_match_truncated_suffix_and_name():
    assert match_sidecar("IMG_20190101_123456.jpg", {"IMG_20190101_123456.jpg.supplemental-me.json"}) == (
        "IMG_20190101_123456.jpg.supplemental-me.json"
    )
    long = "5.9.198922072017_0013_scanned_from_grandmas_album.jpg"
    cut = long[:46] + ".json"  # Google keeps 51 characters
    assert match_sidecar(long, {cut}) == cut


def test_match_does_not_cross_photos():
    # IMG_1's sidecar must not be taken for IMG_12, nor a (1) sidecar for the plain photo.
    assert match_sidecar("IMG_12.jpg", {"IMG_1.jpg.supplemental-metadata.json"}) is None
    assert match_sidecar("7.jpg", {"7.jpg.supplemental-metadata(1).json"}) is None
    assert match_sidecar("IMG_1.jpg", {"IMG_12.jpg.supplemental-metadata.json"}) is None


def _takeout(tmp_path, name="Takeout"):
    folder = tmp_path / name / "Google Photos" / "Photos from 1964"
    folder.mkdir(parents=True)
    make_png(folder / "7(1).png")
    make_png(folder / "plain.png")
    (folder / "7.png.supplemental-metadata(1).json").write_text(json.dumps(
        {"title": "7.png", "photoTakenTime": {"timestamp": "-168652800"}}))
    (folder / "plain.png.supplemental-metadata.json").write_text(json.dumps(
        {"title": "plain.png", "photoTakenTime": {"timestamp": "1577880000"}}))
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
    _import(tmp_env, folder / "7(1).png")

    from app.indexer.sidecars import run_sidecars
    result = run_sidecars([root], dry_run=True)

    assert result["added"] == 1  # plain.png isn't in the DB
    assert _stored(tmp_env) == {}


def test_run_sidecars_from_zip_split_across_parts(tmp_env, tmp_path):
    _root, folder = _takeout(tmp_path)
    _import(tmp_env, folder / "7(1).png", folder / "plain.png")
    # Takeout splits one folder across zips: photo in one, sidecar in another.
    z1, z2 = tmp_path / "takeout-001.zip", tmp_path / "takeout-002.zip"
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
