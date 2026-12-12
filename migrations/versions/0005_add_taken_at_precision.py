"""add photos.taken_at_precision for year-only dates

Revision ID: 0005
Revises: 0004
Create Date: 2026-12-12

Old prints digitised with Google PhotoScan carry the scan day as their EXIF
date; the real year was typed into Google Photos by hand and only the year
is meaningful. ``taken_at_precision = 'year'`` marks those rows so the app
shows "1964" instead of a made-up day. NULL means the date is exact, so
existing rows are unchanged.
"""
from __future__ import annotations

from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "0005"
down_revision: Union[str, None] = "0004"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("photos", sa.Column("taken_at_precision", sa.String, nullable=True))


def downgrade() -> None:
    op.drop_column("photos", "taken_at_precision")
