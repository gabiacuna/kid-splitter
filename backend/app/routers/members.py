from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Response
from sqlalchemy import case, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import get_db
from ..dependencies import current_teacher
from ..models.membership import CohortMember
from ..models.teacher import Teacher
from ..permissions import CohortAccess, Role, cohort_role
from ..services.realtime import emit
from ..schemas.membership import MemberOut, MemberRoleUpdate, TransferIn

router = APIRouter(tags=["members"])


def _member_out(member: CohortMember, teacher: Teacher) -> MemberOut:
    return MemberOut(
        teacher_id=teacher.id,
        email=teacher.email,
        display_name=teacher.display_name,
        school_name=teacher.school_name,
        role=member.role,
        joined_at=member.created_at,
    )


async def _member_row(db: AsyncSession, cohort_id: str, teacher_id: str) -> tuple[CohortMember, Teacher]:
    row = (await db.execute(
        select(CohortMember, Teacher)
        .join(Teacher, Teacher.id == CohortMember.teacher_id)
        .where(CohortMember.cohort_id == cohort_id, CohortMember.teacher_id == teacher_id)
    )).first()
    if row is None:
        raise HTTPException(status_code=404)
    return row


@router.get("/cohorts/{cohort_id}/members", response_model=list[MemberOut])
async def list_members(
    access: CohortAccess = Depends(cohort_role(Role.viewer)),
    db: AsyncSession = Depends(get_db),
):
    rows = (await db.execute(
        select(CohortMember, Teacher)
        .join(Teacher, Teacher.id == CohortMember.teacher_id)
        .where(CohortMember.cohort_id == access.cohort.id)
        .order_by(
            case((CohortMember.role == "owner", 0), else_=1),
            CohortMember.created_at,
            CohortMember.teacher_id,
        )
    )).all()
    return [_member_out(member, teacher) for member, teacher in rows]


# Declared before /members/{teacher_id} so that "me" is never read as a teacher id.
@router.delete("/cohorts/{cohort_id}/members/me", status_code=204)
async def leave_cohort(
    background: BackgroundTasks,
    access: CohortAccess = Depends(cohort_role(Role.viewer)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    if access.role == Role.owner:
        raise HTTPException(status_code=409, detail="The owner can't leave. Transfer ownership first.")
    member, _ = await _member_row(db, access.cohort.id, teacher.id)
    await db.delete(member)
    await db.commit()
    emit(background, access.cohort.id, "members", "leave", by=teacher.id, id=teacher.id)
    return Response(status_code=204)


@router.patch("/cohorts/{cohort_id}/members/{teacher_id}", response_model=MemberOut)
async def change_member_role(
    background: BackgroundTasks,
    teacher_id: str,
    body: MemberRoleUpdate,
    access: CohortAccess = Depends(cohort_role(Role.owner)),
    actor: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    member, teacher = await _member_row(db, access.cohort.id, teacher_id)
    if member.role == "owner":
        raise HTTPException(status_code=409, detail="Use transfer to change the owner.")
    member.role = body.role
    await db.commit()
    await db.refresh(member)
    emit(background, access.cohort.id, "members", "role", by=actor.id, id=teacher_id, fields=["role"])
    return _member_out(member, teacher)


@router.delete("/cohorts/{cohort_id}/members/{teacher_id}", status_code=204)
async def remove_member(
    background: BackgroundTasks,
    teacher_id: str,
    access: CohortAccess = Depends(cohort_role(Role.owner)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    member, _ = await _member_row(db, access.cohort.id, teacher_id)
    if member.role == "owner":
        raise HTTPException(status_code=409, detail="The owner can't be removed. Transfer ownership first.")
    await db.delete(member)
    await db.commit()
    emit(background, access.cohort.id, "members", "remove", by=teacher.id, id=teacher_id)
    return Response(status_code=204)


@router.post("/cohorts/{cohort_id}/transfer", status_code=204)
async def transfer_ownership(
    background: BackgroundTasks,
    body: TransferIn,
    access: CohortAccess = Depends(cohort_role(Role.owner)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    if body.teacher_id == teacher.id:
        raise HTTPException(status_code=409, detail="You already own this cohort.")
    old_owner, _ = await _member_row(db, access.cohort.id, teacher.id)
    new_owner, _ = await _member_row(db, access.cohort.id, body.teacher_id)

    # Demote first and flush: the partial unique index allows one owner row at a time.
    old_owner.role = "editor"
    await db.flush()
    new_owner.role = "owner"
    access.cohort.teacher_id = new_owner.teacher_id
    await db.commit()
    emit(background, access.cohort.id, "members", "transfer", by=teacher.id, id=new_owner.teacher_id)
    return Response(status_code=204)
