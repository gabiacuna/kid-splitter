"""teacher display name

Revision ID: 009
Revises: 008
Create Date: 2026-12-13

Additive only: the previous release keeps running against this schema.

- teachers.display_name: the short name shown next to a teacher (a name tag such as "Ana"),
  in place of the email. Nullable: teachers who signed up before this existed have none until
  they set one. Validated by the app (1-40 characters, plain text), not by the database.
"""
from alembic import op
import sqlalchemy as sa

revision = "009"
down_revision = "008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("teachers", sa.Column("display_name", sa.String(), nullable=True))


def downgrade() -> None:
    op.drop_column("teachers", "display_name")
