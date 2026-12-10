"""lock the app's tables against Supabase's Data API

Revision ID: 004
Revises: 003
Create Date: 2026-12-10

Supabase serves every table in the `public` schema over its REST/GraphQL Data API to the
`anon` and `authenticated` roles. Only this backend should touch these tables, so:

- Row Level Security is enabled with no policies: those roles see no rows and can change
  none. The backend connects as the tables' owner (`postgres`), which RLS doesn't apply
  to, so the app is unaffected.
- Their table privileges are revoked as well, so the API refuses outright.

On a plain Postgres (local dev, CI) the Supabase roles don't exist: the revokes are
skipped and enabling RLS changes nothing for the owner. Idempotent.
"""
from alembic import op

revision = "004"
down_revision = "003"
branch_labels = None
depends_on = None

TABLES = (
    "teachers",
    "cohorts",
    "students",
    "binary_constraints",
    "unary_constraints",
    "solutions",
    "class_assignments",
    "alembic_version",
)


def upgrade() -> None:
    for table in TABLES:
        op.execute(f"ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY")
    op.execute(
        f"""
        DO $$
        DECLARE r text;
        BEGIN
            FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
                IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
                    EXECUTE format('REVOKE ALL ON TABLE {", ".join("public." + t for t in TABLES)} FROM %I', r);
                END IF;
            END LOOP;
        END
        $$;
        """
    )


def downgrade() -> None:
    # Re-enabling access through the Data API is deliberately not automated.
    for table in TABLES:
        op.execute(f"ALTER TABLE public.{table} DISABLE ROW LEVEL SECURITY")
