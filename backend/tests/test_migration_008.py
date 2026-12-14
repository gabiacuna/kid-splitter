"""Migration 008 (Realtime policies for private cohort channels).

On plain Postgres (local dev, CI) the migration does nothing. The policy tests build a small
stand-in for Supabase's `realtime` and `auth` schemas, run the migration against it, and check
who can join and send on cohort:<id> topics. Needs TEST_DATABASE_URL.
Run: TEST_DATABASE_URL=... uv run pytest tests/test_migration_008.py
"""
import json
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

BACKEND_DIR = Path(__file__).resolve().parents[1]

# One statement per entry: asyncpg runs a single statement per execute().
STUB_STATEMENTS = [
    "CREATE SCHEMA realtime",
    "CREATE TABLE realtime.messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), topic text NOT NULL, "
    "extension text NOT NULL, event text, payload jsonb)",
    "ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY",
    "CREATE FUNCTION realtime.topic() RETURNS text LANGUAGE sql STABLE "
    "AS $$ SELECT current_setting('realtime.topic', true) $$",
    "CREATE SCHEMA auth",
    "CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE "
    "AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$",
]


def _alembic(url: str, *args: str) -> None:
    subprocess.run(
        ["uv", "run", "alembic", *args],
        cwd=BACKEND_DIR,
        env={**os.environ, "DATABASE_URL": url},
        check=True,
    )


async def _version(db) -> str:
    return await db.scalar(text("SELECT version_num FROM alembic_version"))


async def _exists(db, sql: str) -> bool:
    return bool(await db.scalar(text(sql)))


async def _policies(db) -> set[str]:
    rows = await db.execute(text("SELECT policyname FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages'"))
    return {r[0] for r in rows.all()}


async def test_head_is_009_and_plain_postgres_has_no_realtime_objects(db):
    assert await _version(db) == "009"
    assert not await _exists(db, "SELECT 1 FROM pg_namespace WHERE nspname IN ('realtime', 'kid_private')")
    assert await _policies(db) == set()


def test_upgrade_and_downgrade_succeed_on_plain_postgres(migrated_db_url):
    _alembic(migrated_db_url, "downgrade", "007")
    _alembic(migrated_db_url, "upgrade", "head")


@pytest.fixture
async def supabase_stub(db, migrated_db_url):
    """Back to 007, stand-in Supabase schemas, then 008 on top. Torn down to plain Postgres."""
    created_roles = []
    for role in ("anon", "authenticated"):
        if not await _exists(db, f"SELECT 1 FROM pg_roles WHERE rolname = '{role}'"):
            await db.execute(text(f"CREATE ROLE {role} NOLOGIN"))
            created_roles.append(role)
    await db.commit()

    _alembic(migrated_db_url, "downgrade", "007")
    for statement in STUB_STATEMENTS:
        await db.execute(text(statement))
    await db.execute(text("GRANT USAGE ON SCHEMA realtime, auth TO authenticated"))
    await db.execute(text("GRANT SELECT, INSERT ON realtime.messages TO authenticated"))
    await db.commit()
    _alembic(migrated_db_url, "upgrade", "head")
    try:
        yield SimpleNamespace(created_roles=created_roles)
    finally:
        await db.rollback()
        _alembic(migrated_db_url, "downgrade", "007")
        await db.execute(text("DROP SCHEMA IF EXISTS realtime CASCADE"))
        await db.execute(text("DROP SCHEMA IF EXISTS auth CASCADE"))
        for role in created_roles:
            await db.execute(text(f"DROP ROLE IF EXISTS {role}"))
        await db.commit()
        # Later tests expect the current schema; the downgrade above must not leak out.
        _alembic(migrated_db_url, "upgrade", "head")


async def test_the_policies_and_helper_function_are_installed(db, supabase_stub):
    assert await _policies(db) == {"cohort_members_can_receive", "cohort_members_can_send"}
    assert await _exists(db, "SELECT 1 FROM pg_namespace WHERE nspname = 'kid_private'")
    # Definer rights with a fixed search_path, and not callable by anon or by PUBLIC.
    row = (await db.execute(text(
        "SELECT prosecdef, proconfig, has_function_privilege('anon', oid, 'EXECUTE') AS anon_can, "
        "has_function_privilege('authenticated', oid, 'EXECUTE') AS auth_can "
        "FROM pg_proc WHERE proname = 'can_access_cohort_topic'"
    ))).one()
    assert row.prosecdef is True
    assert "search_path=" in " ".join(row.proconfig or [])
    assert row.anon_can is False
    assert row.auth_can is True


async def _seed_cohorts(db) -> None:
    """Two cohorts, each owned by one teacher (the cohort trigger from 005 adds the owner row),
    plus a stranger who belongs to neither. Emails are the JWT claim the policy reads."""
    for teacher_id, email in (("t-a", "member-a@test.cl"), ("t-b", "member-b@test.cl"), ("t-x", "stranger@test.cl")):
        await db.execute(text("INSERT INTO teachers (id, email, school_name) VALUES (:id, :email, 'Colegio')"),
                         {"id": teacher_id, "email": email})
    await db.execute(text("INSERT INTO cohorts (id, teacher_id, name, num_classes) VALUES ('ca', 't-a', 'A', 2)"))
    await db.execute(text("INSERT INTO cohorts (id, teacher_id, name, num_classes) VALUES ('cb', 't-b', 'B', 2)"))
    for extension in ("broadcast", "presence"):
        for topic in ("cohort:ca", "cohort:cb"):
            await db.execute(text(
                "INSERT INTO realtime.messages (topic, extension, event, payload) VALUES (:t, :e, 'change', '{}')"
            ), {"t": topic, "e": extension})
    await db.commit()


async def _visible(db, email: str, topic: str, extension: str = "broadcast") -> int:
    """How many rows a user with this email sees on this topic (as the authenticated role)."""
    try:
        await db.execute(text("SET LOCAL ROLE authenticated"))
        await db.execute(text(
            "SELECT set_config('request.jwt.claims', :claims, true), set_config('realtime.topic', :topic, true)"
        ), {"claims": json.dumps({"email": email}), "topic": topic})
        return await db.scalar(text(
            "SELECT count(*) FROM realtime.messages WHERE topic = realtime.topic() AND extension = :e"
        ), {"e": extension})
    finally:
        await db.rollback()


async def _try_send(db, email: str, topic: str, extension: str = "broadcast") -> bool:
    try:
        await db.execute(text("SET LOCAL ROLE authenticated"))
        await db.execute(text(
            "SELECT set_config('request.jwt.claims', :claims, true), set_config('realtime.topic', :topic, true)"
        ), {"claims": json.dumps({"email": email}), "topic": topic})
        await db.execute(text(
            "INSERT INTO realtime.messages (topic, extension, event, payload) VALUES (:t, :e, 'change', '{}')"
        ), {"t": topic, "e": extension})
        return True
    except DBAPIError:
        return False
    finally:
        await db.rollback()


async def test_a_member_can_join_and_send_on_their_own_cohort_only(db, supabase_stub):
    await _seed_cohorts(db)

    assert await _visible(db, "member-a@test.cl", "cohort:ca") == 1
    assert await _visible(db, "member-a@test.cl", "cohort:cb") == 0
    assert await _try_send(db, "member-a@test.cl", "cohort:ca") is True
    assert await _try_send(db, "member-a@test.cl", "cohort:cb") is False


async def test_a_non_member_can_neither_join_nor_send(db, supabase_stub):
    await _seed_cohorts(db)

    assert await _visible(db, "stranger@test.cl", "cohort:ca") == 0
    assert await _visible(db, "stranger@test.cl", "cohort:cb") == 0
    assert await _try_send(db, "stranger@test.cl", "cohort:ca") is False


async def test_a_removed_member_loses_join_and_send_immediately(db, supabase_stub):
    await _seed_cohorts(db)
    await db.execute(text("INSERT INTO cohort_members (cohort_id, teacher_id, role) VALUES ('ca', 't-b', 'viewer')"))
    await db.commit()
    assert await _visible(db, "member-b@test.cl", "cohort:ca") == 1

    await db.execute(text("DELETE FROM cohort_members WHERE cohort_id = 'ca' AND teacher_id = 't-b'"))
    await db.commit()

    assert await _visible(db, "member-b@test.cl", "cohort:ca") == 0
    assert await _try_send(db, "member-b@test.cl", "cohort:ca") is False


async def test_only_broadcast_and_presence_messages_are_visible_or_sendable(db, supabase_stub):
    await _seed_cohorts(db)

    assert await _visible(db, "member-a@test.cl", "cohort:ca", "presence") == 1
    assert await _visible(db, "member-a@test.cl", "cohort:ca", "postgres_changes") == 0
    assert await _try_send(db, "member-a@test.cl", "cohort:ca", "postgres_changes") is False


async def test_a_missing_email_claim_grants_nothing(db, supabase_stub):
    await _seed_cohorts(db)
    try:
        await db.execute(text("SET LOCAL ROLE authenticated"))
        await db.execute(text("SELECT set_config('realtime.topic', 'cohort:ca', true)"))
        assert await db.scalar(text("SELECT count(*) FROM realtime.messages")) == 0
    finally:
        await db.rollback()


async def test_downgrade_removes_the_policies_function_and_schema_and_upgrade_restores_them(db, migrated_db_url, supabase_stub):
    _alembic(migrated_db_url, "downgrade", "007")
    assert await _policies(db) == set()
    assert not await _exists(db, "SELECT 1 FROM pg_namespace WHERE nspname = 'kid_private'")

    _alembic(migrated_db_url, "upgrade", "head")
    assert await _policies(db) == {"cohort_members_can_receive", "cohort_members_can_send"}
