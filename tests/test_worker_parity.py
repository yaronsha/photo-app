"""Parity between the Python API and its TypeScript port in the Worker.

The endpoints being moved to the Worker (worker/queries.ts) must answer
exactly like the Python ones. Both sides run the same cases over the same
rows (tests/fixtures/worker_parity/seed.sql) and must produce the same
golden file (expected.json). This test pins the Python side; the Worker
side is worker/queries.pg.test.ts.

Regenerate the golden file after an intended change with
UPDATE_WORKER_PARITY=1, then run the Worker test to see it still matches.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from fastapi import HTTPException

FIXTURE_DIR = Path(__file__).parent / "fixtures" / "worker_parity"
EXPECTED = FIXTURE_DIR / "expected.json"

# (name, kind, args). The Worker test reads the same names from expected.json
# and maps each kind to its own function; keep the two lists in step.
CASES = [
    ("list_albums", "list_albums", {}),
    ("album:alb_iceland", "get_album", {"album_id": "alb_iceland"}),
    ("album:alb_grandma", "get_album", {"album_id": "alb_grandma"}),
    ("album:alb_trip", "get_album", {"album_id": "alb_trip"}),
    ("album:alb_hidden", "get_album", {"album_id": "alb_hidden"}),
    ("album:alb_empty", "get_album", {"album_id": "alb_empty"}),
    ("album:missing", "get_album", {"album_id": "missing"}),
    ("photos:alb_iceland", "album_photos", {"album_id": "alb_iceland", "limit": 100, "offset": 0}),
    ("photos:alb_iceland:page1", "album_photos", {"album_id": "alb_iceland", "limit": 2, "offset": 0}),
    ("photos:alb_iceland:page2", "album_photos", {"album_id": "alb_iceland", "limit": 2, "offset": 2}),
    ("photos:alb_iceland:page3", "album_photos", {"album_id": "alb_iceland", "limit": 2, "offset": 4}),
    ("photos:alb_iceland:day", "album_photos",
     {"album_id": "alb_iceland", "day": "2019-07-01", "limit": 100, "offset": 0}),
    ("photos:alb_hidden", "album_photos", {"album_id": "alb_hidden", "limit": 100, "offset": 0}),
    ("info:a1:user", "photo_info", {"photo_id": "a000000000000001", "admin": False}),
    ("info:a3:user", "photo_info", {"photo_id": "a000000000000003", "admin": False}),
    ("info:a4:user", "photo_info", {"photo_id": "a000000000000004", "admin": False}),
    ("info:a4:admin", "photo_info", {"photo_id": "a000000000000004", "admin": True}),
    ("info:c1:admin", "photo_info", {"photo_id": "c000000000000001", "admin": True}),
    ("info:missing:admin", "photo_info", {"photo_id": "ffffffffffffffff", "admin": True}),
]


def _normalize(value):
    """Neither side orders people within a photo (no ORDER BY in either
    query), so compare those lists sorted by id."""
    if isinstance(value, dict):
        out = {k: _normalize(v) for k, v in value.items()}
        if isinstance(out.get("people"), list) and all(
            isinstance(p, dict) and "count" not in p for p in out["people"]
        ):
            out["people"] = sorted(out["people"], key=lambda p: p["id"])
        return out
    if isinstance(value, list):
        return [_normalize(v) for v in value]
    return value


@pytest.fixture()
def parity_session(postgres_url, monkeypatch):
    from sqlalchemy import create_engine, inspect, text
    from sqlalchemy.orm import Session

    from app.db.orm import Base

    engine = create_engine(postgres_url)
    with engine.connect() as conn:
        conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
        conn.commit()
    # An empty database (CI's Docker one): make the tables and drop them
    # after. A database that already has the schema (e.g. Alembic-migrated):
    # leave the tables and only empty them, so alembic_version stays true.
    created = not inspect(engine).has_table("albums")
    if created:
        Base.metadata.create_all(engine)

    def _truncate():
        with engine.connect() as conn:
            conn.execute(text(
                "TRUNCATE photo_albums, albums, photo_people, people, embeddings, photos CASCADE"
            ))
            conn.commit()

    _truncate()
    with engine.connect() as conn:
        conn.exec_driver_sql((FIXTURE_DIR / "seed.sql").read_text(encoding="utf-8"))
        conn.commit()

    session = Session(bind=engine, expire_on_commit=False, future=True)

    # photo_info opens its own session through app.db.get_session.
    from contextlib import contextmanager

    import app.api.main as main_mod

    @contextmanager
    def _get_session():
        yield session

    monkeypatch.setattr(main_mod, "get_session", _get_session)
    yield session
    session.close()
    if created:
        Base.metadata.drop_all(engine)
    else:
        _truncate()
    engine.dispose()


def _run(session, kind: str, args: dict, monkeypatch):
    import app.api.main as main_mod
    from app.search import albums as album_queries

    if kind == "list_albums":
        return album_queries.list_albums(session)
    if kind == "get_album":
        return album_queries.get_album(session, args["album_id"])
    if kind == "album_photos":
        results, has_more = album_queries.album_photos(
            session, args["album_id"], day=args.get("day"),
            limit=args["limit"], offset=args["offset"],
        )
        return {"results": [main_mod._result_json(r) for r in results], "has_more": has_more}
    if kind == "photo_info":
        monkeypatch.setattr(main_mod, "is_admin", lambda _claims: args["admin"])
        try:
            return main_mod.photo_info(args["photo_id"], claims={})
        except HTTPException as exc:
            assert exc.status_code == 404
            return None
    raise AssertionError(kind)


@pytest.mark.requires_postgres
def test_python_matches_worker_golden(parity_session, monkeypatch):
    actual = {
        name: {"kind": kind, "args": args, "result": _normalize(_run(parity_session, kind, args, monkeypatch))}
        for name, kind, args in CASES
    }
    # Round-trip through JSON so floats/None compare as the Worker sees them.
    actual = json.loads(json.dumps(actual, ensure_ascii=False))
    if os.environ.get("UPDATE_WORKER_PARITY") == "1":
        EXPECTED.write_text(json.dumps(actual, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    expected = json.loads(EXPECTED.read_text(encoding="utf-8"))
    assert actual == expected
