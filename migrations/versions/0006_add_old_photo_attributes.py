"""add photos.color_mode / photo_source / estimated_decade

Revision ID: 0006
Revises: 0005
Create Date: 2026-12-12

Caption schema v5 asks the model whether a photo is black-and-white or
sepia, whether it is a photo or scan of a physical print, and which decade
it looks like. These columns hold the answers so old photos can be filtered
without relying on words in the caption. All nullable: rows captioned before
v5 keep NULL until they are re-captioned.
"""
from __future__ import annotations

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0006"
down_revision: Union[str, None] = "0005"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("photos", sa.Column("color_mode", sa.String, nullable=True))
    op.add_column("photos", sa.Column("photo_source", sa.String, nullable=True))
    op.add_column("photos", sa.Column("estimated_decade", sa.Integer, nullable=True))


def downgrade() -> None:
    op.drop_column("photos", "estimated_decade")
    op.drop_column("photos", "photo_source")
    op.drop_column("photos", "color_mode")
