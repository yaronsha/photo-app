import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.indexer.providers import openai as openai_mod

from .conftest import make_png


def _fake_client():
    msg = SimpleNamespace(content=json.dumps({"caption": "x"}))
    resp = SimpleNamespace(choices=[SimpleNamespace(message=msg)], usage=None)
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
