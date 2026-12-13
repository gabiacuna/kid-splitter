"""row versions and last editor on students and constraints

Revision ID: 006
Revises: 005
Create Date: 2026-12-13

Additive only: the previous release keeps running against this schema.

- version: starts at 1. A BEFORE UPDATE trigger adds 1 on every UPDATE, so the counter lives in
  the database and writes from the previous release (which knows nothing about versions)
  still bump it.
- updated_by: the teacher who made the last write. NULL for rows written by the previous
  release, and set NULL if that teacher is deleted.
"""
from alembic import op
import sqlalchemy as sa

revision = "006"
down_revision = "005"
branch_labels = None
depends_on = None

VERSIONED_TABLES = ("students", "binary_constraints", "unary_constraints")


def upgrade() -> None:
    for table in VERSIONED_TABLES:
        op.add_column(
            table,
            sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        )
        op.add_column(
            table,
            sa.Column(
                "updated_by",
                sa.String(),
                sa.ForeignKey("teachers.id", ondelete="SET NULL"),
                nullable=True,
            ),
        )

    op.execute(
        """
        CREATE OR REPLACE FUNCTION bump_row_version() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            NEW.version := OLD.version + 1;
            RETURN NEW;
        END
        $$;
        """
    )
    for table in VERSIONED_TABLES:
        op.execute(
            f"""
            CREATE TRIGGER {table}_bump_version
            BEFORE UPDATE ON {table}
            FOR EACH ROW EXECUTE FUNCTION bump_row_version();
            """
        )


def downgrade() -> None:
    for table in VERSIONED_TABLES:
        op.execute(f"DROP TRIGGER IF EXISTS {table}_bump_version ON {table}")
    op.execute("DROP FUNCTION IF EXISTS bump_row_version()")
    for table in VERSIONED_TABLES:
        op.drop_column(table, "updated_by")
        op.drop_column(table, "version")
