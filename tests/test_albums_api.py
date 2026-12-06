"""Album endpoints (/api/albums*), "In albums" on photo info, and the
album_id search filter."""
from __future__ import annotations

import importlib
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.db import (
    Album,
    Person,
    Photo,
    PhotoAlbum,
    PhotoPerson,
    get_session,
    init_schema,
)
from app.search.albums import album_kind
from app.vectordb.base import VectorBackend

PERU = "gp_peru000000000"
SPOT = "gp_spot000000000"
ETI = "gp_eti0000000000"
EMPTY = "gp_empty00000000"
HIDDEN_ONLY = "gp_hidden0000000"

PHOTOS = {
    # id: (taken_at, hidden)
    "p1": ("2019-05-08T10:00:00", False),
    "p2": ("2019-05-08T15:00:00", False),
    "p3": ("2019-05-09T09:00:00", False),
    "p4": ("2019-05-10T09:00:00", True),
    "p5": ("1995-01-01T12:00:00", False),
    "p6": ("2022-03-01T12:00:00", False),
    "p7": (None, False),
    "other": ("2019-05-08T11:00:00", False),
}
LINKS = {
    PERU: ["p1", "p2", "p3", "p4", "p7"],
    SPOT: ["p1"],
    ETI: ["p5", "p6"],
    HIDDEN_ONLY: ["p4"],
}


def _seed() -> None:
    init_schema()
    with get_session() as s:
        for pid, (taken, hidden) in PHOTOS.items():
            s.add(Photo(
                id=pid, storage_path=f"photos/{pid}.jpg", original_filename=f"{pid}.jpg",
                caption=f"caption {pid}", taken_at=taken, content_type="photo",
                hidden_at="2026-01-01T00:00:00" if hidden else None,
            ))
        for aid, title in (
            (PERU, "Peru"), (SPOT, "Spotlight on Noa"), (ETI, "אתי"),
            (EMPTY, "Thailand 2019"), (HIDDEN_ONLY, "Secret"),
        ):
            s.add(Album(id=aid, folder_name=title, title=title, source="google_takeout",
                        album_date="2019-06-01T00:00:00+00:00", access="protected"))
        s.add(Person(id="noa", name="Noa Shapira"))
        s.add(Person(id="eti", name="Eti Shapira"))
        s.flush()
        for aid, pids in LINKS.items():
            for pid in pids:
                s.add(PhotoAlbum(album_id=aid, photo_id=pid))
        for pid in ("p1", "p2"):
            s.add(PhotoPerson(photo_id=pid, person_id="noa"))
        s.add(PhotoPerson(photo_id="p1", person_id="eti"))
        s.add(PhotoPerson(photo_id="p4", person_id="eti"))  # hidden: not counted


@pytest.fixture()
def client(tmp_env):
    _seed()
    import app.api.main as main_mod
    importlib.reload(main_mod)
    return TestClient(main_mod.app)


def test_list_albums(client):
    resp = client.get("/api/albums")
    assert resp.status_code == 200
    albums = resp.json()
    by_id = {a["id"]: a for a in albums}
    # Albums with no visible photos are left out.
    assert set(by_id) == {PERU, SPOT, ETI}
    # Newest last photo first.
    assert [a["id"] for a in albums] == [ETI, PERU, SPOT]

    peru = by_id[PERU]
    assert peru["photo_count"] == 4  # p4 hidden
    assert peru["start"].startswith("2019-05-08")
    assert peru["end"].startswith("2019-05-09")
    assert peru["cover_ids"] == ["p1", "p2", "p3"]
    assert peru["kind"] == "own"
    assert by_id[SPOT]["kind"] == "google"
    assert by_id[ETI]["kind"] == "people"


def test_album_kind():
    assert album_kind("Trip to Vietnam", None, None) == "google"
    assert album_kind("eti & Avi", None, None) == "google"
    assert album_kind("Peru", "2019-05-01", "2019-05-30") == "own"
    assert album_kind("זוכרים את סבא 2022", "1962-01-01", "2009-01-01") == "own"
    assert album_kind("אליעזר", "1990-01-01", "2020-01-01") == "people"
    # Family-made titles that only look like Google's.
    assert album_kind("Noa & Avi wedding", None, None) == "own"
    assert album_kind("Memories of Grandpa 2010", None, None) == "own"


def test_get_album(client):
    resp = client.get(f"/api/albums/{PERU}")
    assert resp.status_code == 200
    album = resp.json()
    assert album["title"] == "Peru"
    assert album["photo_count"] == 4
    assert album["days"] == [
        {"date": "2019-05-08", "count": 2},
        {"date": "2019-05-09", "count": 1},
    ]
    assert album["people"] == [
        {"id": "noa", "name": "Noa Shapira", "count": 2},
        {"id": "eti", "name": "Eti Shapira", "count": 1},
    ]
    assert album["access"] == "protected"


def test_get_album_404(client):
    assert client.get("/api/albums/nope").status_code == 404
    assert client.get(f"/api/albums/{EMPTY}").status_code == 404
    assert client.get(f"/api/albums/{HIDDEN_ONLY}").status_code == 404


def test_album_photos_in_taken_order(client):
    resp = client.get(f"/api/albums/{PERU}/photos")
    assert resp.status_code == 200
    body = resp.json()
    assert [r["id"] for r in body["results"]] == ["p1", "p2", "p3", "p7"]
    assert body["has_more"] is False
    assert body["results"][0]["thumb_url"] == "/thumb/p1"


def test_album_photos_by_day_and_paging(client):
    day = client.get(f"/api/albums/{PERU}/photos", params={"day": "2019-05-08"}).json()
    assert [r["id"] for r in day["results"]] == ["p1", "p2"]

    page = client.get(f"/api/albums/{PERU}/photos", params={"limit": 2, "offset": 1}).json()
    assert [r["id"] for r in page["results"]] == ["p2", "p3"]
    assert page["has_more"] is True

    for bad in ("May 8", "20190508", "2019-W19-3"):
        assert client.get(f"/api/albums/{PERU}/photos", params={"day": bad}).status_code == 400


def test_photo_info_lists_albums(client):
    info = client.get("/photo/p1/info").json()
    assert info["albums"] == [
        {"id": PERU, "title": "Peru"},
        {"id": SPOT, "title": "Spotlight on Noa"},
    ]
    assert client.get("/photo/other/info").json()["albums"] == []
    # p4 is hidden (auth off = admin can open it). "Secret" holds only hidden
    # photos, so it has no album page and gets no chip.
    assert client.get("/photo/p4/info").json()["albums"] == [{"id": PERU, "title": "Peru"}]


def test_search_browse_album_filter(client):
    resp = client.get("/search", params={"album_id": PERU})
    assert resp.status_code == 200
    # Browse order (newest first). Hidden photos are left out; the album's
    # undated photo stays (last), so this matches the album page.
    assert [r["id"] for r in resp.json()["results"]] == ["p3", "p2", "p1", "p7"]

    both = client.get("/search", params={"album_id": PERU, "person_id": "eti"}).json()
    assert [r["id"] for r in both["results"]] == ["p1"]

    dated = client.get(
        "/search", params={"album_id": PERU, "date_from": "2019-05-09"}
    ).json()
    assert [r["id"] for r in dated["results"]] == ["p3"]


def test_search_vector_album_filter_ranks_inside_album(tmp_env):
    _seed()
    import app.search.query as query_mod

    provider = MagicMock()
    provider.embed.return_value = [0.1] * 8
    vdb = MagicMock(spec=VectorBackend)
    vdb.count.return_value = 1000
    vdb.query.return_value = [("p3", 0.1), ("p1", 0.2), ("p4", 0.3)]

    with patch.object(query_mod, "get_embed_provider", return_value=provider):
        results, _ = query_mod.search("llama", album_id=PERU, vector_db=vdb)

    assert [r.id for r in results] == ["p3", "p1"]  # p4 hidden
    _, kwargs = vdb.query.call_args
    assert sorted(kwargs["photo_ids"]) == ["p1", "p2", "p3", "p4", "p7"]
    # Never ask for more candidates than the album has.
    assert vdb.query.call_args.args[1] <= 5


def test_search_vector_big_album_pages_past_200(tmp_env):
    init_schema()
    big = [f"b{i:03d}" for i in range(300)]
    with get_session() as s:
        s.add(Album(id="gp_big", folder_name="Big", title="Big", source="google_takeout"))
        for pid in big:
            s.add(Photo(id=pid, storage_path=f"photos/{pid}.jpg", original_filename=pid,
                        taken_at="2020-01-01T00:00:00", content_type="photo"))
        s.flush()
        for pid in big:
            s.add(PhotoAlbum(album_id="gp_big", photo_id=pid))
    import app.search.query as query_mod

    provider = MagicMock()
    provider.embed.return_value = [0.1] * 8
    vdb = MagicMock(spec=VectorBackend)
    vdb.count.return_value = 50_000
    vdb.query.side_effect = lambda q, n, **kw: [(pid, 0.1 + i / 1000) for i, pid in enumerate(big[:n])]

    with patch.object(query_mod, "get_embed_provider", return_value=provider):
        results, has_more = query_mod.search(
            "beach", album_id="gp_big", limit=50, offset=200, vector_db=vdb
        )
    assert [r.id for r in results] == big[200:250]
    assert has_more is True


def test_search_vector_unknown_album_returns_nothing(tmp_env):
    _seed()
    import app.search.query as query_mod

    vdb = MagicMock(spec=VectorBackend)
    with patch.object(query_mod, "get_embed_provider") as provider:
        results, has_more = query_mod.search("x", album_id="nope", vector_db=vdb)
    assert results == [] and has_more is False
    vdb.query.assert_not_called()
    provider.assert_not_called()


def test_search_without_album_keeps_old_vector_call(tmp_env):
    _seed()
    import app.search.query as query_mod

    provider = MagicMock()
    provider.embed.return_value = [0.1] * 8
    vdb = MagicMock(spec=VectorBackend)
    vdb.count.return_value = 10
    vdb.query.return_value = [("p1", 0.1)]
    with patch.object(query_mod, "get_embed_provider", return_value=provider):
        query_mod.search("x", vector_db=vdb)
    assert "photo_ids" not in vdb.query.call_args.kwargs


def test_spa_album_routes_serve_index(client):
    assert client.get("/albums").status_code == 200
    assert client.get(f"/albums/{PERU}").status_code == 200
