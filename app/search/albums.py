"""Read-only album queries for the web UI (Albums page, album page, the
"In albums" chips and the album filter picker).

Albums come from Google Takeout (``--step albums``). Only photos that are
not admin-hidden count, so an album whose photos are all hidden is left out,
like an album with no photos.
"""
from __future__ import annotations

import re
from typing import Literal

from sqlalchemy import func, select
from sqlalchemy.orm import Session, aliased

from ..db import Album, Person, Photo, PhotoAlbum, PhotoPerson
from ..models import SearchResult
from .query import _attach_people, _photo_to_result

AlbumKind = Literal["own", "google", "people"]

# Titles Google Photos gives the albums it makes by itself ("Spotlight on
# Noa", "Trip to Vietnam", "eti & Avi": exactly two single names). Kept
# narrow on purpose: "Memories of Grandpa" or "Noa & Avi wedding" are
# family-made. Anything else is an album a family member made.
_GOOGLE_TITLE = re.compile(
    r"^(spotlight on|trip to|weekend in)\b|^\S+ & \S+$",
    re.IGNORECASE,
)
_YEAR = re.compile(r"\b(18|19|20)\d{2}\b")
# An album spanning more than this many years, with no year in its title,
# is about a person (e.g. "אתי", 3,000 photos over decades), not an event.
_PEOPLE_SPAN_YEARS = 3
COVER_COUNT = 3
TOP_PEOPLE = 8


def album_kind(title: str, start: str | None, end: str | None) -> AlbumKind:
    if _GOOGLE_TITLE.search(title):
        return "google"
    if (
        start and end and not _YEAR.search(title)
        and int(end[:4]) - int(start[:4]) > _PEOPLE_SPAN_YEARS
    ):
        return "people"
    return "own"


def _visible():
    return Photo.hidden_at.is_(None)


def _stats_subquery():
    """Per album: visible photo count and first/last taken_at."""
    return (
        select(
            PhotoAlbum.album_id.label("album_id"),
            func.count(Photo.id).label("photo_count"),
            func.min(Photo.taken_at).label("start"),
            func.max(Photo.taken_at).label("end"),
        )
        .join(Photo, Photo.id == PhotoAlbum.photo_id)
        .where(_visible())
        .group_by(PhotoAlbum.album_id)
        .subquery()
    )


def _album_dict(album: Album, count: int, start: str | None, end: str | None) -> dict:
    return {
        "id": album.id,
        "title": album.title,
        "photo_count": count,
        "start": start,
        "end": end,
        "album_date": album.album_date,
        "access": album.access,
        "source": album.source,
        "kind": album_kind(album.title, start, end),
    }


def list_albums(session: Session) -> list[dict]:
    """Albums with at least one visible photo, newest (last photo) first."""
    stats = _stats_subquery()
    rows = session.execute(
        select(Album, stats.c.photo_count, stats.c.start, stats.c.end)
        .join(stats, stats.c.album_id == Album.id)
        .where(stats.c.photo_count > 0)
        .order_by(stats.c.end.desc().nulls_last(), Album.title)
    ).all()
    if not rows:
        return []

    # Cover photos: the first few photos of each album by taken date.
    rn = func.row_number().over(
        partition_by=PhotoAlbum.album_id,
        order_by=(Photo.taken_at.asc().nulls_last(), Photo.id),
    ).label("rn")
    ranked = (
        select(PhotoAlbum.album_id, Photo.id.label("photo_id"), rn)
        .join(Photo, Photo.id == PhotoAlbum.photo_id)
        .where(_visible())
        .subquery()
    )
    covers: dict[str, list[str]] = {}
    for album_id, photo_id in session.execute(
        select(ranked.c.album_id, ranked.c.photo_id)
        .where(ranked.c.rn <= COVER_COUNT)
        .order_by(ranked.c.album_id, ranked.c.rn)
    ).all():
        covers.setdefault(album_id, []).append(photo_id)

    out = []
    for album, count, start, end in rows:
        d = _album_dict(album, count, start, end)
        d["cover_ids"] = covers.get(album.id, [])
        out.append(d)
    return out


def get_album(session: Session, album_id: str) -> dict | None:
    """One album with its days and the people in it. None if it doesn't
    exist or has no visible photos."""
    album = session.get(Album, album_id)
    if album is None:
        return None
    count, start, end = session.execute(
        select(func.count(Photo.id), func.min(Photo.taken_at), func.max(Photo.taken_at))
        .join(PhotoAlbum, PhotoAlbum.photo_id == Photo.id)
        .where(PhotoAlbum.album_id == album_id, _visible())
    ).one()
    if not count:
        return None

    day = func.substr(Photo.taken_at, 1, 10)
    days = [
        {"date": d, "count": c}
        for d, c in session.execute(
            select(day, func.count(Photo.id))
            .join(PhotoAlbum, PhotoAlbum.photo_id == Photo.id)
            .where(PhotoAlbum.album_id == album_id, _visible(), Photo.taken_at.is_not(None))
            .group_by(day)
            .order_by(day)
        ).all()
    ]

    people = [
        {"id": pid, "name": name, "count": c}
        for pid, name, c in session.execute(
            select(Person.id, Person.name, func.count(PhotoPerson.photo_id).label("c"))
            .join(PhotoPerson, PhotoPerson.person_id == Person.id)
            .join(PhotoAlbum, PhotoAlbum.photo_id == PhotoPerson.photo_id)
            .join(Photo, Photo.id == PhotoPerson.photo_id)
            .where(PhotoAlbum.album_id == album_id, _visible())
            .group_by(Person.id, Person.name)
            .order_by(func.count(PhotoPerson.photo_id).desc(), Person.name)
            .limit(TOP_PEOPLE)
        ).all()
    ]

    d = _album_dict(album, count, start, end)
    d["days"] = days
    d["people"] = people
    return d


def album_photos(
    session: Session,
    album_id: str,
    day: str | None = None,
    limit: int = 100,
    offset: int = 0,
) -> tuple[list[SearchResult], bool]:
    """Visible photos of one album in taken order (oldest first, undated
    last). ``day`` (YYYY-MM-DD) keeps only that day."""
    stmt = (
        select(Photo)
        .join(PhotoAlbum, PhotoAlbum.photo_id == Photo.id)
        .where(PhotoAlbum.album_id == album_id, _visible())
    )
    if day:
        stmt = stmt.where(func.substr(Photo.taken_at, 1, 10) == day)
    stmt = (
        stmt.order_by(Photo.taken_at.asc().nulls_last(), Photo.id)
        .limit(limit + 1)
        .offset(offset)
    )
    photos = session.execute(stmt).scalars().all()
    has_more = len(photos) > limit
    photos = photos[:limit]
    people = _attach_people(session, [p.id for p in photos])
    return [_photo_to_result(p, people.get(p.id, []), 0.0) for p in photos], has_more


def albums_for_photo(session: Session, photo_id: str) -> list[dict]:
    """The albums one photo is in, by title. Only albums that have a
    visible photo, so a chip never opens an album page that 404s (an admin
    looking at a hidden photo in an all-hidden album)."""
    other = aliased(PhotoAlbum)
    has_visible = (
        select(other.photo_id)
        .join(Photo, Photo.id == other.photo_id)
        .where(other.album_id == Album.id, _visible())
        .exists()
    )
    rows = session.execute(
        select(Album.id, Album.title)
        .join(PhotoAlbum, PhotoAlbum.album_id == Album.id)
        .where(PhotoAlbum.photo_id == photo_id, has_visible)
        .order_by(Album.title)
    ).all()
    return [{"id": aid, "title": title} for aid, title in rows]
