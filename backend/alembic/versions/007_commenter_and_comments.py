"""commenter role, comment threads, mentions and read markers

Revision ID: 007
Revises: 006
Create Date: 2026-12-13

Additive only: the previous release keeps running against this schema.

- Role CHECKs widened: cohort_members accepts 'commenter', cohort_invites accepts 'commenter'.
  The previous release never writes 'commenter', so widening is safe for it.
- cohort_comments: one row per comment. target_type says what it is about (the cohort, a
  student, a binary or unary rule, a solution); target_id is NULL only for cohort-level comments.
  No foreign key on target_id (it points at several tables): a comment on a deleted rule or
  student stays and is labelled as such by the API. parent_id makes a reply (one level only).
- comment_mentions: who was @mentioned in a comment.
- comment_reads: when each teacher last opened a cohort's comments (unread counts).
- Same lockdown as 004/005 for the three new tables.
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = "007"
down_revision = "006"
branch_labels = None
depends_on = None

NEW_TABLES = ("cohort_comments", "comment_mentions", "comment_reads")


def upgrade() -> None:
    op.drop_constraint("cohort_member_role_check", "cohort_members", type_="check")
    op.create_check_constraint(
        "cohort_member_role_check",
        "cohort_members",
        "role IN ('owner', 'editor', 'commenter', 'viewer')",
    )
    op.drop_constraint("cohort_invite_role_check", "cohort_invites", type_="check")
    op.create_check_constraint(
        "cohort_invite_role_check",
        "cohort_invites",
        "role IN ('editor', 'commenter', 'viewer')",
    )

    op.create_table(
        "cohort_comments",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("cohort_id", sa.String(), sa.ForeignKey("cohorts.id", ondelete="CASCADE"), nullable=False),
        sa.Column("author_id", sa.String(), sa.ForeignKey("teachers.id", ondelete="SET NULL"), nullable=True),
        sa.Column("target_type", sa.String(), nullable=False),
        sa.Column("target_id", sa.String(), nullable=True),
        sa.Column("parent_id", sa.String(),
                  sa.ForeignKey("cohort_comments.id", ondelete="CASCADE"), nullable=True),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("suggestion", postgresql.JSONB(), nullable=True),
        sa.Column("suggestion_status", sa.String(), nullable=True),
        sa.Column("resolved_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("resolved_by", sa.String(), sa.ForeignKey("teachers.id", ondelete="SET NULL"), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("edited_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "target_type IN ('cohort', 'student', 'binary', 'unary', 'solution')",
            name="cohort_comment_target_type_check",
        ),
        sa.CheckConstraint(
            "(target_type = 'cohort') = (target_id IS NULL)",
            name="cohort_comment_target_id_check",
        ),
        sa.CheckConstraint(
            "suggestion_status IS NULL OR suggestion_status IN ('applied', 'dismissed')",
            name="cohort_comment_suggestion_status_check",
        ),
    )
    op.create_index("ix_cohort_comments_cohort_created", "cohort_comments", ["cohort_id", "created_at"])
    op.create_index("ix_cohort_comments_target", "cohort_comments", ["cohort_id", "target_type", "target_id"])
    op.create_index("ix_cohort_comments_parent_id", "cohort_comments", ["parent_id"])

    op.create_table(
        "comment_mentions",
        sa.Column("comment_id", sa.String(), sa.ForeignKey("cohort_comments.id", ondelete="CASCADE"), nullable=False),
        sa.Column("teacher_id", sa.String(), sa.ForeignKey("teachers.id", ondelete="CASCADE"), nullable=False),
        sa.PrimaryKeyConstraint("comment_id", "teacher_id", name="comment_mentions_pkey"),
    )
    op.create_index("ix_comment_mentions_teacher_id", "comment_mentions", ["teacher_id"])

    op.create_table(
        "comment_reads",
        sa.Column("teacher_id", sa.String(), sa.ForeignKey("teachers.id", ondelete="CASCADE"), nullable=False),
        sa.Column("cohort_id", sa.String(), sa.ForeignKey("cohorts.id", ondelete="CASCADE"), nullable=False),
        sa.Column("last_read_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("teacher_id", "cohort_id", name="comment_reads_pkey"),
    )

    for table in NEW_TABLES:
        op.execute(f"ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY")
    op.execute(
        f"""
        DO $$
        DECLARE r text;
        BEGIN
            FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
                IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
                    EXECUTE format('REVOKE ALL ON TABLE {", ".join("public." + t for t in NEW_TABLES)} FROM %I', r);
                END IF;
            END LOOP;
        END
        $$;
        """
    )


def downgrade() -> None:
    op.drop_table("comment_reads")
    op.drop_table("comment_mentions")
    op.drop_table("cohort_comments")
    # Commenter rows can't satisfy the narrower CHECKs: they become viewers (read-only, as before).
    op.execute("UPDATE cohort_members SET role = 'viewer' WHERE role = 'commenter'")
    op.execute("UPDATE cohort_invites SET role = 'viewer' WHERE role = 'commenter'")
    op.drop_constraint("cohort_invite_role_check", "cohort_invites", type_="check")
    op.create_check_constraint("cohort_invite_role_check", "cohort_invites", "role IN ('editor', 'viewer')")
    op.drop_constraint("cohort_member_role_check", "cohort_members", type_="check")
    op.create_check_constraint(
        "cohort_member_role_check", "cohort_members", "role IN ('owner', 'editor', 'viewer')"
    )
