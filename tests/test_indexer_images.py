"""Indexer image decoding: HEIC per step, EXIF orientation for captions."""

import io

import pillow_heif
from PIL import Image


def _heic_bytes() -> bytes:
    buf = io.BytesIO()
    pillow_heif.from_pillow(Image.new("RGB", (1024, 768), "red")).save(buf, quality=50)
    return buf.getvalue()


def test_thumb_decodes_heic():
    from app.indexer.thumb import THUMB_SIZE, _make_thumb

    out = _make_thumb(_heic_bytes())
    assert max(Image.open(io.BytesIO(out)).size) == max(THUMB_SIZE)


def test_caption_resize_decodes_heic():
    from app.indexer.providers.openai import MAX_SIDE, _resize

    out, mime = _resize(_heic_bytes())
    assert mime == "image/jpeg"
    assert max(Image.open(io.BytesIO(out)).size) == MAX_SIDE


def test_caption_resize_applies_exif_orientation():
    from app.indexer.providers.openai import _resize

    # Landscape pixels tagged Orientation=6 (rotate 90 CW) display as portrait.
    exif = Image.Exif()
    exif[0x0112] = 6
    buf = io.BytesIO()
    Image.new("RGB", (800, 400), "blue").save(buf, "JPEG", exif=exif)
    out, _ = _resize(buf.getvalue())
    w, h = Image.open(io.BytesIO(out)).size
    assert h > w
