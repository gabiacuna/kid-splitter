"""Exact duplicate rules are rejected (409 with code `duplicate_rule`), in every write path.

Identity: same cohort, same unordered pair of students (both binary types are symmetric), same
type and same hard/soft priority. Weight and notes don't count. Unary: same student, type, tag,
parameter and priority.

Needs TEST_DATABASE_URL. Run: TEST_DATABASE_URL=... uv run pytest tests/test_duplicate_rules.py
"""
from types import SimpleNamespace

import pytest
from sqlalchemy import func, select

from app.models.constraint import BinaryConstraint, UnaryConstraint
from app.models.student import Student

DUPLICATE = {"code": "duplicate_rule", "message": "This rule already exists."}


@pytest.fixture
async def world(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher(school="Colegio Owner")
    cohort = await make_cohort(owner, name="3B")
    other_cohort = await make_cohort(owner, name="3C")
    students = [
        Student(cohort_id=cohort.id, first_name=n, last_name="Test", tags=[], import_source="manual")
        for n in ("Ana", "Beto", "Carla")
    ]
    elsewhere = Student(cohort_id=other_cohort.id, first_name="Dani", last_name="Otra",
                        tags=[], import_source="manual")
    db.add_all([*students, elsewhere])
    await db.commit()
    s1, s2, s3 = students
    return SimpleNamespace(owner=owner, cohort=cohort, other_cohort=other_cohort,
                           s1=s1, s2=s2, s3=s3, elsewhere=elsewhere)


def _binary_body(a, b, type="together", is_hard=False, weight=1.0, notes=None):
    return {"student_a_id": a, "student_b_id": b, "type": type,
            "is_hard": is_hard, "weight": weight, "notes": notes}


async def _count(db, model, cohort_id) -> int:
    return await db.scalar(select(func.count()).select_from(model).where(model.cohort_id == cohort_id))


async def test_duplicate_binary_create_is_409(db, client_as, world):
    owner = client_as(world.owner)
    url = f"/api/cohorts/{world.cohort.id}/constraints/binary"
    first = await owner.post(url, json=_binary_body(world.s1.id, world.s2.id))
    second = await owner.post(url, json=_binary_body(world.s1.id, world.s2.id))

    assert first.status_code == 201, first.text
    assert second.status_code == 409, second.text
    assert second.json()["detail"] == DUPLICATE
    assert await _count(db, BinaryConstraint, world.cohort.id) == 1


@pytest.mark.parametrize("type", ["together", "separate"])
async def test_reversed_pair_is_a_duplicate_for_symmetric_types(db, client_as, world, type):
    owner = client_as(world.owner)
    url = f"/api/cohorts/{world.cohort.id}/constraints/binary"
    assert (await owner.post(url, json=_binary_body(world.s1.id, world.s2.id, type))).status_code == 201

    r = await owner.post(url, json=_binary_body(world.s2.id, world.s1.id, type))

    assert r.status_code == 409, r.text
    assert r.json()["detail"] == DUPLICATE
    assert await _count(db, BinaryConstraint, world.cohort.id) == 1


async def test_same_pair_with_other_type_or_priority_is_allowed(db, client_as, world):
    owner = client_as(world.owner)
    url = f"/api/cohorts/{world.cohort.id}/constraints/binary"
    assert (await owner.post(url, json=_binary_body(world.s1.id, world.s2.id))).status_code == 201

    other_type = await owner.post(url, json=_binary_body(world.s1.id, world.s2.id, type="separate"))
    other_priority = await owner.post(url, json=_binary_body(world.s1.id, world.s2.id, is_hard=True))

    assert other_type.status_code == 201, other_type.text
    assert other_priority.status_code == 201, other_priority.text
    assert await _count(db, BinaryConstraint, world.cohort.id) == 3


async def test_same_rule_with_other_weight_or_notes_is_still_a_duplicate(db, client_as, world):
    # Weight and notes don't change what the validator sees, so they don't make a new rule.
    owner = client_as(world.owner)
    url = f"/api/cohorts/{world.cohort.id}/constraints/binary"
    assert (await owner.post(url, json=_binary_body(world.s1.id, world.s2.id))).status_code == 201

    r = await owner.post(url, json=_binary_body(world.s1.id, world.s2.id, weight=5.0, notes="otra"))

    assert r.status_code == 409, r.text


async def test_same_pair_in_another_cohort_is_allowed(db, client_as, world):
    owner = client_as(world.owner)
    assert (await owner.post(
        f"/api/cohorts/{world.cohort.id}/constraints/binary", json=_binary_body(world.s1.id, world.s2.id)
    )).status_code == 201
    # The same kind of pair, in a cohort that has its own students.
    extra = Student(cohort_id=world.other_cohort.id, first_name="Eli", last_name="Otra",
                    tags=[], import_source="manual")
    db.add(extra)
    await db.commit()

    r = await owner.post(
        f"/api/cohorts/{world.other_cohort.id}/constraints/binary",
        json=_binary_body(world.elsewhere.id, extra.id),
    )

    assert r.status_code == 201, r.text


async def test_update_into_a_duplicate_is_409(db, client_as, world):
    owner = client_as(world.owner)
    url = f"/api/cohorts/{world.cohort.id}/constraints/binary"
    first = (await owner.post(url, json=_binary_body(world.s1.id, world.s2.id))).json()
    second = (await owner.post(url, json=_binary_body(world.s1.id, world.s3.id))).json()

    # Move the second rule's student B onto the first rule's pair, in reversed order.
    r = await owner.put(f"/api/constraints/binary/{second['id']}",
                        json={"student_a_id": world.s2.id, "student_b_id": world.s1.id})

    assert r.status_code == 409, r.text
    assert r.json()["detail"] == DUPLICATE
    row = await db.get(BinaryConstraint, second["id"])
    await db.refresh(row)
    assert {row.student_a_id, row.student_b_id} == {world.s1.id, world.s3.id}


async def test_update_that_changes_nothing_is_200(db, client_as, world):
    owner = client_as(world.owner)
    url = f"/api/cohorts/{world.cohort.id}/constraints/binary"
    rule = (await owner.post(url, json=_binary_body(world.s1.id, world.s2.id))).json()

    same = await owner.put(f"/api/constraints/binary/{rule['id']}",
                           json={"student_a_id": world.s1.id, "student_b_id": world.s2.id,
                                 "type": "together", "is_hard": False, "weight": 1.0})
    notes_only = await owner.put(f"/api/constraints/binary/{rule['id']}", json={"notes": "nota"})
    reversed_self = await owner.put(f"/api/constraints/binary/{rule['id']}",
                                    json={"student_a_id": world.s2.id, "student_b_id": world.s1.id})

    assert same.status_code == 200, same.text
    assert notes_only.status_code == 200, notes_only.text
    assert reversed_self.status_code == 200, reversed_self.text


async def test_legacy_duplicate_can_still_be_edited_without_touching_its_identity(db, client_as, world):
    # Rows saved before this check may already be duplicates: editing the notes must still work.
    owner = client_as(world.owner)
    for _ in range(2):
        db.add(BinaryConstraint(cohort_id=world.cohort.id, student_a_id=world.s1.id,
                                student_b_id=world.s2.id, type="together", is_hard=False, weight=1.0))
    await db.commit()
    ids = (await db.execute(select(BinaryConstraint.id).where(BinaryConstraint.cohort_id == world.cohort.id))).scalars().all()

    r = await owner.put(f"/api/constraints/binary/{ids[0]}", json={"notes": "solo notas"})

    assert r.status_code == 200, r.text


async def test_duplicate_unary_create_is_409(db, client_as, world):
    owner = client_as(world.owner)
    url = f"/api/cohorts/{world.cohort.id}/constraints/unary"
    small = {"student_id": world.s1.id, "type": "small_class"}
    flagged = {"student_id": world.s1.id, "type": "max_flagged_peers", "tag": "esl", "parameter": 2}

    assert (await owner.post(url, json=small)).status_code == 201
    assert (await owner.post(url, json=flagged)).status_code == 201
    dup_small = await owner.post(url, json=small)
    dup_flagged = await owner.post(url, json={**flagged, "weight": 3.0})
    other_tag = await owner.post(url, json={**flagged, "tag": "zurdo"})
    other_param = await owner.post(url, json={**flagged, "parameter": 3})

    assert dup_small.status_code == 409, dup_small.text
    assert dup_small.json()["detail"] == DUPLICATE
    assert dup_flagged.status_code == 409, dup_flagged.text
    assert other_tag.status_code == 201, other_tag.text
    assert other_param.status_code == 201, other_param.text
    assert await _count(db, UnaryConstraint, world.cohort.id) == 4


async def test_update_unary_into_a_duplicate_is_409(db, client_as, world):
    owner = client_as(world.owner)
    url = f"/api/cohorts/{world.cohort.id}/constraints/unary"
    await owner.post(url, json={"student_id": world.s1.id, "type": "small_class"})
    other = (await owner.post(url, json={"student_id": world.s2.id, "type": "small_class"})).json()

    r = await owner.put(f"/api/constraints/unary/{other['id']}", json={"student_id": world.s1.id})

    assert r.status_code == 409, r.text
    assert r.json()["detail"] == DUPLICATE


async def test_csv_import_with_a_repeated_preference_creates_one_rule(db, client_as, world):
    # The same classmate listed twice, and two new students who list each other: one rule each.
    body = {"students": [
        {"row_index": 1, "first_name": "Nueva", "last_name": "Uno", "tags": [],
         "preference_keys": [world.s1.id, world.s1.id], "preference_ranks": [1, 2]},
        {"row_index": 2, "first_name": "Nuevo", "last_name": "Dos", "tags": [],
         "preference_keys": ["row:3"]},
        {"row_index": 3, "first_name": "Nueva", "last_name": "Tres", "tags": [],
         "preference_keys": ["row:2"]},
    ]}

    r = await client_as(world.owner).post(f"/api/cohorts/{world.cohort.id}/students/import/confirm", json=body)

    assert r.status_code == 201, r.text
    assert r.json()["constraints_created"] == 2
    assert await _count(db, BinaryConstraint, world.cohort.id) == 2


async def test_csv_import_does_not_repeat_a_rule_already_in_the_cohort(db, client_as, world):
    owner = client_as(world.owner)
    await owner.post(f"/api/cohorts/{world.cohort.id}/constraints/binary",
                     json=_binary_body(world.s1.id, world.s2.id))
    body = {"students": [
        {"row_index": 1, "first_name": "Nueva", "last_name": "Uno", "tags": [],
         "preference_keys": [world.s2.id]},
    ], "existing_preferences": [
        {"student_id": world.s2.id, "preference_keys": [world.s1.id]},
    ]}

    r = await owner.post(f"/api/cohorts/{world.cohort.id}/students/import/confirm", json=body)

    assert r.status_code == 201, r.text
    assert r.json()["constraints_created"] == 1  # the new student's pair only; s1-s2 already exists
    assert await _count(db, BinaryConstraint, world.cohort.id) == 2
