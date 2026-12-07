import asyncio
import io
import logging
import re
import os
import weakref
from datetime import date, datetime, timezone
from pathlib import Path

import anyio
from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.staticfiles import StaticFiles
from PIL import Image, ImageOps
from sqlalchemy import select

from ..config import get_settings
from ..db import Person, Photo, PhotoPerson, get_session, init_schema
from ..search import albums as album_queries
from ..search.query import search as do_search
from ..storage import get_storage
from ..storage.base import KeyNotFound
from .auth import _auth_enabled, is_admin, require_admin, require_auth, require_cron
from .logging_config import configure_logging

# Must run before uvicorn wires its own handlers.
configure_logging()
logger = logging.getLogger("app.api")


def _validate_iso_date(value: str | None, field: str) -> str | None:
    if value is None or value == "":
        return None
    try:
        date.fromisoformat(value)
    except ValueError:
        raise HTTPException(status_code=400, detail=f"invalid {field}: expected YYYY-MM-DD")
    return value

app = FastAPI(title="Family Photos")


@app.exception_handler(Exception)
async def _unhandled_exc(request: Request, exc: Exception) -> JSONResponse:
    """Log unhandled errors with request context, return an opaque 500."""
    logger.exception(
        "unhandled request error",
        extra={"path": request.url.path, "method": request.method},
    )
    return JSONResponse(status_code=500, content={"detail": "internal server error"})

_WEB_DIR = Path(__file__).parent.parent / "web"
_DIST_DIR = _WEB_DIR / "dist"
_FRONTEND_NOT_BUILT_HTML = (
    "<!doctype html><meta charset=utf-8><title>Frontend not built</title>"
    "<body style='font-family:sans-serif;padding:2rem'>"
    "<h1>Frontend not built</h1>"
    "<p>Run <code>cd app/web && npm install && npm run build</code> "
    "then reload.</p></body>"
)


def _ensure_dist() -> None:
    """Ensure app/web/dist/index.html exists.

    Prod fails loud: if the frontend is not built, raise at import so the
    deploy never silently serves a placeholder. Tests / local dev opt out
    by setting FAMILY_PHOTOS_ALLOW_MISSING_FRONTEND=1, which writes a
    visible "frontend not built" stub instead.
    """
    index = _DIST_DIR / "index.html"
    if index.exists():
        return
    if os.environ.get("FAMILY_PHOTOS_ALLOW_MISSING_FRONTEND") != "1":
        raise RuntimeError(
            f"Frontend not built: {index} missing. "
            "Run `cd app/web && npm install && npm run build`, "
            "or set FAMILY_PHOTOS_ALLOW_MISSING_FRONTEND=1 for dev/test."
        )
    _DIST_DIR.mkdir(parents=True, exist_ok=True)
    index.write_text(_FRONTEND_NOT_BUILT_HTML, encoding="utf-8")


_ensure_dist()


@app.on_event("startup")
def startup():
    init_schema()
    settings = get_settings()
    # Local-dev scratch dirs only. With STORAGE_BACKEND=r2 these are unused,
    # and the host FS may be read-only — skip to avoid crashing startup on an
    # mkdir against a read-only path. (Container serves API-only with R2.)
    if settings.storage_backend == "local":
        (settings.data_dir / "photos").mkdir(parents=True, exist_ok=True)
        (settings.data_dir / "thumbs").mkdir(parents=True, exist_ok=True)


@app.get("/people")
def people_endpoint(_user=Depends(require_auth)):
    return [{"id": p.id, "name": p.name} for p in get_settings().people]


@app.get("/search")
def search_endpoint(
    q: str | None = Query(None),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    date_from: str | None = Query(None),
    date_to: str | None = Query(None),
    person_id: list[str] = Query(default=[]),
    people_mode: str = Query("any"),
    include_docs: bool = Query(False),
    hidden: str = Query("exclude"),
    album_id: str | None = Query(None),
    claims: dict = Depends(require_auth),
):
    lo = _validate_iso_date(date_from, "date_from")
    hi = _validate_iso_date(date_to, "date_to")
    if people_mode not in ("any", "all"):
        raise HTTPException(status_code=400, detail="people_mode must be 'any' or 'all'")
    if hidden not in ("exclude", "only"):
        raise HTTPException(status_code=400, detail="hidden must be 'exclude' or 'only'")
    if hidden == "only" and not is_admin(claims):
        raise HTTPException(status_code=403, detail="admin only")
    results, has_more = do_search(
        q,
        limit=limit,
        offset=offset,
        date_from=lo,
        date_to=hi,
        person_ids=person_id or None,
        people_mode=people_mode,
        include_docs=include_docs,
        hidden=hidden,
        album_id=album_id or None,
    )
    return {"results": [_result_json(r) for r in results], "has_more": has_more}


def _result_json(r) -> dict:
    return {
        "id": r.id,
        "caption": r.caption,
        "taken_at": r.taken_at,
        "thumb_url": f"/thumb/{r.id}",
        "score": r.score,
        "location_name": r.location_name,
        "tags": r.tags or [],
        "people": r.people or [],
        "activities": r.activities or [],
        "content_type": r.content_type,
        "subject_type": r.subject_type,
        "setting_type": r.setting_type,
        "sharpness": r.sharpness,
        "face_clarity_score": r.face_clarity_score,
        "primary_focus": r.primary_focus,
        "indoor_outdoor": r.indoor_outdoor,
        "hidden": r.hidden,
    }


_DAY = re.compile(r"\d{4}-\d{2}-\d{2}")


# Album endpoints live under /api/ because /albums is a frontend route
# (the Worker sends /api/* to the container, everything else to the SPA).
@app.get("/api/albums")
def albums_endpoint(_claims: dict = Depends(require_auth)):
    with get_session() as session:
        return album_queries.list_albums(session)


@app.get("/api/albums/{album_id}")
def album_endpoint(album_id: str, _claims: dict = Depends(require_auth)):
    with get_session() as session:
        album = album_queries.get_album(session, album_id)
    if album is None:
        raise HTTPException(status_code=404, detail="Album not found")
    return album


@app.get("/api/albums/{album_id}/photos")
def album_photos_endpoint(
    album_id: str,
    day: str | None = Query(None),
    limit: int = Query(100, ge=1, le=200),
    offset: int = Query(0, ge=0),
    _claims: dict = Depends(require_auth),
):
    if day and not _DAY.fullmatch(day):
        raise HTTPException(status_code=400, detail="invalid day: expected YYYY-MM-DD")
    day = _validate_iso_date(day, "day")
    with get_session() as session:
        results, has_more = album_queries.album_photos(
            session, album_id, day=day, limit=limit, offset=offset
        )
    return {"results": [_result_json(r) for r in results], "has_more": has_more}


@app.get("/thumb/{photo_id}")
async def thumb(photo_id: str, claims: dict = Depends(require_auth)):
    # Async on purpose: a page of photos without stored thumbs (e.g. an album
    # page) sends dozens of these at once. Waiting for a decode slot must not
    # hold a threadpool thread, or /search and the rest of the API stall
    # behind the queue. Blocking calls run in the threadpool one at a time.
    def _lookup():
        with get_session() as session:
            return session.get(Photo, photo_id)

    db_photo = await run_in_threadpool(_lookup)

    if db_photo is None or not _can_see(db_photo, claims):
        raise HTTPException(status_code=404, detail="Photo not found")

    _check_key(db_photo.storage_path)
    storage = get_storage()
    thumb_key = f"thumbs/{photo_id}.jpg"
    src_key = db_photo.storage_path

    if db_photo.hidden_at is not None:
        # Admin viewing a hidden photo. Never write its thumb to storage:
        # the Worker serves thumbs/ straight from R2 to any allowed user.
        try:
            thumb_bytes = await anyio.to_thread.run_sync(
                lambda: _make_thumb(storage.read_bytes(src_key)),
                limiter=_thumb_gen_limiter(),
            )
        except KeyNotFound:
            raise HTTPException(status_code=404, detail="Photo bytes not found")
        except Exception as exc:
            raise _storage_error(exc, photo_id, "thumb_hidden")
        return Response(
            thumb_bytes,
            media_type="image/jpeg",
            headers={"Cache-Control": "private, no-store"},
        )

    def _generate() -> bytes | None:
        # Runs inside a decode slot: read + decode only, the memory-heavy part.
        # Another request may have made the thumb while this one waited.
        if storage.exists(thumb_key):
            return None
        return _make_thumb(storage.read_bytes(src_key))

    try:
        if not await run_in_threadpool(storage.exists, thumb_key):
            thumb_bytes = await anyio.to_thread.run_sync(
                _generate, limiter=_thumb_gen_limiter()
            )
            if thumb_bytes is not None:
                # Upload outside the decode slot so slow writes don't hold it.
                await run_in_threadpool(
                    storage.write_bytes, thumb_key, thumb_bytes, "image/jpeg"
                )
        url = await run_in_threadpool(storage.presign_get, thumb_key, expires=3600)
        return RedirectResponse(url, status_code=302)
    except KeyNotFound:
        raise HTTPException(status_code=404, detail="Photo bytes not found")
    except HTTPException:
        raise
    except Exception as exc:
        raise _storage_error(exc, photo_id, "thumb")


@app.get("/photo/{photo_id}/info")
def photo_info(photo_id: str, claims: dict = Depends(require_auth)):
    with get_session() as session:
        photo = session.get(Photo, photo_id)
        if photo is None or not _can_see(photo, claims):
            raise HTTPException(status_code=404, detail="Photo not found")

        people_rows = session.execute(
            select(Person.id, Person.name)
            .join(PhotoPerson, PhotoPerson.person_id == Person.id)
            .where(PhotoPerson.photo_id == photo_id)
        ).all()
        albums = album_queries.albums_for_photo(session, photo_id)

        return {
            "id": photo_id,
            "caption": photo.caption,
            "taken_at": photo.taken_at,
            "location_name": photo.location_name,
            "description": photo.description,
            "tags": photo.tags or [],
            "people": [{"id": pid, "name": pname} for pid, pname in people_rows],
            "activities": photo.activities or [],
            "content_type": photo.content_type,
            "subject_type": photo.subject_type,
            "primary_focus": photo.primary_focus,
            "indoor_outdoor": photo.indoor_outdoor,
            "setting_type": photo.setting_type,
            "sharpness": photo.sharpness,
            "face_clarity_score": photo.face_clarity_score,
            "hidden": photo.hidden_at is not None,
            "albums": albums,
        }


@app.get("/photo/{photo_id}")
def photo(photo_id: str, claims: dict = Depends(require_auth)):
    with get_session() as session:
        db_photo = session.get(Photo, photo_id)

    if db_photo is None or not _can_see(db_photo, claims):
        raise HTTPException(status_code=404, detail="Photo not found")

    key = db_photo.storage_path
    _check_key(key)
    storage = get_storage()
    try:
        if not storage.exists(key):
            raise HTTPException(status_code=404, detail="Photo bytes not found")
        url = storage.presign_get(key, expires=3600)
        return RedirectResponse(url, status_code=302)
    except HTTPException:
        raise
    except KeyNotFound:
        raise HTTPException(status_code=404, detail="Photo bytes not found")
    except Exception as exc:
        raise _storage_error(exc, photo_id, "photo")


def _storage_error(exc: Exception, photo_id: str, op: str) -> HTTPException:
    """Log why a storage call failed, then return the opaque 502 to raise.

    Without this the real cause (e.g. R2 rejecting the container's S3 keys)
    never reaches the logs. Logs the S3 error code and HTTP status when the
    backend gives one; never the key material.
    """
    response = getattr(exc, "response", None)
    if not isinstance(response, dict):
        # e.g. requests/httpx put a Response object here; don't let the
        # error path itself raise and turn the 502 into a 500.
        response = {}
    logger.exception(
        "storage backend error",
        extra={
            "photo_id": photo_id,
            "op": op,
            "error_type": type(exc).__name__,
            "error_code": response.get("Error", {}).get("Code"),
            "http_status": response.get("ResponseMetadata", {}).get("HTTPStatusCode"),
        },
    )
    return HTTPException(status_code=502, detail="Storage backend error")


def _can_see(photo: Photo, claims: dict) -> bool:
    """Hidden photos look like they don't exist (404) to non-admins."""
    return photo.hidden_at is None or is_admin(claims)


def _set_hidden(photo_id: str, hidden: bool, claims: dict) -> dict:
    # One short transaction: no network or LLM work inside.
    with get_session() as session:
        photo = session.get(Photo, photo_id)
        if photo is None:
            raise HTTPException(status_code=404, detail="Photo not found")
        if hidden:
            if photo.hidden_at is None:
                photo.hidden_at = datetime.now(timezone.utc).isoformat()
                photo.hidden_by = claims.get("email")
        else:
            photo.hidden_at = None
            photo.hidden_by = None
        result = {"id": photo_id, "hidden": photo.hidden_at is not None}
    if hidden:
        _drop_stored_thumb(photo_id)
    logger.info(
        "photo hide toggled",
        extra={"photo_id": photo_id, "hidden": hidden, "by": claims.get("email")},
    )
    return result


def _drop_stored_thumb(photo_id: str) -> None:
    """Delete the stored thumbnail so the Worker's R2 fast path can't serve
    it; requests then fall through to the container, which 404s for
    non-admins. Unhide regenerates it on demand. Best-effort: the hide
    itself already committed. The Worker also purges its edge-cache entry
    after a successful hide (worker/index.ts)."""
    try:
        get_storage().delete(f"thumbs/{photo_id}.jpg")
    except KeyNotFound:
        pass
    except Exception:
        logger.exception("hide: failed to delete stored thumb", extra={"photo_id": photo_id})


@app.post("/photo/{photo_id}/hide")
def hide_photo(photo_id: str, claims: dict = Depends(require_admin)):
    """Admin only. Hide a photo from every non-admin. Idempotent."""
    return _set_hidden(photo_id, True, claims)


@app.post("/photo/{photo_id}/unhide")
def unhide_photo(photo_id: str, claims: dict = Depends(require_admin)):
    """Admin only. Make a hidden photo visible again. Idempotent."""
    return _set_hidden(photo_id, False, claims)


@app.post("/auth/exchange")
def auth_exchange(claims: dict = Depends(require_auth)):
    """Cookie-exchange path (fallback for proxy mode); not used by default
    signed-URL redirect flow but exposed so frontend can opt in.
    """
    return {"ok": True, "email": claims.get("email")}


@app.get("/api/me")
def me(claims: dict = Depends(require_auth)):
    """Return the caller's authenticated identity. Useful for frontend sanity check."""
    return {
        "email": claims.get("email"),
        "sub": claims.get("sub"),
        "auth_enabled": _auth_enabled(),
        "is_admin": is_admin(claims),
    }


# `require_cron` is exported here so phase 4 (compute refactor) can attach
# it to `/api/index-batch` without re-importing auth machinery.
__all__ = ["app", "require_cron"]


# storage_path is written by our own indexer, but treat it as untrusted in case
# a row was hand-edited or restored from a stale dump. Reject anything that
# isn't a clean key under the photos/ namespace.
def _check_key(key: str | None) -> None:
    if not key:
        raise HTTPException(status_code=404, detail="Photo not found")
    if not key.startswith("photos/"):
        raise HTTPException(status_code=403, detail="Access denied")
    if ".." in key.split("/"):
        raise HTTPException(status_code=403, detail="Access denied")
    if "\\" in key:
        raise HTTPException(status_code=403, detail="Access denied")


# HEIC originals (merge.py accepts .heic) reach _make_thumb when a thumb is
# generated on demand. Pillow needs the HEIF opener registered to decode them;
# scan.py does this for the indexer, but the API serving path imports neither.
# Best-effort: if pillow-heif is absent, JPEG/PNG thumbs still work.
try:
    import pillow_heif

    pillow_heif.register_heif_opener()
except ImportError:
    pass


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name, "")
    try:
        value = int(raw) if raw.strip() else default
    except ValueError:
        logger.warning("%s=%r is not a whole number; using %d", name, raw, default)
        value = default
    return max(minimum, value)


# On-demand thumbnail generation decodes full-size originals (HEIC ones
# cost hundreds of MB each). Cap how many run at once.
_THUMB_GEN_CONCURRENCY = _env_int("THUMB_GEN_CONCURRENCY", 2)
# One limiter per event loop: anyio limiters are bound to the loop that
# first uses them, and tests start a fresh loop per client.
_thumb_limiters: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, anyio.CapacityLimiter]" = (
    weakref.WeakKeyDictionary()
)


def _thumb_gen_limiter() -> anyio.CapacityLimiter:
    loop = asyncio.get_running_loop()
    limiter = _thumb_limiters.get(loop)
    if limiter is None:
        limiter = anyio.CapacityLimiter(_THUMB_GEN_CONCURRENCY)
        _thumb_limiters[loop] = limiter
    return limiter


def _make_thumb(src_bytes: bytes) -> bytes:
    img = Image.open(io.BytesIO(src_bytes))
    # JPEG: decode straight at a reduced scale (>= 800px, so the final
    # resize still has detail to work with), far less memory
    # and CPU than decoding all 12+ MP. A no-op for other formats.
    img.draft(None, (800, 800))
    img = ImageOps.exif_transpose(img)
    img.thumbnail((400, 400))
    img = img.convert("RGB")
    out = io.BytesIO()
    img.save(out, "JPEG", quality=85)
    return out.getvalue()


app.mount("/static", StaticFiles(directory=str(_DIST_DIR)), name="static")


# Local-dev only: serve files referenced by LocalStorage.presign_get
# (which returns "/local/<key>"). In prod with STORAGE_BACKEND=r2 the
# presign URLs point at R2 directly and this mount is irrelevant.
# Skipped when auth is enabled — /local/ is unauthenticated by design, so
# we refuse to expose it alongside JWT-gated endpoints.
if (
    os.environ.get("STORAGE_BACKEND", "local") == "local"
    and not _auth_enabled()
):
    _local_root = get_settings().data_dir
    _local_root.mkdir(parents=True, exist_ok=True)
    app.mount("/local", StaticFiles(directory=str(_local_root)), name="local")


@app.get("/")
def index():
    return FileResponse(str(_DIST_DIR / "index.html"))


@app.get("/games")
@app.get("/albums")
@app.get("/albums/{album_id}")
def spa_route(album_id: str | None = None):
    return FileResponse(str(_DIST_DIR / "index.html"))
