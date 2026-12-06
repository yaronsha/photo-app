"""Protocol interface for vector backends."""
from __future__ import annotations

from typing import Protocol


class VectorBackend(Protocol):
    def upsert(
        self,
        photo_id: str,
        vec: list[float],
        embed_model: str,
        year: int | None,
    ) -> None: ...

    def query(
        self,
        qvec: list[float],
        n: int,
        year_filter: int | None = None,
        photo_ids: list[str] | None = None,
    ) -> list[tuple[str, float]]:
        """Nearest ``n`` photos. ``photo_ids`` limits the candidates to those
        ids (album filter), so ranking happens inside that set."""
        ...

    def distinct_embed_models(self) -> set[str]: ...

    def count(self) -> int: ...
