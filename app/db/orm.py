"""SQLAlchemy 2.0 ORM models — mirror the existing on-disk schema exactly.

Timestamps are stored as ISO strings (matches the existing data layout —
the old `sqlite3` layer wrote `datetime.isoformat()` strings into TIMESTAMP
columns; SQLite has no native datetime type, so we keep `String` here to
avoid any data migration).
"""
from __future__ import annotations

from pgvector.sqlalchemy import Vector
from sqlalchemy import Float, ForeignKey, Index, Integer, String
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from .types import JsonCol


class Base(DeclarativeBase):
    pass


class Photo(Base):
    __tablename__ = "photos"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    # Backend-agnostic key, e.g. "photos/2018/img.jpg". Resolved by the
    # active Storage backend: LocalStorage joins it to data_dir, R2Storage
    # treats it as an object key. Pre-Phase-2 DBs stored absolute filesystem
    # paths in this column; the 0002 Alembic migration rewrites them to keys.
    storage_path: Mapped[str] = mapped_column(String, nullable=False, unique=True)
    original_filename: Mapped[str] = mapped_column(String, nullable=False)
    taken_at: Mapped[str | None] = mapped_column(String, nullable=True)
    # How much of taken_at is real. NULL = exact (camera/Google timestamp).
    # "year" = only the year is known (a scanned print whose year was typed
    # into Google Photos); taken_at then holds Jan 1 of that year.
    taken_at_precision: Mapped[str | None] = mapped_column(String, nullable=True)
    location_name: Mapped[str | None] = mapped_column(String, nullable=True)
    lat: Mapped[float | None] = mapped_column(Float, nullable=True)
    lng: Mapped[float | None] = mapped_column(Float, nullable=True)
    caption: Mapped[str | None] = mapped_column(String, nullable=True)
    tags: Mapped[list | None] = mapped_column(JsonCol, nullable=True)
    activities: Mapped[list | None] = mapped_column(JsonCol, nullable=True)
    content_type: Mapped[str | None] = mapped_column(String, nullable=True)
    subject_type: Mapped[str | None] = mapped_column(String, nullable=True)
    primary_focus: Mapped[str | None] = mapped_column(String, nullable=True)
    indoor_outdoor: Mapped[str | None] = mapped_column(String, nullable=True)
    setting_type: Mapped[str | None] = mapped_column(String, nullable=True)
    sharpness: Mapped[str | None] = mapped_column(String, nullable=True)
    face_clarity_score: Mapped[int | None] = mapped_column(nullable=True)
    # Old-photo attributes from the caption model (schema v5):
    # color_mode: color | black_and_white | sepia_toned | unclear
    # photo_source: digital | print_reproduction (photo/scan of a physical print) | unclear
    # estimated_decade: the model's guess from what's in the picture, e.g. 1960; NULL = no idea
    color_mode: Mapped[str | None] = mapped_column(String, nullable=True)
    photo_source: Mapped[str | None] = mapped_column(String, nullable=True)
    estimated_decade: Mapped[int | None] = mapped_column(nullable=True)
    caption_schema_version: Mapped[int | None] = mapped_column(nullable=True)
    happiness_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    aesthetic_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    description: Mapped[str | None] = mapped_column(String, nullable=True)
    google_people: Mapped[list | None] = mapped_column(JsonCol, nullable=True)
    embed_schema_version: Mapped[int | None] = mapped_column(nullable=True)
    scan_indexed_at: Mapped[str | None] = mapped_column(String, nullable=True)
    caption_indexed_at: Mapped[str | None] = mapped_column(String, nullable=True)
    vector_indexed_at: Mapped[str | None] = mapped_column(String, nullable=True)
    face_indexed_at: Mapped[str | None] = mapped_column(String, nullable=True)
    google_metadata_indexed_at: Mapped[str | None] = mapped_column(String, nullable=True)
    # Admin "hide" from the web UI. Hidden = hidden_at IS NOT NULL. Hidden
    # photos are left out of search/browse/info for non-admins.
    hidden_at: Mapped[str | None] = mapped_column(String, nullable=True)
    hidden_by: Mapped[str | None] = mapped_column(String, nullable=True)

    __table_args__ = (
        Index("idx_photos_taken_at", "taken_at"),
        Index("idx_photos_content_type", "content_type"),
        Index("idx_photos_subject_type", "subject_type"),
        Index("idx_photos_setting_type", "setting_type"),
    )


class Person(Base):
    __tablename__ = "people"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    name: Mapped[str] = mapped_column(String, nullable=False)
    family_id: Mapped[str | None] = mapped_column(String, nullable=True)


class PhotoPerson(Base):
    __tablename__ = "photo_people"

    photo_id: Mapped[str] = mapped_column(
        String,
        ForeignKey("photos.id", ondelete="CASCADE"),
        primary_key=True,
    )
    person_id: Mapped[str] = mapped_column(
        String,
        ForeignKey("people.id"),
        primary_key=True,
    )
    face_bbox: Mapped[list | None] = mapped_column(JsonCol, nullable=True)
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)

    __table_args__ = (
        Index("idx_photo_people_person", "person_id"),
    )


class Embedding(Base):
    __tablename__ = "embeddings"

    photo_id: Mapped[str] = mapped_column(
        String, ForeignKey("photos.id", ondelete="CASCADE"), primary_key=True
    )
    embedding: Mapped[list[float]] = mapped_column(Vector(1536), nullable=False)
    embed_model: Mapped[str] = mapped_column(String, nullable=False)
    year: Mapped[int | None] = mapped_column(Integer, nullable=True)


class Album(Base):
    """A Google Photos album recovered from a Takeout album folder.

    ``id`` is derived from the Takeout folder name, so the same album found
    in several exports maps to one row. ``google_metadata`` keeps the raw
    album ``metadata.json`` (enrichments, shared-album comments, ...) so no
    Takeout field is lost even if it has no column yet.
    """

    __tablename__ = "albums"

    id: Mapped[str] = mapped_column(String, primary_key=True)
    folder_name: Mapped[str] = mapped_column(String, nullable=False, unique=True)
    title: Mapped[str] = mapped_column(String, nullable=False)
    description: Mapped[str | None] = mapped_column(String, nullable=True)
    album_date: Mapped[str | None] = mapped_column(String, nullable=True)
    access: Mapped[str | None] = mapped_column(String, nullable=True)
    source: Mapped[str] = mapped_column(String, nullable=False)
    google_metadata: Mapped[dict | None] = mapped_column(JsonCol, nullable=True)
    indexed_at: Mapped[str | None] = mapped_column(String, nullable=True)


class PhotoAlbum(Base):
    __tablename__ = "photo_albums"

    photo_id: Mapped[str] = mapped_column(
        String, ForeignKey("photos.id", ondelete="CASCADE"), primary_key=True
    )
    album_id: Mapped[str] = mapped_column(
        String, ForeignKey("albums.id", ondelete="CASCADE"), primary_key=True
    )

    __table_args__ = (
        Index("idx_photo_albums_album", "album_id"),
    )
