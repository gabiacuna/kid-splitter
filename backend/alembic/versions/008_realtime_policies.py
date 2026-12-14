"""Realtime policies for private cohort channels

Revision ID: 008
Revises: 007
Create Date: 2026-12-13

Supabase Realtime checks every join of a private channel (SELECT on realtime.messages) and every
send (INSERT) against the policies on realtime.messages. These let a signed-in teacher use the
topic cohort:<id> only when they are a member of that cohort, matched by the email in their
Supabase access token.

- Schema kid_private (not exposed by the Data API) holds can_access_cohort_topic(topic). It is
  SECURITY DEFINER so the policy can read cohort_members and teachers without `authenticated`
  having any privilege on those tables. search_path is empty, so every name is qualified.
- Only `authenticated` may execute it: not anon, not PUBLIC.
- Policies for `authenticated` on realtime.messages cover the 'broadcast' and 'presence'
  extensions only. Row Level Security on realtime.messages is already enabled by Supabase and
  is not changed here.

On plain Postgres (local dev, CI) there is no realtime schema and no auth.jwt(): the migration
creates nothing, and the downgrade is a no-op. Idempotent.
"""
from alembic import op

revision = "008"
down_revision = "007"
branch_labels = None
depends_on = None

TOPIC_CHECK = """
    kid_private.can_access_cohort_topic((select realtime.topic()))
    AND extension IN ('broadcast', 'presence')
"""

UPGRADE_SQL = f"""
DO $do$
DECLARE
    has_supabase boolean;
BEGIN
    SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'realtime')
       AND EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                   WHERE n.nspname = 'auth' AND p.proname = 'jwt')
      INTO has_supabase;
    IF NOT has_supabase THEN
        RETURN;
    END IF;

    CREATE SCHEMA IF NOT EXISTS kid_private;

    CREATE OR REPLACE FUNCTION kid_private.can_access_cohort_topic(topic text)
    RETURNS boolean
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = ''
    AS $fn$
        SELECT EXISTS (
            SELECT 1
            FROM public.cohort_members m
            JOIN public.cohorts c ON c.id = m.cohort_id
            JOIN public.teachers t ON t.id = m.teacher_id
            WHERE topic = 'cohort:' || c.id
              AND lower(t.email) = lower(auth.jwt() ->> 'email')
        );
    $fn$;

    REVOKE ALL ON FUNCTION kid_private.can_access_cohort_topic(text) FROM PUBLIC, anon;
    GRANT USAGE ON SCHEMA kid_private TO authenticated;
    GRANT EXECUTE ON FUNCTION kid_private.can_access_cohort_topic(text) TO authenticated;

    DROP POLICY IF EXISTS cohort_members_can_receive ON realtime.messages;
    CREATE POLICY cohort_members_can_receive ON realtime.messages
        FOR SELECT TO authenticated
        USING ({TOPIC_CHECK});

    DROP POLICY IF EXISTS cohort_members_can_send ON realtime.messages;
    CREATE POLICY cohort_members_can_send ON realtime.messages
        FOR INSERT TO authenticated
        WITH CHECK ({TOPIC_CHECK});
END
$do$;
"""

DOWNGRADE_SQL = """
DO $do$
BEGIN
    IF to_regclass('realtime.messages') IS NOT NULL THEN
        DROP POLICY IF EXISTS cohort_members_can_receive ON realtime.messages;
        DROP POLICY IF EXISTS cohort_members_can_send ON realtime.messages;
    END IF;
END
$do$;
"""


def upgrade() -> None:
    op.execute(UPGRADE_SQL)


def downgrade() -> None:
    op.execute(DOWNGRADE_SQL)
    op.execute("DROP FUNCTION IF EXISTS kid_private.can_access_cohort_topic(text)")
    op.execute("DROP SCHEMA IF EXISTS kid_private")
