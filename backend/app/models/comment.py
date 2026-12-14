"""Comment threads on a cohort, a student, a rule or a solution, with @mentions, read markers
and suggested rule changes. Schema: migration 007.

target_id has no foreign key (it points at several tables); a comment whose target was deleted
stays, and the API labels it. Replies (parent_id) are one level deep.
"""
import uuid

from sqlalchemy import String, Text, DateTime, ForeignKey, CheckConstraint, Index, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from ..db import Base

TARGET_TYPES = ("cohort", "student", "binary", "unary", "solution")
SUGGESTION_STATUSES = ("applied", "dismissed")


class CohortComment(Base):
    __tablename__ = "cohort_comments"
    __table_args__ = (
        CheckConstraint(
            "target_type IN ('cohort', 'student', 'binary', 'unary', 'solution')",
            name="cohort_comment_target_type_check",
        ),
        CheckConstraint("(target_type = 'cohort') = (target_id IS NULL)", name="cohort_comment_target_id_check"),
        CheckConstraint(
            "suggestion_status IS NULL OR suggestion_status IN ('applied', 'dismissed')",
            name="cohort_comment_suggestion_status_check",
        ),
        Index("ix_cohort_comments_cohort_created", "cohort_id", "created_at"),
        Index("ix_cohort_comments_target", "cohort_id", "target_type", "target_id"),
        Index("ix_cohort_comments_parent_id", "parent_id"),
    )

    id:                Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    cohort_id:         Mapped[str] = mapped_column(String, ForeignKey("cohorts.id", ondelete="CASCADE"), nullable=False)
    author_id:         Mapped[str | None] = mapped_column(String, ForeignKey("teachers.id", ondelete="SET NULL"), nullable=True)
    target_type:       Mapped[str] = mapped_column(String, nullable=False)
    target_id:         Mapped[str | None] = mapped_column(String, nullable=True)
    parent_id:         Mapped[str | None] = mapped_column(String, ForeignKey("cohort_comments.id", ondelete="CASCADE"), nullable=True)
    body:              Mapped[str] = mapped_column(Text, nullable=False)
    suggestion:        Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    suggestion_status: Mapped[str | None] = mapped_column(String, nullable=True)
    resolved_at:       Mapped[DateTime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    resolved_by:       Mapped[str | None] = mapped_column(String, ForeignKey("teachers.id", ondelete="SET NULL"), nullable=True)
    created_at:        Mapped[DateTime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    edited_at:         Mapped[DateTime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    deleted_at:        Mapped[DateTime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class CommentMention(Base):
    __tablename__ = "comment_mentions"
    __table_args__ = (Index("ix_comment_mentions_teacher_id", "teacher_id"),)

    comment_id: Mapped[str] = mapped_column(String, ForeignKey("cohort_comments.id", ondelete="CASCADE"), primary_key=True)
    teacher_id: Mapped[str] = mapped_column(String, ForeignKey("teachers.id", ondelete="CASCADE"), primary_key=True)


class CommentRead(Base):
    __tablename__ = "comment_reads"

    teacher_id:   Mapped[str] = mapped_column(String, ForeignKey("teachers.id", ondelete="CASCADE"), primary_key=True)
    cohort_id:    Mapped[str] = mapped_column(String, ForeignKey("cohorts.id", ondelete="CASCADE"), primary_key=True)
    last_read_at: Mapped[DateTime] = mapped_column(DateTime(timezone=True), nullable=False)
