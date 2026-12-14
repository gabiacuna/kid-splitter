"""shared cohorts: membership and invite tables

Revision ID: 005
Revises: 004
Create Date: 2026-12-13

Additive only: the previous release keeps running against this schema.

- cohort_members: one row per (cohort, teacher) with a role. Exactly one owner per cohort
  (partial unique index). Backfilled from cohorts.teacher_id.
- cohort_invites: email-bound invite links. Only the SHA-256 hash of the token is stored.
- A trigger on cohorts adds the owner row for cohorts inserted without one (the previous
  release only knows cohorts.teacher_id, and rollbacks create cohorts the same way).
- Same lockdown as 004 for both new tables.
"""
from alembic import op
import sqlalchemy as sa

revision = "005"
down_revision = "004"
branch_labels = None
depends_on = None

NEW_TABLES = ("cohort_members", "cohort_invites")


def upgrade() -> None:
    op.create_table(
        "cohort_members",
        sa.Column("cohort_id", sa.String(), sa.ForeignKey("cohorts.id", ondelete="CASCADE"), nullable=False),
        sa.Column("teacher_id", sa.String(), sa.ForeignKey("teachers.id", ondelete="CASCADE"), nullable=False),
        sa.Column("role", sa.String(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("cohort_id", "teacher_id", name="cohort_members_pkey"),
        sa.CheckConstraint("role IN ('owner', 'editor', 'viewer')", name="cohort_member_role_check"),
    )
    op.create_index(
        "ux_cohort_members_one_owner",
        "cohort_members",
        ["cohort_id"],
        unique=True,
        postgresql_where=sa.text("role = 'owner'"),
    )
    op.create_index("ix_cohort_members_teacher_id", "cohort_members", ["teacher_id"])

    op.create_table(
        "cohort_invites",
        sa.Column("id", sa.String(), primary_key=True),
        sa.Column("cohort_id", sa.String(), sa.ForeignKey("cohorts.id", ondelete="CASCADE"), nullable=False),
        sa.Column("email", sa.String(), nullable=False),
        sa.Column("role", sa.String(), nullable=False),
        sa.Column("token_hash", sa.String(), nullable=False, unique=True),
        sa.Column("invited_by", sa.String(), sa.ForeignKey("teachers.id", ondelete="SET NULL"), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("accepted_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("accepted_by", sa.String(), sa.ForeignKey("teachers.id", ondelete="SET NULL"), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint("role IN ('editor', 'viewer')", name="cohort_invite_role_check"),
    )
    op.create_index("ix_cohort_invites_cohort_id", "cohort_invites", ["cohort_id"])

    # Backfill: every existing cohort gets its creator as owner.
    op.execute(
        """
        INSERT INTO cohort_members (cohort_id, teacher_id, role, created_at)
        SELECT id, teacher_id, 'owner', created_at FROM cohorts
        ON CONFLICT DO NOTHING
        """
    )

    # Fallback for inserts that don't add the owner row themselves (old release, rollbacks).
    op.execute(
        """
        CREATE OR REPLACE FUNCTION cohort_members_add_owner() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            INSERT INTO cohort_members (cohort_id, teacher_id, role)
            VALUES (NEW.id, NEW.teacher_id, 'owner')
            ON CONFLICT DO NOTHING;
            RETURN NEW;
        END
        $$;
        """
    )
    op.execute(
        """
        CREATE TRIGGER cohorts_add_owner_member
        AFTER INSERT ON cohorts
        FOR EACH ROW EXECUTE FUNCTION cohort_members_add_owner();
        """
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
    op.execute("DROP TRIGGER IF EXISTS cohorts_add_owner_member ON cohorts")
    op.execute("DROP FUNCTION IF EXISTS cohort_members_add_owner()")
    op.drop_table("cohort_invites")
    op.drop_table("cohort_members")
