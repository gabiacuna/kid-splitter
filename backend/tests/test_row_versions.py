"""Row versions and field-level conflict detection (spec: phase2-spec, "Migration 006", "API", "Tests").

Every write bumps `version` through a DB trigger. PUTs accept `version` (the version the client
last saw) and `base` (the value the client last saw for each field it changes):
- no version: old behaviour
- matching version: apply
- stale version: 409 only when a changed field differs from its base; otherwise apply
- forced write: resend with the current version

Needs TEST_DATABASE_URL. Run: TEST_DATABASE_URL=... uv run pytest tests/test_row_versions.py
"""
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import delete, select, text

from app.models.constraint import BinaryConstraint, UnaryConstraint
from app.models.student import Student

BACKEND_DIR = Path(__file__).resolve().parents[1]


def _alembic(url: str, *args: str) -> None:
    subprocess.run(
        ["uv", "run", "alembic", *args],
        cwd=BACKEND_DIR,
        env={**os.environ, "DATABASE_URL": url},
        check=True,
    )


async def _row(db, table, row_id) -> dict:
    """Column select, not the ORM: the identity map may hold a stale copy."""
    return (await db.execute(select(table).where(table.c.id == row_id))).mappings().one()


@pytest.fixture
async def world(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher(school="Colegio Owner")
    editor = await make_teacher(school="Colegio Editor")
    cohort = await make_cohort(owner, name="3B")
    await add_member(cohort, editor, "editor")

    s1 = Student(cohort_id=cohort.id, first_name="Ana", last_name="Pérez", tags=["esl"],
                 import_source="manual", gender="girl")
    s2 = Student(cohort_id=cohort.id, first_name="Beto", last_name="Soto", tags=[],
                 import_source="manual")
    db.add_all([s1, s2])
    await db.commit()
    binary = BinaryConstraint(cohort_id=cohort.id, student_a_id=s1.id, student_b_id=s2.id,
                              type="together", is_hard=False, weight=1.0, notes="antes")
    unary = UnaryConstraint(cohort_id=cohort.id, student_id=s1.id, type="small_class",
                            is_hard=False, weight=1.0)
    db.add_all([binary, unary])
    await db.commit()
    return SimpleNamespace(owner=owner, editor=editor, cohort=cohort, s1=s1, s2=s2,
                           binary=binary, unary=unary)


# One entry per versioned PUT. `mine` is what the owner sends; `theirs_conflict` changes the
# same field, `theirs_disjoint` changes a different one. `original` is the value both saw.
def _student(w):
    return dict(
        table=Student.__table__, id=w.s1.id, path=f"/api/students/{w.s1.id}",
        mine={"first_name": "Lucía"}, original={"first_name": "Ana"},
        theirs_conflict={"first_name": "Ana Luz"}, theirs_disjoint={"tags": ["nuevo"]},
        field="first_name", mine_value="Lucía", theirs_value="Ana Luz",
    )


def _binary(w):
    return dict(
        table=BinaryConstraint.__table__, id=w.binary.id,
        path=f"/api/constraints/binary/{w.binary.id}",
        mine={"weight": 2.0}, original={"weight": 1.0},
        theirs_conflict={"weight": 3.0}, theirs_disjoint={"notes": "otro"},
        field="weight", mine_value=2.0, theirs_value=3.0,
    )


def _unary(w):
    return dict(
        table=UnaryConstraint.__table__, id=w.unary.id,
        path=f"/api/constraints/unary/{w.unary.id}",
        mine={"weight": 2.0}, original={"weight": 1.0},
        theirs_conflict={"weight": 3.0}, theirs_disjoint={"is_hard": True},
        field="weight", mine_value=2.0, theirs_value=3.0,
    )


RESOURCES = {"student": _student, "binary": _binary, "unary": _unary}


@pytest.fixture(params=sorted(RESOURCES))
def case(request, world):
    return SimpleNamespace(name=request.param, **RESOURCES[request.param](world))


async def _theirs(client_as, editor, case, patch):
    """The other teacher's write, sent the old way (no version): it bumps the row."""
    r = await client_as(editor).put(case.path, json=patch)
    assert r.status_code == 200, r.text


async def test_matching_version_applies_and_bumps(db, client_as, world, case):
    v = (await _row(db, case.table, case.id))["version"]
    r = await client_as(world.owner).put(case.path, json={"version": v, **case.mine, "base": case.original})

    assert r.status_code == 200, r.text
    assert r.json()["version"] == v + 1
    assert r.json()["updated_by"]["teacher_id"] == world.owner.id
    row = await _row(db, case.table, case.id)
    assert row["version"] == v + 1
    assert row["updated_by"] == world.owner.id
    assert row[case.field] == case.mine_value


async def test_stale_version_with_disjoint_fields_keeps_both_changes(db, client_as, world, case):
    v = (await _row(db, case.table, case.id))["version"]
    await _theirs(client_as, world.editor, case, case.theirs_disjoint)

    r = await client_as(world.owner).put(case.path, json={"version": v, **case.mine, "base": case.original})

    assert r.status_code == 200, r.text
    row = await _row(db, case.table, case.id)
    assert row[case.field] == case.mine_value
    for field, value in case.theirs_disjoint.items():
        assert row[field] == value
    assert row["version"] == v + 2
    assert row["updated_by"] == world.owner.id


async def test_stale_version_same_field_conflicts_and_changes_nothing(db, client_as, world, case):
    v = (await _row(db, case.table, case.id))["version"]
    await _theirs(client_as, world.editor, case, case.theirs_conflict)

    r = await client_as(world.owner).put(case.path, json={"version": v, **case.mine, "base": case.original})

    assert r.status_code == 409, r.text
    body = r.json()
    assert set(body) == {"detail", "conflicting_fields", "current"}
    assert body["detail"] == "conflict"
    assert body["conflicting_fields"] == [case.field]
    assert body["current"][case.field] == case.theirs_value
    assert body["current"]["version"] == v + 1
    assert body["current"]["updated_by"] == {"teacher_id": world.editor.id, "email": world.editor.email, "display_name": None}

    row = await _row(db, case.table, case.id)
    assert row[case.field] == case.theirs_value
    assert row["version"] == v + 1
    assert row["updated_by"] == world.editor.id


async def test_stale_version_with_base_matching_current_applies(db, client_as, world, case):
    v = (await _row(db, case.table, case.id))["version"]
    await _theirs(client_as, world.editor, case, case.theirs_conflict)

    # The owner saw the other teacher's value before editing: no conflict.
    r = await client_as(world.owner).put(
        case.path, json={"version": v, **case.mine, "base": case.theirs_conflict}
    )

    assert r.status_code == 200, r.text
    assert (await _row(db, case.table, case.id))[case.field] == case.mine_value


async def test_force_with_current_version_applies(db, client_as, world, case):
    v = (await _row(db, case.table, case.id))["version"]
    await _theirs(client_as, world.editor, case, case.theirs_conflict)
    owner = client_as(world.owner)
    conflict = await owner.put(case.path, json={"version": v, **case.mine, "base": case.original})
    assert conflict.status_code == 409

    current_version = conflict.json()["current"]["version"]
    r = await owner.put(case.path, json={"version": current_version, **case.mine, "base": case.original})

    assert r.status_code == 200, r.text
    row = await _row(db, case.table, case.id)
    assert row[case.field] == case.mine_value
    assert row["version"] == current_version + 1
    assert row["updated_by"] == world.owner.id


async def test_no_version_keeps_old_behaviour(db, client_as, world, case):
    await _theirs(client_as, world.editor, case, case.theirs_conflict)

    r = await client_as(world.owner).put(case.path, json=case.mine)

    assert r.status_code == 200, r.text
    assert (await _row(db, case.table, case.id))[case.field] == case.mine_value


async def test_deleted_row_is_404(db, client_as, world, case):
    v = (await _row(db, case.table, case.id))["version"]
    await db.execute(delete(case.table).where(case.table.c.id == case.id))
    await db.commit()

    r = await client_as(world.owner).put(case.path, json={"version": v, **case.mine, "base": case.original})

    assert r.status_code == 404


async def test_same_tags_in_other_order_is_not_a_conflict(db, client_as, world):
    v = (await _row(db, Student.__table__, world.s1.id))["version"]
    # The other teacher sets the tags in one order...
    await client_as(world.editor).put(f"/api/students/{world.s1.id}", json={"tags": ["esl", "nuevo"]})

    # ...and this teacher saved them in the other order: same set, no conflict.
    r = await client_as(world.owner).put(
        f"/api/students/{world.s1.id}",
        json={"version": v, "tags": ["nuevo", "esl"], "base": {"tags": ["nuevo", "esl"]}},
    )

    assert r.status_code == 200, r.text
    assert set((await _row(db, Student.__table__, world.s1.id))["tags"]) == {"esl", "nuevo"}


async def test_missing_base_counts_as_null(db, client_as, world):
    # Gender is null on s2. Base omits gender: null vs null is no conflict...
    v = (await _row(db, Student.__table__, world.s2.id))["version"]
    r = await client_as(world.owner).put(
        f"/api/students/{world.s2.id}", json={"version": v, "first_name": "Beto J", "base": {"first_name": "Beto"}, "gender": None}
    )
    assert r.status_code == 200, r.text

    # ...but if the other teacher has since set a gender, a missing base value conflicts.
    await client_as(world.editor).put(f"/api/students/{world.s2.id}", json={"gender": "boy"})
    r = await client_as(world.owner).put(
        f"/api/students/{world.s2.id}", json={"version": v, "gender": "girl", "base": {}}
    )
    assert r.status_code == 409
    assert r.json()["conflicting_fields"] == ["gender"]


async def test_create_student_sets_version_and_updated_by(client_as, world):
    r = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/students", json={"first_name": "Caro", "last_name": "Lee"}
    )

    assert r.status_code == 201, r.text
    assert r.json()["version"] == 1
    assert r.json()["updated_by"] == {"teacher_id": world.owner.id, "email": world.owner.email, "display_name": None}

    listed = await client_as(world.owner).get(f"/api/cohorts/{world.cohort.id}/students")
    caro = next(s for s in listed.json() if s["first_name"] == "Caro")
    assert caro["updated_by"]["teacher_id"] == world.owner.id


async def test_create_constraints_set_updated_by(db, client_as, world):
    owner = client_as(world.owner)
    binary = await owner.post(
        f"/api/cohorts/{world.cohort.id}/constraints/binary",
        json={"student_a_id": world.s1.id, "student_b_id": world.s2.id, "type": "separate"},
    )
    unary = await owner.post(
        f"/api/cohorts/{world.cohort.id}/constraints/unary",
        json={"student_id": world.s2.id, "type": "small_class"},
    )

    assert binary.status_code == 201, binary.text
    assert unary.status_code == 201, unary.text
    assert binary.json()["version"] == 1 and binary.json()["updated_by"]["teacher_id"] == world.owner.id
    assert unary.json()["version"] == 1 and unary.json()["updated_by"]["teacher_id"] == world.owner.id

    listed = (await owner.get(f"/api/cohorts/{world.cohort.id}/constraints")).json()
    new_ids = {binary.json()["id"], unary.json()["id"]}
    created = [c for c in listed["binary"] + listed["unary"] if c["id"] in new_ids]
    assert len(created) == 2
    assert all(c["updated_by"] == {"teacher_id": world.owner.id, "email": world.owner.email, "display_name": None} for c in created)


async def test_csv_import_confirm_sets_updated_by(db, client_as, world):
    r = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/students/import/confirm",
        json={"students": [{"row_index": 1, "first_name": "Carla", "last_name": "Muñoz", "tags": []}]},
    )

    assert r.status_code == 201, r.text
    new_id = r.json()["students"][0]["id"]
    assert r.json()["students"][0]["version"] == 1
    row = await _row(db, Student.__table__, new_id)
    assert row["updated_by"] == world.owner.id


async def test_migration_existing_rows_get_version_one(db, migrated_db_url, make_teacher):
    # Start from 005 (no version columns), insert rows the old way, then migrate forward.
    teacher = await make_teacher()  # before the downgrade: the ORM expects the current columns
    _alembic(migrated_db_url, "downgrade", "005")
    try:
        await db.execute(text(
            "INSERT INTO cohorts (id, teacher_id, name, num_classes) VALUES ('mc1', :t, 'Uno', 2)"
        ), {"t": teacher.id})
        await db.execute(text(
            "INSERT INTO students (id, cohort_id, first_name, last_name, tags) VALUES "
            "('ms1', 'mc1', 'Ana', 'Pérez', '{}'), ('ms2', 'mc1', 'Beto', 'Soto', '{}')"
        ))
        await db.execute(text(
            "INSERT INTO binary_constraints (id, cohort_id, student_a_id, student_b_id, type, is_hard, weight) "
            "VALUES ('mb1', 'mc1', 'ms1', 'ms2', 'together', false, 1.0)"
        ))
        await db.commit()
    finally:
        _alembic(migrated_db_url, "upgrade", "head")

    versions = (await db.execute(text(
        "SELECT (SELECT array_agg(version) FROM students WHERE cohort_id = 'mc1'), "
        "(SELECT version FROM binary_constraints WHERE id = 'mb1')"
    ))).one()
    assert versions[0] == [1, 1]
    assert versions[1] == 1


@pytest.mark.parametrize("table, sql, row", [
    ("students", "UPDATE students SET first_name = 'Otra' WHERE id = :id", "s1"),
    ("binary_constraints", "UPDATE binary_constraints SET weight = 2.0 WHERE id = :id", "binary"),
    ("unary_constraints", "UPDATE unary_constraints SET weight = 2.0 WHERE id = :id", "unary"),
])
async def test_raw_sql_update_bumps_version(db, world, table, sql, row):
    # Previous release: knows nothing about versions. The trigger still bumps the row.
    row_id = getattr(world, row).id

    await db.execute(text(sql), {"id": row_id})
    await db.commit()

    version = await db.scalar(text(f"SELECT version FROM {table} WHERE id = :id"), {"id": row_id})
    assert version == 2
