from fastapi import APIRouter, BackgroundTasks, Depends
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import and_, select, func
from sqlalchemy.orm import aliased

from ..db import get_db
from ..dependencies import current_teacher
from ..models.cohort import Cohort
from ..models.membership import CohortMember
from ..models.student import Student
from ..models.solution import Solution
from ..models.teacher import Teacher
from ..permissions import CohortAccess, Role, cohort_role
from ..services.realtime import emit
from ..schemas.cohort import CohortCreate, CohortUpdate, CohortOut, CohortListOut, CohortOwnerOut

router = APIRouter(prefix="/cohorts", tags=["cohorts"])


async def _student_count(db: AsyncSession, cohort_id: str) -> int:
    return await db.scalar(
        select(func.count(Student.id)).where(Student.cohort_id == cohort_id)
    ) or 0


async def _last_solve_at(db: AsyncSession, cohort_id: str):
    return await db.scalar(
        select(func.max(Solution.created_at)).where(Solution.cohort_id == cohort_id)
    )


async def _cohort_out(db: AsyncSession, access: CohortAccess) -> CohortOut:
    owner = await db.get(Teacher, access.cohort.teacher_id)
    return _build_out(
        access.cohort,
        await _student_count(db, access.cohort.id),
        await _last_solve_at(db, access.cohort.id),
        access.role.name,
        owner.email,
        owner.school_name,
        owner.display_name,
    )


def _build_out(
    cohort: Cohort,
    count: int,
    last_solve_at,
    my_role: str,
    owner_email: str,
    owner_school: str,
    owner_display_name: str | None,
) -> CohortOut:
    return CohortOut(
        id=cohort.id,
        name=cohort.name,
        year=cohort.year,
        num_classes=cohort.num_classes,
        balance_gender=cohort.balance_gender,
        student_count=count,
        last_solve_at=last_solve_at,
        created_at=cohort.created_at,
        updated_at=cohort.updated_at,
        my_role=my_role,
        owner=CohortOwnerOut(email=owner_email, display_name=owner_display_name, school_name=owner_school),
    )


@router.get("", response_model=CohortListOut)
async def list_cohorts(
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    # Correlated scalar subqueries: joining students and solutions together would
    # multiply rows (students × solutions per cohort) just to collapse them again.
    student_count = (
        select(func.count(Student.id)).where(Student.cohort_id == Cohort.id).correlate(Cohort).scalar_subquery()
    )
    last_solve_at = (
        select(func.max(Solution.created_at)).where(Solution.cohort_id == Cohort.id).correlate(Cohort).scalar_subquery()
    )
    owner = aliased(Teacher)
    stmt = (
        select(Cohort, CohortMember.role, owner.email, owner.school_name, owner.display_name, student_count, last_solve_at)
        .join(CohortMember, and_(CohortMember.cohort_id == Cohort.id, CohortMember.teacher_id == teacher.id))
        .join(owner, owner.id == Cohort.teacher_id)
        .order_by(Cohort.created_at.desc())
    )
    rows = (await db.execute(stmt)).all()
    cohorts = [
        _build_out(c, cnt, last, role, owner_email, owner_school, owner_display_name)
        for c, role, owner_email, owner_school, owner_display_name, cnt, last in rows
    ]
    return CohortListOut(cohorts=cohorts)


@router.post("", response_model=CohortOut, status_code=201)
async def create_cohort(
    body: CohortCreate,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    cohort = Cohort(
        teacher_id=teacher.id,
        name=body.name,
        year=body.year,
        num_classes=body.num_classes,
        balance_gender=body.balance_gender,
    )
    db.add(cohort)
    await db.flush()
    # The AFTER INSERT trigger from migration 005 may already have added this row. Either way
    # the creator ends up as the single owner.
    await db.execute(
        insert(CohortMember)
        .values(cohort_id=cohort.id, teacher_id=teacher.id, role="owner")
        .on_conflict_do_nothing()
    )
    await db.commit()
    await db.refresh(cohort)
    return _build_out(cohort, 0, None, "owner", teacher.email, teacher.school_name, teacher.display_name)


@router.get("/{cohort_id}", response_model=CohortOut)
async def get_cohort(
    access: CohortAccess = Depends(cohort_role(Role.viewer)),
    db: AsyncSession = Depends(get_db),
):
    return await _cohort_out(db, access)


@router.put("/{cohort_id}")
async def update_cohort(
    background: BackgroundTasks,
    body: CohortUpdate,
    access: CohortAccess = Depends(cohort_role(Role.owner)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    cohort = access.cohort
    num_classes_changed = body.num_classes is not None and body.num_classes != cohort.num_classes
    warning = None

    if num_classes_changed:
        has_solutions = await db.scalar(
            select(func.count(Solution.id)).where(Solution.cohort_id == cohort.id)
        ) or 0
        if has_solutions:
            warning = "Changing class count requires a new solve. Existing solutions remain valid."

    if body.name is not None:
        cohort.name = body.name
    if body.year is not None:
        cohort.year = body.year
    if body.num_classes is not None:
        cohort.num_classes = body.num_classes
    if body.balance_gender is not None:
        cohort.balance_gender = body.balance_gender

    await db.commit()
    await db.refresh(cohort)
    changed = [name for name in ("name", "year", "num_classes", "balance_gender") if getattr(body, name) is not None]
    if changed:
        emit(background, cohort.id, "cohort", "update", by=teacher.id, id=cohort.id, fields=changed)
    out = await _cohort_out(db, access)

    if warning:
        return {"cohort": out.model_dump(), "warning": warning}
    return out


@router.delete("/{cohort_id}", status_code=204)
async def delete_cohort(
    background: BackgroundTasks,
    access: CohortAccess = Depends(cohort_role(Role.owner)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    cohort_id = access.cohort.id
    await db.delete(access.cohort)
    await db.commit()
    emit(background, cohort_id, "cohort", "delete", by=teacher.id, id=cohort_id)
