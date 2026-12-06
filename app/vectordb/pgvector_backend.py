"""pgvector-backed vector store via SQLAlchemy + Supabase Postgres."""
from __future__ import annotations

from sqlalchemy import String, any_, bindparam, func, select
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import sessionmaker

from ..db.orm import Embedding


class PgvectorBackend:
    def __init__(self, session_factory: sessionmaker) -> None:
        self._sf = session_factory

    def upsert(
        self,
        photo_id: str,
        vec: list[float],
        embed_model: str,
        year: int | None,
    ) -> None:
        stmt = pg_insert(Embedding).values(
            photo_id=photo_id,
            embedding=vec,
            embed_model=embed_model,
            year=year,
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=["photo_id"],
            set_={
                "embedding": stmt.excluded.embedding,
                "embed_model": stmt.excluded.embed_model,
                "year": stmt.excluded.year,
            },
        )
        with self._sf() as session:
            session.execute(stmt)
            session.commit()

    def query(
        self,
        qvec: list[float],
        n: int,
        year_filter: int | None = None,
        photo_ids: list[str] | None = None,
    ) -> list[tuple[str, float]]:
        if photo_ids is not None:
            return self._query_within(qvec, n, year_filter, photo_ids)
        stmt = (
            select(
                Embedding.photo_id,
                Embedding.embedding.cosine_distance(qvec).label("dist"),
            )
            .order_by("dist")
            .limit(n)
        )
        if year_filter is not None:
            stmt = stmt.where(Embedding.year == year_filter)
        with self._sf() as session:
            rows = session.execute(stmt).all()
        return [(r.photo_id, r.dist) for r in rows]

    def _query_within(
        self,
        qvec: list[float],
        n: int,
        year_filter: int | None,
        photo_ids: list[str],
    ) -> list[tuple[str, float]]:
        """Exact ranking inside a candidate set (album filter).

        The HNSW index can't be used here: its scan yields only the global
        top ``hnsw.ef_search`` rows (default 40) and the ``IN`` filter runs
        after it, so a large album would come back nearly empty. The
        MATERIALIZED CTE computes the distance for just the candidate rows
        (found through the primary key) and sorts those, which the planner
        can't turn back into an HNSW index scan. An album is at most a few
        thousand rows, so the exact sort is cheap.
        """
        if not photo_ids:
            return []
        cand = (
            select(
                Embedding.photo_id.label("photo_id"),
                Embedding.embedding.cosine_distance(qvec).label("dist"),
            )
            # One array parameter, not one bind per id (PG caps binds at 65,535).
            .where(Embedding.photo_id == any_(
                bindparam("photo_ids", value=list(photo_ids), type_=ARRAY(String))
            ))
        )
        if year_filter is not None:
            cand = cand.where(Embedding.year == year_filter)
        cte = cand.cte("candidates").prefix_with("MATERIALIZED")
        stmt = select(cte.c.photo_id, cte.c.dist).order_by(cte.c.dist).limit(n)
        with self._sf() as session:
            rows = session.execute(stmt).all()
        return [(r.photo_id, r.dist) for r in rows]

    def distinct_embed_models(self) -> set[str]:
        with self._sf() as session:
            rows = session.execute(
                select(Embedding.embed_model).distinct()
            ).scalars().all()
        return set(rows)

    def count(self) -> int:
        with self._sf() as session:
            result = session.execute(
                select(func.count()).select_from(Embedding)
            ).scalar()
        return result or 0
