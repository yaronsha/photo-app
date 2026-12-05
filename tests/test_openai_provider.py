import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.indexer.providers import openai as openai_mod

from .conftest import make_png

_OK_CONTENT = json.dumps({"caption": "x"})


def _fake_client(content=_OK_CONTENT, finish_reason="stop", usage=None):
    msg = SimpleNamespace(content=content)
    resp = SimpleNamespace(
        choices=[SimpleNamespace(message=msg, finish_reason=finish_reason)], usage=usage
    )
    client = MagicMock()
    client.chat.completions.create = AsyncMock(return_value=resp)
    return client


def _png_bytes(tmp_path):
    p = tmp_path / "p.png"
    make_png(p)
    return p.read_bytes()


@pytest.mark.parametrize(
    "effort, expect_effort, expect_temp",
    [
        ("none", "none", True),
        ("low", "low", False),
        (None, None, True),
    ],
)
def test_caption_request_params(tmp_path, effort, expect_effort, expect_temp):
    settings = SimpleNamespace(caption_model="gpt-6-luna", caption_reasoning_effort=effort)
    client = _fake_client()
    with patch.object(openai_mod, "get_settings", return_value=settings), patch.object(
        openai_mod, "_get_async_client", return_value=client
    ):
        out = asyncio.run(openai_mod.OpenAIProvider().caption(_png_bytes(tmp_path)))

    assert out == {"caption": "x"}
    kwargs = client.chat.completions.create.call_args.kwargs
    assert kwargs["model"] == "gpt-6-luna"
    assert kwargs.get("reasoning_effort") == expect_effort
    assert ("temperature" in kwargs) is expect_temp
    assert kwargs["response_format"]["json_schema"]["strict"] is True


def _run(tmp_path, client, effort="none"):
    settings = SimpleNamespace(caption_model="gpt-6-luna", caption_reasoning_effort=effort)
    with patch.object(openai_mod, "get_settings", return_value=settings), patch.object(
        openai_mod, "_get_async_client", return_value=client
    ):
        return asyncio.run(openai_mod.OpenAIProvider().caption(_png_bytes(tmp_path)))


def test_caption_logs_usage(tmp_path, capsys):
    usage = SimpleNamespace(prompt_tokens=120, completion_tokens=80)
    assert _run(tmp_path, _fake_client(usage=usage)) == {"caption": "x"}
    assert "tokens in=120 out=80" in capsys.readouterr().out


@pytest.mark.parametrize(
    "content, finish_reason",
    [
        ("", "length"),
        (None, "stop"),
        ('{"caption": "trunc', "length"),
    ],
)
def test_caption_incomplete_response_raises(tmp_path, content, finish_reason):
    client = _fake_client(content=content, finish_reason=finish_reason)
    with pytest.raises(ValueError, match="incomplete caption response"):
        _run(tmp_path, client, effort="low")


def test_reasoning_effort_validated():
    from pydantic import ValidationError

    from app.config import Settings

    with pytest.raises(ValidationError):
        Settings(family_name="x", data_dir="/tmp", caption_reasoning_effort="minimal")
    assert Settings(family_name="x", data_dir="/tmp", caption_reasoning_effort=None).caption_reasoning_effort is None


def test_resize_decodes_heic():
    import io

    import pillow_heif
    from PIL import Image

    from app.indexer.providers.openai import MAX_SIDE, _resize

    buf = io.BytesIO()
    pillow_heif.from_pillow(Image.new("RGB", (1024, 768), "red")).save(buf, quality=50)
    out, mime = _resize(buf.getvalue())
    assert mime == "image/jpeg"
    assert max(Image.open(io.BytesIO(out)).size) == MAX_SIDE
