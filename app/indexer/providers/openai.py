import asyncio
import base64
import io
import json
import time

from openai import AsyncOpenAI, OpenAI
from PIL import Image, ImageOps

from ...config import get_settings

_async_client: AsyncOpenAI | None = None
_sync_client: OpenAI | None = None


def _get_async_client() -> AsyncOpenAI:
    global _async_client
    if _async_client is None:
        _async_client = AsyncOpenAI(api_key=get_settings().openai_api_key)
    return _async_client


def _get_sync_client() -> OpenAI:
    global _sync_client
    if _sync_client is None:
        _sync_client = OpenAI(api_key=get_settings().openai_api_key)
    return _sync_client


MAX_SIDE = 512


def _resize(data: bytes) -> tuple[bytes, str]:
    # Apply the EXIF Orientation tag (like the thumb paths) so phone photos
    # stored sideways reach the model upright.
    img = ImageOps.exif_transpose(Image.open(io.BytesIO(data))).convert("RGB")
    img.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=85)
    return out.getvalue(), "image/jpeg"


PHOTO_ATTRIBUTES_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "caption",
        "tags",
        "activities",
        "content_type",
        "subject_type",
        "primary_focus",
        "indoor_outdoor",
        "setting_type",
        "sharpness",
        "face_clarity_score",
        "color_mode",
        "photo_source",
        "estimated_decade",
    ],
    "properties": {
        "caption": {"type": "string"},
        "tags": {"type": "array", "items": {"type": "string"}, "maxItems": 8},
        "activities": {"type": "array", "items": {"type": "string"}, "maxItems": 5},
        "content_type": {"enum": ["photo", "document", "other"]},
        "subject_type": {
            "enum": [
                "portrait",
                "group",
                "candid_people",
                "landscape",
                "cityscape",
                "food",
                "object",
                "pet",
                "mixed",
                "other",
                "unclear",
            ]
        },
        "primary_focus": {"enum": ["people", "place", "object", "activity", "unclear"]},
        "indoor_outdoor": {"enum": ["indoor", "outdoor", "mixed", "unclear"]},
        "setting_type": {
            "enum": [
                "domestic_interior",
                "restaurant_cafe",
                "nature",
                "beach",
                "urban_street",
                "landmark",
                "event_venue",
                "vehicle",
                "workplace",
                "other",
                "unclear",
            ]
        },
        "sharpness": {"enum": ["sharp", "slightly_blurry", "very_blurry"]},
        "face_clarity_score": {
            "type": ["integer", "null"],
            "minimum": 1,
            "maximum": 5,
        },
        "color_mode": {"enum": ["color", "black_and_white", "sepia_toned", "unclear"]},
        "photo_source": {"enum": ["digital", "print_reproduction", "unclear"]},
        "estimated_decade": {
            "type": ["integer", "null"],
            "minimum": 1880,
            "maximum": 2029,
        },
    },
}


_PROMPT_TEMPLATE = (
    "You are tagging a family photo. Use the exact JSON schema enums.\n"
    "{location_line}"
    "General rule: when uncertain, prefer \"other\" / null / empty list — "
    "EXCEPT where a field below overrides this rule.\n"
    "\n"
    "caption:\n"
    "- One descriptive sentence. Do NOT name people.\n"
    "- When visible, name context-defining elements: religious objects "
    "(tallit, tefillin, prayer books, crosses, kippah), ritual or "
    "ceremonial activity, military uniforms, cultural signage "
    "(Hebrew, Arabic), event setting cues. Do not omit these.\n"
    "- If content_type=document, briefly say what kind (receipt, "
    "screenshot, scan, etc.).\n"
    "- If the photo is black-and-white or sepia, or is an old printed "
    "photo, say so in the caption (e.g. \"An old black-and-white photo "
    "of ...\").\n"
    "\n"
    "tags: <=8 short scene/object/mood words. No names. No action verbs. "
    "Include cultural / religious / military context words when visible "
    "(e.g. synagogue, ceremony, soldier, uniform, hebrew, prayer_shawl).\n"
    "\n"
    "activities: visible ongoing actions as verbs only "
    "(dancing, eating, swimming, praying, marching). Empty list if posed "
    "or no clear action.\n"
    "\n"
    "subject_type: classify by human presence first. This OVERRIDES the "
    "general \"prefer unclear\" rule.\n"
    "- 2+ people visible -> \"group\"\n"
    "- 1 person posed or centered -> \"portrait\"\n"
    "- 1+ people mid-action or unposed -> \"candid_people\"\n"
    "- No people, scenery dominant -> \"landscape\" or \"cityscape\"\n"
    "- No people, single subject dominant -> \"food\" / \"object\" / \"pet\"\n"
    "- Use \"unclear\" ONLY when you cannot tell whether humans are "
    "present at all. Do not use \"unclear\" because the pose is "
    "non-frontal or the composition is mixed.\n"
    "\n"
    "face_clarity_score: rate 1-5 whenever any face structure is visible. "
    "This OVERRIDES the general \"prefer null\" rule. Use null ONLY when "
    "no face is present at all.\n"
    "- 5: features sharp; eye color and expression readable\n"
    "- 4: face clearly recognizable; some softness\n"
    "- 3: face shape clear; features fuzzy\n"
    "- 2: face presence visible; features mostly indistinct\n"
    "- 1: barely face-shaped\n"
    "\n"
    "setting_type: pick the closest physical-environment match.\n"
    "- Use \"event_venue\" for ceremonies, gatherings, public events, "
    "and military / institutional event spaces — even when outdoors.\n"
    "- Hotel rooms (including bathrooms) -> \"domestic_interior\", "
    "not \"workplace\".\n"
    "- Use \"other\" only when no enum value plausibly fits.\n"
    "\n"
    "color_mode: the photo's own colors.\n"
    "- \"black_and_white\": monochrome/greyscale image.\n"
    "- \"sepia_toned\": monochrome with a brown/yellow tone (old print).\n"
    "- \"color\": any real colors, including faded old color prints.\n"
    "- A color photo of grey or snowy scenery is still \"color\". A modern "
    "photo with a black-and-white filter is \"black_and_white\".\n"
    "\n"
    "photo_source:\n"
    "- \"print_reproduction\": a photo or scan of a physical printed photo "
    "(visible print border, white or scalloped edge, paper texture, "
    "glare on glossy paper, album page, faded or color-cast print).\n"
    "- \"digital\": taken directly with a digital camera or phone.\n"
    "- \"unclear\" when you cannot tell.\n"
    "\n"
    "estimated_decade: the decade the original scene was photographed, "
    "judged from clothing, hairstyles, cars, print style and image quality "
    "(e.g. 1960). null when there are no clues. For ordinary modern digital "
    "photos use 2000, 2010 or 2020 as best fits."
)


class OpenAIProvider:
    async def caption(self, image_data: bytes, location_hint: str | None = None) -> dict:
        # Decode + resize is CPU-heavy (HEIC especially); keep it off the event loop.
        data, mime = await asyncio.to_thread(_resize, image_data)
        b64 = base64.b64encode(data).decode()

        location_line = (
            f"Location hint: {location_hint}. If you can identify the specific place, "
            f"mention it in the caption.\n"
            if location_hint
            else ""
        )
        prompt = _PROMPT_TEMPLATE.format(location_line=location_line)

        settings = get_settings()
        model = settings.caption_model
        effort = settings.caption_reasoning_effort
        # effort=None: non-reasoning model -> omit reasoning_effort, send temperature.
        # effort="none": reasoning model with reasoning off -> temperature allowed.
        # Any other effort: reasoning models reject temperature, so omit it.
        extra: dict[str, object] = {}
        if effort is not None:
            extra["reasoning_effort"] = effort
        if effort in (None, "none"):
            extra["temperature"] = 0
        t0 = time.monotonic()
        resp = await _get_async_client().chat.completions.create(
            model=model,
            **extra,
            max_completion_tokens=400,
            response_format={
                "type": "json_schema",
                "json_schema": {
                    "name": "photo_attributes",
                    "strict": True,
                    "schema": PHOTO_ATTRIBUTES_SCHEMA,
                },
            },
            messages=[
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": f"data:{mime};base64,{b64}",
                                "detail": "low",
                            },
                        },
                        {"type": "text", "text": prompt},
                    ],
                }
            ],
        )
        elapsed = time.monotonic() - t0
        usage = resp.usage
        print(
            f"  [{elapsed:.1f}s]"
            + (f" loc={location_hint}" if location_hint else "")
            + (
                f" | tokens in={usage.prompt_tokens} out={usage.completion_tokens}"
                if usage
                else ""
            )
        )

        choice = resp.choices[0]
        text = choice.message.content
        # Raise (photo is skipped and retried next run) rather than return a
        # partial dict: a truncated reply, e.g. reasoning tokens eating the
        # 400-token cap, would otherwise surface as a KeyError in caption.py.
        if choice.finish_reason != "stop" or not text:
            raise ValueError(
                f"incomplete caption response: finish_reason={choice.finish_reason!r}, "
                f"content_len={len(text or '')}"
            )
        return json.loads(text)

    def embed(self, text: str) -> list[float]:
        model = get_settings().embed_model
        resp = _get_sync_client().embeddings.create(model=model, input=text)
        return resp.data[0].embedding
