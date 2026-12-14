"""Migration 005 (cohort_members, cohort_invites): backfill, owner trigger, constraints, cascades.
Needs TEST_DATABASE_URL.
Run: TEST_DATABASE_URL=... uv run pytest tests/test_migration_005.py
"""
import os
import subprocess
from pathlib import Path

import pytest
from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError

from app.models.membership import CohortInvite, CohortMember

BACKEND_DIR = Path(__file__).resolve().parents[1]


def _alembic(url: str, *args: str) -> None:
    subprocess.run(
        ["uv", "run", "alembic", *args],
        cwd=BACKEND_DIR,
        env={**os.environ, "DATABASE_URL": url},
        check=True,
    )


async def _member_roles(db, cohort_id: str) -> list[tuple[str, str]]:
    rows = await db.execute(
        select(CohortMember.teacher_id, CohortMember.role)
        .where(CohortMember.cohort_id == cohort_id)
        .order_by(CohortMember.teacher_id)
    )
    return [(t, r) for t, r in rows.all()]


async def test_backfill_creates_exactly_one_owner_per_existing_cohort(db, migrated_db_url):
    # Start from the state before 005, insert cohorts the old way, then migrate forward.
    _alembic(migrated_db_url, "downgrade", "004")
    try:
        await db.execute(text(
            "INSERT INTO teachers (id, email, school_name) VALUES "
            "('t1', 'a@test.cl', 'Colegio A'), ('t2', 'b@test.cl', 'Colegio B')"
        ))
        await db.execute(text(
            "INSERT INTO cohorts (id, teacher_id, name, num_classes) VALUES "
            "('c1', 't1', 'Uno', 2), ('c2', 't1', 'Dos', 3), ('c3', 't2', 'Tres', 2)"
        ))
        await db.commit()
    finally:
        _alembic(migrated_db_url, "upgrade", "head")

    assert await _member_roles(db, "c1") == [("t1", "owner")]
    assert await _member_roles(db, "c2") == [("t1", "owner")]
    assert await _member_roles(db, "c3") == [("t2", "owner")]
    total = await db.scalar(select(func.count()).select_from(CohortMember))
    assert total == 3


async def test_insert_without_member_row_creates_owner_via_trigger(db, make_teacher):
    teacher = await make_teacher()
    # Old-release style: only cohorts.teacher_id is set, no cohort_members row.
    await db.execute(
        text("INSERT INTO cohorts (id, teacher_id, name, num_classes) VALUES ('raw1', :t, 'Raw', 2)"),
        {"t": teacher.id},
    )
    await db.commit()

    assert await _member_roles(db, "raw1") == [(teacher.id, "owner")]


async def test_second_owner_for_same_cohort_violates_unique_index(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher()
    other = await make_teacher()
    cohort = await make_cohort(owner)
    # Read ids first: the rollback after a failed flush expires ORM objects.
    cohort_id, owner_id = cohort.id, owner.id

    with pytest.raises(IntegrityError):
        await add_member(cohort, other, "owner")
    await db.rollback()

    assert await _member_roles(db, cohort_id) == [(owner_id, "owner")]


async def test_deleting_teacher_cascades_memberships(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher()
    editor = await make_teacher()
    cohort = await make_cohort(owner)
    await add_member(cohort, editor, "editor")

    await db.execute(text("DELETE FROM teachers WHERE id = :id"), {"id": editor.id})
    await db.commit()

    assert await _member_roles(db, cohort.id) == [(owner.id, "owner")]


async def test_deleting_cohort_cascades_members_and_invites(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher()
    editor = await make_teacher()
    cohort = await make_cohort(owner)
    await add_member(cohort, editor, "editor")
    db.add(CohortInvite(
        cohort_id=cohort.id,
        email="new@test.cl",
        role="viewer",
        token_hash="hash-cascade",
        invited_by=owner.id,
        expires_at=func.now(),
    ))
    await db.commit()

    await db.execute(text("DELETE FROM cohorts WHERE id = :id"), {"id": cohort.id})
    await db.commit()

    assert await db.scalar(select(func.count()).select_from(CohortMember)) == 0
    assert await db.scalar(select(func.count()).select_from(CohortInvite)) == 0


async def test_member_role_check_rejects_admin(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher()
    other = await make_teacher()
    cohort = await make_cohort(owner)

    with pytest.raises(IntegrityError):
        await add_member(cohort, other, "admin")
    await db.rollback()


async def test_invite_role_check_rejects_owner(db, make_teacher, make_cohort):
    owner = await make_teacher()
    cohort = await make_cohort(owner)

    db.add(CohortInvite(
        cohort_id=cohort.id,
        email="new@test.cl",
        role="owner",
        token_hash="hash-owner-role",
        invited_by=owner.id,
        expires_at=func.now(),
    ))
    with pytest.raises(IntegrityError):
        await db.commit()
    await db.rollback()
