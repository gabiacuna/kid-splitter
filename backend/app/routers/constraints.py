import uuid

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from starlette.concurrency import run_in_threadpool
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import and_, or_, select

from ..db import get_db
from ..dependencies import current_teacher
from ..models.constraint import BinaryConstraint, UnaryConstraint
from ..models.student import Student
from ..models.teacher import Teacher
from ..schemas.constraint import (
    BinaryConstraintCreate, BinaryConstraintUpdate, BinaryConstraintOut,
    UnaryConstraintCreate, UnaryConstraintUpdate, UnaryConstraintOut,
    ConstraintListOut, ValidationOut, ConflictGroupOut,
)
from ..permissions import CohortAccess, Role, cohort_role, require_access_to
from ..services.validator import detect_conflicts, short_display_names
from ..services.csv_import import normalize_name
from ..services.concurrency import changed_fields, lock_cohort, lock_for_write
from ..services.realtime import emit

router = APIRouter(tags=["constraints"])

# 409 for a rule that exactly repeats another one in the cohort. The code tells it apart from the
# row-version conflict (409 with conflicting_fields); the frontend translates the code.
DUPLICATE_RULE_DETAIL = {"code": "duplicate_rule", "message": "This rule already exists."}


async def _student_in_cohort(student_id: str, cohort_id: str, db: AsyncSession) -> bool:
    result = await db.scalar(
        select(Student.id).where(Student.id == student_id, Student.cohort_id == cohort_id)
    )
    return result is not None


def _binary_identity(c: BinaryConstraint) -> tuple:
    """What makes two binary rules the same: the unordered pair, the type and hard/soft.
    Both types are symmetric (together/apart is the same for A-B as for B-A). Weight and notes
    don't count: the validator only looks at pair, type and priority."""
    return frozenset((c.student_a_id, c.student_b_id)), c.type, c.is_hard


async def _ensure_binary_unique(db: AsyncSession, c: BinaryConstraint) -> None:
    """Raise 409 when another rule in the cohort has the same identity as `c`."""
    # no_autoflush: the lookup must not flush a half-written row, or the version trigger fires
    # once per flush and the row gets two versions for one save.
    with db.no_autoflush:
        await lock_cohort(db, c.cohort_id)
        pair_match = or_(
            and_(BinaryConstraint.student_a_id == c.student_a_id, BinaryConstraint.student_b_id == c.student_b_id),
            and_(BinaryConstraint.student_a_id == c.student_b_id, BinaryConstraint.student_b_id == c.student_a_id),
        )
        duplicate = await db.scalar(
            select(BinaryConstraint.id).where(
                BinaryConstraint.cohort_id == c.cohort_id,
                BinaryConstraint.type == c.type,
                BinaryConstraint.is_hard == c.is_hard,
                pair_match,
                BinaryConstraint.id != c.id,
            ).limit(1)
        )
    if duplicate is not None:
        raise HTTPException(status_code=409, detail=DUPLICATE_RULE_DETAIL)


def _unary_identity(c: UnaryConstraint) -> tuple:
    """What makes two unary rules the same: student, type, tag, parameter and hard/soft."""
    return c.student_id, c.type, c.tag, c.parameter, c.is_hard


async def _ensure_unary_unique(db: AsyncSession, c: UnaryConstraint) -> None:
    """Raise 409 when another rule in the cohort has the same identity as `c`."""
    def same(column, value):
        return column.is_(None) if value is None else column == value

    with db.no_autoflush:  # see _ensure_binary_unique
        await lock_cohort(db, c.cohort_id)
        duplicate = await db.scalar(
            select(UnaryConstraint.id).where(
                UnaryConstraint.cohort_id == c.cohort_id,
                UnaryConstraint.student_id == c.student_id,
                UnaryConstraint.type == c.type,
                same(UnaryConstraint.tag, c.tag),
                same(UnaryConstraint.parameter, c.parameter),
                UnaryConstraint.is_hard == c.is_hard,
                UnaryConstraint.id != c.id,
            ).limit(1)
        )
    if duplicate is not None:
        raise HTTPException(status_code=409, detail=DUPLICATE_RULE_DETAIL)


@router.get("/cohorts/{cohort_id}/constraints", response_model=ConstraintListOut)
async def list_constraints(
    access: CohortAccess = Depends(cohort_role(Role.viewer)),
    db: AsyncSession = Depends(get_db),
):
    cohort = access.cohort
    # Alphabetical by student A, then student B, as the UI shows them (first + last name),
    # ignoring case and accents; id breaks ties so the order is stable. Sorted in Python because
    # the DB collation may be "C" (then "Álvaro" and "ana" would sort after "Zoe").
    # Without an explicit order, Postgres returned rows in physical order, and an UPDATE writes a
    # new row version at the end, so edited rules jumped to the bottom on reload.
    students = (await db.execute(
        select(Student.id, Student.first_name, Student.last_name).where(Student.cohort_id == cohort.id)
    )).all()
    key = {sid: normalize_name(f"{first} {last}") for sid, first, last in students}
    binary = sorted(
        (await db.execute(select(BinaryConstraint).where(BinaryConstraint.cohort_id == cohort.id))).scalars().all(),
        key=lambda c: (key.get(c.student_a_id, ""), key.get(c.student_b_id, ""), c.id),
    )
    unary = sorted(
        (await db.execute(select(UnaryConstraint).where(UnaryConstraint.cohort_id == cohort.id))).scalars().all(),
        key=lambda c: (key.get(c.student_id, ""), c.type, c.id),
    )
    return ConstraintListOut(
        binary=[BinaryConstraintOut.model_validate(c) for c in binary],
        unary=[UnaryConstraintOut.model_validate(c) for c in unary],
    )


@router.post("/cohorts/{cohort_id}/constraints/binary", response_model=BinaryConstraintOut, status_code=201)
async def add_binary_constraint(
    background: BackgroundTasks,
    body: BinaryConstraintCreate,
    access: CohortAccess = Depends(cohort_role(Role.editor)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    cohort = access.cohort
    for sid in (body.student_a_id, body.student_b_id):
        if not await _student_in_cohort(sid, cohort.id, db):
            raise HTTPException(status_code=422, detail="Student not found in this cohort")

    c = BinaryConstraint(
        id=str(uuid.uuid4()),
        cohort_id=cohort.id,
        student_a_id=body.student_a_id,
        student_b_id=body.student_b_id,
        type=body.type,
        is_hard=body.is_hard,
        weight=body.weight,
        notes=body.notes,
        updated_by_id=teacher.id,
    )
    await _ensure_binary_unique(db, c)
    db.add(c)
    await db.commit()
    await db.refresh(c)
    emit(background, cohort.id, "binary", "create", by=teacher.id, id=c.id, version=c.version)
    return BinaryConstraintOut.model_validate(c)


@router.post("/cohorts/{cohort_id}/constraints/unary", response_model=UnaryConstraintOut, status_code=201)
async def add_unary_constraint(
    background: BackgroundTasks,
    body: UnaryConstraintCreate,
    access: CohortAccess = Depends(cohort_role(Role.editor)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    cohort = access.cohort
    if not await _student_in_cohort(body.student_id, cohort.id, db):
        raise HTTPException(status_code=422, detail="Student not found in this cohort")

    c = UnaryConstraint(
        id=str(uuid.uuid4()),
        cohort_id=cohort.id,
        student_id=body.student_id,
        type=body.type,
        tag=body.tag,
        parameter=body.parameter,
        is_hard=body.is_hard,
        weight=body.weight,
        updated_by_id=teacher.id,
    )
    await _ensure_unary_unique(db, c)
    db.add(c)
    await db.commit()
    await db.refresh(c)
    emit(background, cohort.id, "unary", "create", by=teacher.id, id=c.id, version=c.version)
    return UnaryConstraintOut.model_validate(c)


async def write_binary(db: AsyncSession, c: BinaryConstraint, body: BinaryConstraintUpdate, teacher_id: str) -> None:
    """Apply a binary update to a locked row. No commit: the caller decides the transaction."""
    # Students are editable too (the editor autosaves every field).
    new_a = body.student_a_id or c.student_a_id
    new_b = body.student_b_id or c.student_b_id
    if new_a == new_b:
        raise HTTPException(status_code=422, detail="student_a_id and student_b_id must be different")
    for sid in {new_a, new_b} - {c.student_a_id, c.student_b_id}:
        if not await _student_in_cohort(sid, c.cohort_id, db):
            raise HTTPException(status_code=422, detail="Student not found in this cohort")
    before = _binary_identity(c)
    c.student_a_id, c.student_b_id = new_a, new_b

    if body.type is not None:
        c.type = body.type
    if body.is_hard is not None:
        c.is_hard = body.is_hard
    if body.weight is not None:
        c.weight = body.weight
    if body.notes is not None:
        c.notes = body.notes
    if _binary_identity(c) != before:  # an unchanged rule is never a duplicate, even a legacy one
        await _ensure_binary_unique(db, c)
    c.updated_by_id = teacher_id


async def write_unary(db: AsyncSession, c: UnaryConstraint, body: UnaryConstraintUpdate, teacher_id: str) -> None:
    """Apply a unary update to a locked row. No commit: the caller decides the transaction."""
    before = _unary_identity(c)
    if body.student_id is not None and body.student_id != c.student_id:
        if not await _student_in_cohort(body.student_id, c.cohort_id, db):
            raise HTTPException(status_code=422, detail="Student not found in this cohort")
        c.student_id = body.student_id
    if body.type is not None:
        c.type = body.type
    if body.tag is not None:
        c.tag = body.tag
    if body.parameter is not None:
        c.parameter = body.parameter
    if body.is_hard is not None:
        c.is_hard = body.is_hard
    if body.weight is not None:
        c.weight = body.weight
    if _unary_identity(c) != before:
        await _ensure_unary_unique(db, c)
    c.updated_by_id = teacher_id


@router.put("/constraints/binary/{constraint_id}", response_model=BinaryConstraintOut)
async def update_binary_constraint(
    background: BackgroundTasks,
    constraint_id: str,
    body: BinaryConstraintUpdate,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    await require_access_to(db, BinaryConstraint, constraint_id, teacher, Role.editor)
    changes = changed_fields(body)
    c, conflict = await lock_for_write(
        db, BinaryConstraint, constraint_id, body, changes, BinaryConstraintOut
    )
    if conflict is not None:
        return conflict

    await write_binary(db, c, body, teacher.id)
    await db.commit()
    await db.refresh(c)
    if changes:
        emit(background, c.cohort_id, "binary", "update", by=teacher.id,
             id=c.id, version=c.version, fields=list(changes))
    return BinaryConstraintOut.model_validate(c)


@router.put("/constraints/unary/{constraint_id}", response_model=UnaryConstraintOut)
async def update_unary_constraint(
    background: BackgroundTasks,
    constraint_id: str,
    body: UnaryConstraintUpdate,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    await require_access_to(db, UnaryConstraint, constraint_id, teacher, Role.editor)
    changes = changed_fields(body)
    c, conflict = await lock_for_write(
        db, UnaryConstraint, constraint_id, body, changes, UnaryConstraintOut
    )
    if conflict is not None:
        return conflict

    await write_unary(db, c, body, teacher.id)
    await db.commit()
    await db.refresh(c)
    if changes:
        emit(background, c.cohort_id, "unary", "update", by=teacher.id,
             id=c.id, version=c.version, fields=list(changes))
    return UnaryConstraintOut.model_validate(c)


@router.delete("/constraints/binary/{constraint_id}", status_code=204)
async def delete_binary_constraint(
    background: BackgroundTasks,
    constraint_id: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    c, _, _ = await require_access_to(db, BinaryConstraint, constraint_id, teacher, Role.editor)
    cohort_id = c.cohort_id
    await db.delete(c)
    await db.commit()
    emit(background, cohort_id, "binary", "delete", by=teacher.id, id=constraint_id)


@router.delete("/constraints/unary/{constraint_id}", status_code=204)
async def delete_unary_constraint(
    background: BackgroundTasks,
    constraint_id: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    c, _, _ = await require_access_to(db, UnaryConstraint, constraint_id, teacher, Role.editor)
    cohort_id = c.cohort_id
    await db.delete(c)
    await db.commit()
    emit(background, cohort_id, "unary", "delete", by=teacher.id, id=constraint_id)


@router.get("/cohorts/{cohort_id}/constraints/validate", response_model=ValidationOut)
async def validate_constraints(
    access: CohortAccess = Depends(cohort_role(Role.viewer)),
    db: AsyncSession = Depends(get_db),
):
    cohort = access.cohort
    binary = (await db.execute(
        select(BinaryConstraint).where(BinaryConstraint.cohort_id == cohort.id)
    )).scalars().all()

    students = (await db.execute(
        select(Student.id, Student.first_name, Student.last_name).where(Student.cohort_id == cohort.id)
    )).all()
    names = short_display_names(students)

    # The exact colouring check can take up to its time limit; keep it off the event loop.
    groups = await run_in_threadpool(detect_conflicts, list(binary), cohort.num_classes, len(students), names)
    return ValidationOut(
        has_contradictions=any(g.severity == "hard" for g in groups),
        conflict_groups=[
            ConflictGroupOut(
                id=g.id, type=g.type, severity=g.severity,
                constraint_ids=g.constraint_ids, student_ids=g.student_ids, explanation=g.explanation,
                params=g.params,
            )
            for g in groups
        ],
    )
