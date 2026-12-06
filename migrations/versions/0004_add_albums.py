"""add albums / photo_albums for Google Photos album membership

Revision ID: 0004
Revises: 0003
Create Date: 2026-12-06

The Takeout merge step flattens photos into year folders and drops which
Google Photos albums they were in. These two tables hold the albums
recovered from Takeout album folders (``--step albums``) and the
photo-to-album links. Additive only: no existing table changes.
"""
from __future__ import annotations

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0004"
down_revision: Union[str, None] = "0003"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # init_schema() runs create_all at app startup, so if new code started
    # before this migration ran, the tables may already exist.
    inspector = sa.inspect(op.get_bind())
    if not inspector.has_table("albums"):
        _create_albums()
    if not inspector.has_table("photo_albums"):
        _create_photo_albums()
    indexes = {ix["name"] for ix in sa.inspect(op.get_bind()).get_indexes("photo_albums")}
    if "idx_photo_albums_album" not in indexes:
        op.create_index("idx_photo_albums_album", "photo_albums", ["album_id"])


def _create_albums() -> None:
    op.create_table(
        "albums",
        sa.Column("id", sa.String, primary_key=True),
        sa.Column("folder_name", sa.String, nullable=False, unique=True),
        sa.Column("title", sa.String, nullable=False),
        sa.Column("description", sa.String, nullable=True),
        sa.Column("album_date", sa.String, nullable=True),
        sa.Column("access", sa.String, nullable=True),
        sa.Column("source", sa.String, nullable=False),
        sa.Column("google_metadata", postgresql.JSONB, nullable=True),
        sa.Column("indexed_at", sa.String, nullable=True),
    )


def _create_photo_albums() -> None:
    op.create_table(
        "photo_albums",
        sa.Column(
            "photo_id",
            sa.String,
            sa.ForeignKey("photos.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "album_id",
            sa.String,
            sa.ForeignKey("albums.id", ondelete="CASCADE"),
            primary_key=True,
        ),
    )


def downgrade() -> None:
    op.drop_index("idx_photo_albums_album", table_name="photo_albums")
    op.drop_table("photo_albums")
    op.drop_table("albums")
