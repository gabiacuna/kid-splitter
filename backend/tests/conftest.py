"""Shared fixtures. DB fixtures need TEST_DATABASE_URL and FAIL (never skip) without it.

Tests that don't touch the database never use these fixtures, so they run without it.
The app modules are imported inside fixtures: app.db reads DATABASE_URL at import time.

The client_as identity is carried in the X-Test-Teacher-Id header. One dependency override
for current_teacher reads it, so several clients with different teachers can coexist.
"""
import asyncio
import os
import subprocess
import sys
import uuid
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND_DIR))

TEST_TEACHER_HEADER = "X-Test-Teacher-Id"

APP_TABLES = (
    "teachers, cohorts, cohort_members, cohort_invites, students, binary_constraints, "
    "unary_constraints, solutions, class_assignments"
)


# Every test connection gives up on a lock after 15 s instead of waiting forever (a stuck
# session from an earlier run would otherwise hang the whole suite).
TEST_CONNECT_ARGS = {"statement_cache_size": 0, "server_settings": {"lock_timeout": "15s"}}


def _require_test_db_url() -> str:
    url = os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.fail(
            "TEST_DATABASE_URL is not set. Point it at a disposable Postgres database, e.g. "
            "postgresql+asyncpg://postgres:test@localhost:5433/kidsplitter_test"
        )
    # The fixtures DROP SCHEMA public: refuse anything that isn't a local throwaway database,
    # so a copied DATABASE_URL can never wipe the dev or production project.
    from sqlalchemy.engine import make_url
    host = make_url(url).host or ""
    if host not in {"localhost", "127.0.0.1", "::1"}:
        pytest.fail(f"TEST_DATABASE_URL must point at a local database, not {host!r}")
    return url


@pytest.fixture(scope="session")
def migrated_db_url() -> str:
    """Reset the test schema and migrate it to head once per session. Returns the URL."""
    url = _require_test_db_url()

    async def _reset() -> None:
        from sqlalchemy import text
        from sqlalchemy.ext.asyncio import create_async_engine
        from sqlalchemy.pool import NullPool

        engine = create_async_engine(
            url, poolclass=NullPool, connect_args=TEST_CONNECT_ARGS
        )
        try:
            async with engine.begin() as conn:
                await conn.execute(text("DROP SCHEMA public CASCADE"))
                await conn.execute(text("CREATE SCHEMA public"))
        finally:
            await engine.dispose()

    asyncio.run(_reset())
    subprocess.run(
        ["uv", "run", "alembic", "upgrade", "head"],
        cwd=BACKEND_DIR,
        env={**os.environ, "DATABASE_URL": url},
        check=True,
        timeout=120,
    )
    return url


@pytest.fixture
async def db(migrated_db_url):
    """AsyncSession on a fresh engine. After the test: close, TRUNCATE all app tables, dispose."""
    from sqlalchemy import text
    from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
    from sqlalchemy.pool import NullPool

    # Cohort's relationships name Student and Solution: every mapper must be loaded first.
    import app.models.cohort  # noqa: F401
    import app.models.constraint  # noqa: F401
    import app.models.teacher  # noqa: F401
    import app.models.membership  # noqa: F401
    import app.models.solution  # noqa: F401
    import app.models.student  # noqa: F401

    engine = create_async_engine(
        migrated_db_url,
        poolclass=NullPool,
        connect_args=TEST_CONNECT_ARGS,
    )
    session = AsyncSession(engine, expire_on_commit=False)
    try:
        yield session
    finally:
        await session.close()
        async with engine.begin() as conn:
            await conn.execute(text(f"TRUNCATE {APP_TABLES} RESTART IDENTITY CASCADE"))
        await engine.dispose()


@pytest.fixture
async def make_teacher(db):
    """async make_teacher(email=None, school="Colegio Test", display_name=None) -> Teacher (committed).

    display_name None is a teacher from before display names existed."""
    from app.models.teacher import Teacher

    async def _make(
        email: str | None = None, school: str = "Colegio Test", display_name: str | None = None,
    ) -> Teacher:
        teacher = Teacher(
            email=email or f"teacher-{uuid.uuid4().hex[:10]}@test.cl",
            school_name=school,
            display_name=display_name,
        )
        db.add(teacher)
        await db.commit()
        return teacher

    return _make


@pytest.fixture
async def make_cohort(db):
    """async make_cohort(owner, name="3B") -> Cohort (committed).

    Creates the Cohort and the owner CohortMember, the way the router will. Inserting the
    owner row by hand avoids a clash with the AFTER INSERT trigger on cohorts.
    """
    from sqlalchemy.dialects.postgresql import insert
    from app.models.cohort import Cohort
    from app.models.membership import CohortMember

    async def _make(owner, name: str = "3B"):
        cohort = Cohort(teacher_id=owner.id, name=name, num_classes=2)
        db.add(cohort)
        await db.flush()
        await db.execute(
            insert(CohortMember)
            .values(cohort_id=cohort.id, teacher_id=owner.id, role="owner")
            .on_conflict_do_nothing()
        )
        await db.commit()
        return cohort

    return _make


@pytest.fixture
async def add_member(db):
    """async add_member(cohort, teacher, role) -> CohortMember (committed). role is a string."""
    from app.models.membership import CohortMember

    async def _add(cohort, teacher, role: str) -> CohortMember:
        member = CohortMember(cohort_id=cohort.id, teacher_id=teacher.id, role=role)
        db.add(member)
        await db.commit()
        return member

    return _add


@pytest.fixture
async def client_as(db):
    """client_as(teacher) -> httpx.AsyncClient that acts as that teacher.

    Sends the X-Test-Teacher-Id header; the current_teacher override loads that teacher
    from the test database, sets request.state.teacher_id like the real dependency, and
    otherwise raises 401. get_db yields sessions from the test engine.
    """
    import httpx
    from fastapi import Depends, HTTPException, Request
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

    from app.db import get_db
    from app.dependencies import current_teacher
    from app.limiter import limiter
    from app.main import app
    from app.models.teacher import Teacher

    sessions = async_sessionmaker(db.bind, expire_on_commit=False)

    async def _override_get_db():
        async with sessions() as session:
            yield session

    async def _override_current_teacher(
        request: Request, session: AsyncSession = Depends(get_db)
    ) -> Teacher:
        teacher_id = request.headers.get(TEST_TEACHER_HEADER)
        teacher = await session.get(Teacher, teacher_id) if teacher_id else None
        if teacher is None:
            raise HTTPException(status_code=401)
        request.state.teacher_id = teacher.id
        return teacher

    clients: list[httpx.AsyncClient] = []

    def _client_as(teacher) -> httpx.AsyncClient:
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://test",
            headers={TEST_TEACHER_HEADER: teacher.id},
        )
        clients.append(client)
        return client

    limiter.reset()
    app.dependency_overrides[current_teacher] = _override_current_teacher
    app.dependency_overrides[get_db] = _override_get_db
    try:
        yield _client_as
    finally:
        app.dependency_overrides.pop(current_teacher, None)
        app.dependency_overrides.pop(get_db, None)
        limiter.reset()
        # Closing needs the event loop, so run it on the fixture's own loop.
        for client in clients:
            await client.aclose()
