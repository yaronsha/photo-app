"""Contract tests for VectorBackend implementations.

TestChromaBackend  — no marker, no Docker, runs in unit CI job.
TestPgvectorBackend — @requires_postgres, runs in integration CI job.

Both classes assert identical behaviour:
  upsert / count / query / year_filter / distinct_embed_models.
"""
import pytest

# Orthogonal unit vectors — unambiguous cosine ranking.
# VEC_A · VEC_QUERY = 1  (distance 0, closest)
# VEC_B · VEC_QUERY = 0  (distance 1, further)
VEC_A = [1.0] + [0.0] * 1535
VEC_B = [0.0, 1.0] + [0.0] * 1534
VEC_QUERY = [1.0] + [0.0] * 1535


# ── helpers ──────────────────────────────────────────────────────────────────

def _seed_pg_photo(session_factory, photo_id: str) -> None:
    """Insert a minimal Photo row so Embedding FK constraint is satisfied."""
    from app.db.orm import Photo
    with session_factory() as s:
        s.merge(Photo(
            id=photo_id,
            storage_path=f"photos/{photo_id}.jpg",
            original_filename=f"{photo_id}.jpg",
        ))
        s.commit()


# ── ChromaBackend (unit job, no Docker) ──────────────────────────────────────

class TestChromaBackend:
    @pytest.fixture()
    def backend(self, tmp_path):
        from app.vectordb.chroma_backend import ChromaBackend
        return ChromaBackend(str(tmp_path / "chroma"))

    def test_count_empty(self, backend):
        assert backend.count() == 0

    def test_upsert_increments_count(self, backend):
        backend.upsert("p1", VEC_A, "model-x", 2020)
        assert backend.count() == 1

    def test_upsert_idempotent(self, backend):
        backend.upsert("p1", VEC_A, "model-x", 2020)
        backend.upsert("p1", VEC_B, "model-x", 2021)
        assert backend.count() == 1

    def test_query_returns_nearest_first(self, backend):
        backend.upsert("p_a", VEC_A, "model-x", 2020)
        backend.upsert("p_b", VEC_B, "model-x", 2020)
        results = backend.query(VEC_QUERY, n=2)
        assert [r[0] for r in results] == ["p_a", "p_b"]

    def test_query_distances_are_nonnegative(self, backend):
        backend.upsert("p1", VEC_A, "model-x", 2020)
        backend.upsert("p2", VEC_B, "model-x", 2020)
        for _, dist in backend.query(VEC_QUERY, n=2):
            assert dist >= 0

    def test_year_filter_restricts_results(self, backend):
        backend.upsert("p2020", VEC_A, "model-x", 2020)
        backend.upsert("p2021", VEC_B, "model-x", 2021)
        results = backend.query(VEC_QUERY, n=2, year_filter=2020)
        ids = [r[0] for r in results]
        assert "p2020" in ids
        assert "p2021" not in ids

    def test_photo_ids_restrict_candidates(self, backend):
        backend.upsert("p_a", VEC_A, "model-x", 2020)
        backend.upsert("p_b", VEC_B, "model-x", 2020)
        results = backend.query(VEC_QUERY, n=1, photo_ids=["p_b"])
        assert [r[0] for r in results] == ["p_b"]
        assert backend.query(VEC_QUERY, n=1, photo_ids=[]) == []
        # Ids with no embedding yet are skipped, not an error.
        results = backend.query(VEC_QUERY, n=5, photo_ids=["p_b", "not_embedded"])
        assert [r[0] for r in results] == ["p_b"]
        assert backend.query(VEC_QUERY, n=5, photo_ids=["not_embedded"]) == []

    def test_distinct_embed_models(self, backend):
        backend.upsert("p1", VEC_A, "model-x", 2020)
        models = backend.distinct_embed_models()
        assert isinstance(models, set)


# ── PgvectorBackend (integration job, needs Postgres) ────────────────────────

@pytest.mark.requires_postgres
class TestPgvectorBackend:
    def test_count_empty(self, pg_backend):
        assert pg_backend.count() == 0

    def test_upsert_increments_count(self, pg_backend, pg_session_factory):
        _seed_pg_photo(pg_session_factory, "p1")
        pg_backend.upsert("p1", VEC_A, "model-x", 2020)
        assert pg_backend.count() == 1

    def test_upsert_idempotent(self, pg_backend, pg_session_factory):
        _seed_pg_photo(pg_session_factory, "p1")
        pg_backend.upsert("p1", VEC_A, "model-x", 2020)
        pg_backend.upsert("p1", VEC_B, "model-x", 2021)
        assert pg_backend.count() == 1

    def test_query_returns_nearest_first(self, pg_backend, pg_session_factory):
        _seed_pg_photo(pg_session_factory, "p_a")
        _seed_pg_photo(pg_session_factory, "p_b")
        pg_backend.upsert("p_a", VEC_A, "model-x", 2020)
        pg_backend.upsert("p_b", VEC_B, "model-x", 2020)
        results = pg_backend.query(VEC_QUERY, n=2)
        assert results[0][0] == "p_a"

    def test_query_distances_are_nonnegative(self, pg_backend, pg_session_factory):
        _seed_pg_photo(pg_session_factory, "p1")
        _seed_pg_photo(pg_session_factory, "p2")
        pg_backend.upsert("p1", VEC_A, "model-x", 2020)
        pg_backend.upsert("p2", VEC_B, "model-x", 2020)
        for _, dist in pg_backend.query(VEC_QUERY, n=2):
            assert dist >= 0

    def test_year_filter_restricts_results(self, pg_backend, pg_session_factory):
        _seed_pg_photo(pg_session_factory, "p2020")
        _seed_pg_photo(pg_session_factory, "p2021")
        pg_backend.upsert("p2020", VEC_A, "model-x", 2020)
        pg_backend.upsert("p2021", VEC_B, "model-x", 2021)
        results = pg_backend.query(VEC_QUERY, n=2, year_filter=2020)
        ids = [r[0] for r in results]
        assert "p2020" in ids
        assert "p2021" not in ids

    def test_photo_ids_restrict_candidates(self, pg_backend, pg_session_factory):
        _seed_pg_photo(pg_session_factory, "p_a")
        _seed_pg_photo(pg_session_factory, "p_b")
        pg_backend.upsert("p_a", VEC_A, "model-x", 2020)
        pg_backend.upsert("p_b", VEC_B, "model-x", 2020)
        results = pg_backend.query(VEC_QUERY, n=1, photo_ids=["p_b"])
        assert [r[0] for r in results] == ["p_b"]
        assert pg_backend.query(VEC_QUERY, n=1, photo_ids=[]) == []
        results = pg_backend.query(VEC_QUERY, n=5, photo_ids=["p_b", "not_embedded"])
        assert [r[0] for r in results] == ["p_b"]

    def test_photo_ids_exact_even_when_hnsw_index_is_used(self, pg_engine, pg_session_factory):
        """Album search must rank inside the album, not filter the HNSW
        index's global top ef_search rows (which can miss the album)."""
        from sqlalchemy import event, text

        from app.vectordb.pgvector_backend import PgvectorBackend

        with pg_engine.connect() as conn:
            conn.execute(text(
                "CREATE INDEX embeddings_hnsw ON embeddings "
                "USING hnsw (embedding vector_cosine_ops)"
            ))
            conn.commit()

        backend = PgvectorBackend(pg_session_factory)
        near = [f"near{i:03d}" for i in range(60)]
        far = [f"far{i:03d}" for i in range(12)]
        for i, pid in enumerate(near):
            _seed_pg_photo(pg_session_factory, pid)
            backend.upsert(pid, [1.0, 0.001 * i] + [0.0] * 1534, "model-x", 2020)
        for i, pid in enumerate(far):
            _seed_pg_photo(pg_session_factory, pid)
            backend.upsert(pid, [0.01 * (12 - i), 1.0] + [0.0] * 1534, "model-x", 2020)
        with pg_engine.connect() as conn:
            conn.execute(text("ANALYZE embeddings"))
            conn.commit()

        # Make the planner take the HNSW index whenever it can, with the
        # smallest candidate window, as a large prod table would.
        def force_hnsw(dbapi_conn, _record):
            cur = dbapi_conn.cursor()
            cur.execute("SET enable_seqscan = off")
            cur.execute("SET hnsw.ef_search = 1")
            cur.close()

        pg_engine.dispose()
        event.listen(pg_engine, "connect", force_hnsw)
        try:
            # Sanity: the plain global query does use the index here.
            assert len(backend.query(VEC_QUERY, n=10)) <= 1
            results = backend.query(VEC_QUERY, n=10, photo_ids=far)
        finally:
            event.remove(pg_engine, "connect", force_hnsw)
            pg_engine.dispose()

        assert [r[0] for r in results] == far[:10]

    def test_distinct_embed_models(self, pg_backend, pg_session_factory):
        _seed_pg_photo(pg_session_factory, "p1")
        pg_backend.upsert("p1", VEC_A, "model-x", 2020)
        assert pg_backend.distinct_embed_models() == {"model-x"}
