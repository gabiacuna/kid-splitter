from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy import String, DateTime, ForeignKey, CheckConstraint, Index, func, text
from ..db import Base
import uuid


class CohortMember(Base):
    __tablename__ = "cohort_members"
    __table_args__ = (
        CheckConstraint("role IN ('owner', 'editor', 'commenter', 'viewer')", name="cohort_member_role_check"),
        Index(
            "ux_cohort_members_one_owner",
            "cohort_id",
            unique=True,
            postgresql_where=text("role = 'owner'"),
        ),
        Index("ix_cohort_members_teacher_id", "teacher_id"),
    )

    cohort_id:  Mapped[str] = mapped_column(String, ForeignKey("cohorts.id", ondelete="CASCADE"), primary_key=True)
    teacher_id: Mapped[str] = mapped_column(String, ForeignKey("teachers.id", ondelete="CASCADE"), primary_key=True)
    role:       Mapped[str] = mapped_column(String, nullable=False)
    created_at: Mapped[DateTime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class CohortInvite(Base):
    __tablename__ = "cohort_invites"
    __table_args__ = (
        CheckConstraint("role IN ('editor', 'commenter', 'viewer')", name="cohort_invite_role_check"),
        Index("ix_cohort_invites_cohort_id", "cohort_id"),
    )

    id:          Mapped[str] = mapped_column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    cohort_id:   Mapped[str] = mapped_column(String, ForeignKey("cohorts.id", ondelete="CASCADE"), nullable=False)
    email:       Mapped[str] = mapped_column(String, nullable=False)
    role:        Mapped[str] = mapped_column(String, nullable=False)
    token_hash:  Mapped[str] = mapped_column(String, nullable=False, unique=True)
    invited_by:  Mapped[str | None] = mapped_column(String, ForeignKey("teachers.id", ondelete="SET NULL"), nullable=True)
    created_at:  Mapped[DateTime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at:  Mapped[DateTime] = mapped_column(DateTime(timezone=True), nullable=False)
    accepted_at: Mapped[DateTime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    accepted_by: Mapped[str | None] = mapped_column(String, ForeignKey("teachers.id", ondelete="SET NULL"), nullable=True)
    revoked_at:  Mapped[DateTime | None] = mapped_column(DateTime(timezone=True), nullable=True)
