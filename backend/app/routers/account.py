"""The teacher's own account: profile, data export, and deletion."""
import os
from dataclasses import dataclass
from datetime import datetime, timezone

import httpx
from fastapi import APIRouter, BackgroundTasks, Cookie, Depends, HTTPException, Query, Request, Response
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import get_db
from ..dependencies import current_teacher
from ..limiter import limiter
from ..models.cohort import Cohort
from ..models.comment import CohortComment
from ..models.membership import CohortMember
from ..models.solution import ClassAssignment, Solution
from ..models.student import Student
from ..models.teacher import Teacher
from ..permissions import Role, require_cohort_role
from ..services.realtime import emit
from ..schemas.account import AccountSummary, ChangePasswordRequest, CohortPlanItem, DeleteAccountRequest, UpdateAccountRequest
from ..schemas.auth import TeacherOut
from ..services.comments import load_labels
from ..services.export import (
    XLSX_MEDIA_TYPE, CohortExport, MyComment, SharedCohort, build_account_workbook, content_disposition,
    safe_filename_stem,
)
from ..services.supabase_auth import (
    admin_delete_outcome, login_outcome, metadata_update_outcome, password_update_outcome,
)
from .auth import _COOKIE_OPTS, SUPABASE_ANON_KEY, SUPABASE_URL, _set_auth_cookies, _supabase_post

router = APIRouter(prefix="/account", tags=["account"])

# Server-only admin key (Supabase dashboard → Project Settings → API Keys → Secret keys).
# Needed only to delete the login itself; everything else works without it.
SUPABASE_SECRET_KEY = os.environ.get("SUPABASE_SECRET_KEY", "")

# Solutions created within this window of a cohort's newest one belong to the latest run.
LATEST_RUN_WINDOW_S = 60


@dataclass(frozen=True)
class _CohortPlan:
    cohort: Cohort
    heir_id: str | None     # who inherits the cohort; None means it is deleted
    heir_email: str | None
    heir_display_name: str | None


async def _cohort_plan(db: AsyncSession, teacher: Teacher) -> list[_CohortPlan]:
    """Who inherits each cohort the teacher owns. The only place this is decided: the summary
    and the deletion both use it, so they can't disagree. The oldest editor inherits (earliest
    membership, then teacher_id); viewers never do. No editor means the cohort is deleted."""
    owned = (await db.execute(
        select(Cohort).where(Cohort.teacher_id == teacher.id).order_by(Cohort.created_at, Cohort.id)
    )).scalars().all()
    if not owned:
        return []
    editors = (await db.execute(
        select(CohortMember.cohort_id, CohortMember.teacher_id, Teacher.email, Teacher.display_name)
        .join(Teacher, Teacher.id == CohortMember.teacher_id)
        .where(CohortMember.cohort_id.in_([c.id for c in owned]), CohortMember.role == Role.editor.name)
        .order_by(CohortMember.created_at, CohortMember.teacher_id)
    )).all()
    heirs: dict[str, tuple[str, str, str | None]] = {}
    for cohort_id, teacher_id, email, display_name in editors:
        heirs.setdefault(cohort_id, (teacher_id, email, display_name))
    return [_CohortPlan(c, *heirs.get(c.id, (None, None, None))) for c in owned]


@router.get("/summary", response_model=AccountSummary)
async def summary(teacher: Teacher = Depends(current_teacher), db: AsyncSession = Depends(get_db)):
    """What deleting the account would do — shown in the confirmation dialog."""
    plan = await _cohort_plan(db, teacher)
    doomed = [p.cohort.id for p in plan if p.heir_id is None]
    count = lambda col, where: select(func.count(col)).where(where).scalar_subquery()  # noqa: E731
    row = (await db.execute(select(
        count(Student.id, Student.cohort_id.in_(doomed)),
        count(Solution.id, Solution.cohort_id.in_(doomed)),
        count(Solution.id, Solution.cohort_id.in_(doomed) & Solution.share_enabled.is_(True)),
        count(CohortMember.cohort_id, (CohortMember.teacher_id == teacher.id) & (CohortMember.role != "owner")),
    ))).one()
    return AccountSummary(
        cohorts=len(doomed),
        students=row[0],
        solutions=row[1],
        share_links=row[2],
        cohort_plan=[
            CohortPlanItem(
                cohort_id=p.cohort.id,
                name=p.cohort.name,
                outcome="transfer" if p.heir_id else "delete",
                transfer_to_email=p.heir_email,
                transfer_to_display_name=p.heir_display_name,
            )
            for p in plan
        ],
        shared_memberships=row[3],
    )


@router.put("", response_model=TeacherOut)
async def update_account(
    body: UpdateAccountRequest,
    teacher: Teacher = Depends(current_teacher),
    access_token: str | None = Cookie(default=None),
    db: AsyncSession = Depends(get_db),
):
    # Supabase metadata first: login recreates a missing local profile from it, so it
    # must never hold an older name than the local row.
    changes = {}
    if body.school_name is not None:
        changes["school_name"] = body.school_name
    if body.display_name is not None:
        changes["display_name"] = body.display_name
    async with httpx.AsyncClient() as client:
        resp = await client.put(
            f"{SUPABASE_URL}/auth/v1/user",
            json={"data": changes},
            headers={"apikey": SUPABASE_ANON_KEY, "Authorization": f"Bearer {access_token}"},
        )
    metadata_update_outcome(resp.status_code, {})
    for field, value in changes.items():
        setattr(teacher, field, value)
    await db.commit()
    await db.refresh(teacher)
    return TeacherOut.model_validate(teacher)


@router.post("/password", status_code=204)
@limiter.limit("10/hour")
async def change_password(
    request: Request,
    body: ChangePasswordRequest,
    response: Response,
    teacher: Teacher = Depends(current_teacher),
):
    """Change the teacher's password after re-verifying the current one."""
    if body.new_password == body.current_password:
        raise HTTPException(status_code=422, detail="New password must be different from your current password")

    status, data = await _supabase_post(
        "/auth/v1/token?grant_type=password", {"email": teacher.email, "password": body.current_password},
    )
    try:
        session, _ = login_outcome(status, data)
    except HTTPException as e:
        # 403, not 401: the api client treats 401 as "session expired" and would refresh
        # the token and send this password a second time.
        if e.status_code == 401:
            raise HTTPException(status_code=403, detail="Incorrect password")
        raise

    async with httpx.AsyncClient() as client:
        resp = await client.put(
            f"{SUPABASE_URL}/auth/v1/user",
            json={"password": body.new_password},
            headers={"apikey": SUPABASE_ANON_KEY, "Authorization": f"Bearer {session.access_token}"},
        )
    try:
        resp_body = resp.json()
    except ValueError:
        resp_body = {}
    password_update_outcome(resp.status_code, resp_body if isinstance(resp_body, dict) else {})
    _set_auth_cookies(response, session)



async def _my_comments(db: AsyncSession, teacher: Teacher) -> list[MyComment]:
    """The teacher's live comments in every cohort, whatever their role there now."""
    rows = (await db.execute(
        select(CohortComment, Cohort.name)
        .join(Cohort, Cohort.id == CohortComment.cohort_id)
        .where(CohortComment.author_id == teacher.id, CohortComment.deleted_at.is_(None))
        .order_by(CohortComment.created_at, CohortComment.id)
    )).all()
    keys_by_cohort: dict[str, set[tuple[str, str | None]]] = {}
    for comment, _ in rows:
        keys_by_cohort.setdefault(comment.cohort_id, set()).add((comment.target_type, comment.target_id))
    labels: dict[tuple[str, str, str | None], tuple[str | None, bool]] = {}
    for cohort_id, keys in keys_by_cohort.items():
        for key, value in (await load_labels(db, cohort_id, keys)).items():
            labels[(cohort_id, *key)] = value

    out = []
    for comment, cohort_name in rows:
        label, deleted = labels.get((comment.cohort_id, comment.target_type, comment.target_id), (None, False))
        if comment.target_type == "cohort":
            on = "Whole cohort"
        else:
            on = "(deleted)" if deleted or label is None else label
        out.append(MyComment(
            cohort=cohort_name,
            on=on,
            body=comment.body,
            created=comment.created_at.strftime("%Y-%m-%d %H:%M") if comment.created_at else "",
            resolved=comment.resolved_at is not None,
        ))
    return out


@router.get("/export.xlsx")
async def export_account(
    cohort_ids: list[str] = Query(default=[], alias="cohort_id"),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    """Cohorts to export: the ones given as cohort_id (each needs editor or higher, so one
    viewer id fails the whole request), or the owned cohorts when none are given. A sheet
    listing cohorts shared with the teacher is always added; it has no student data."""
    if cohort_ids:
        cohorts = [
            (await require_cohort_role(db, cid, teacher, Role.editor))[0]
            for cid in dict.fromkeys(cohort_ids)
        ]
        cohorts.sort(key=lambda c: (c.created_at, c.id))
    else:
        cohorts = list((await db.execute(
            select(Cohort).where(Cohort.teacher_id == teacher.id).order_by(Cohort.created_at)
        )).scalars().all())
    ids = [c.id for c in cohorts]
    students = (await db.execute(
        select(Student).where(Student.cohort_id.in_(ids)).order_by(Student.last_name, Student.first_name)
    )).scalars().all() if ids else []
    solutions = (await db.execute(
        select(Solution).where(Solution.cohort_id.in_(ids)).order_by(Solution.created_at.desc())
    )).scalars().all() if ids else []

    latest: dict[str, list[Solution]] = {}
    for sol in solutions:  # newest first
        run = latest.setdefault(sol.cohort_id, [])
        if not run or (run[0].created_at - sol.created_at).total_seconds() <= LATEST_RUN_WINDOW_S:
            run.append(sol)
    sol_ids = [s.id for run in latest.values() for s in run]
    assignments: dict[str, dict[str, int]] = {sid: {} for sid in sol_ids}
    if sol_ids:
        for solution_id, student_id, k in (await db.execute(
            select(ClassAssignment.solution_id, ClassAssignment.student_id, ClassAssignment.class_number)
            .where(ClassAssignment.solution_id.in_(sol_ids))
        )).all():
            assignments[solution_id][student_id] = k

    by_cohort: dict[str, list[Student]] = {}
    for s in students:
        by_cohort.setdefault(s.cohort_id, []).append(s)
    data = [
        CohortExport(
            name=c.name,
            year=c.year,
            students=[(s.id, s.first_name, s.last_name, s.gender or "", ", ".join(s.tags or [])) for s in by_cohort.get(c.id, [])],
            solutions=[(sol.label or "", assignments[sol.id]) for sol in sorted(latest.get(c.id, []), key=lambda x: x.label or "")],
        )
        for c in cohorts
    ]
    shared_rows = (await db.execute(
        select(Cohort.name, Cohort.year, Teacher.email, Teacher.display_name, CohortMember.role, CohortMember.created_at)
        .join(CohortMember, CohortMember.cohort_id == Cohort.id)
        .join(Teacher, Teacher.id == Cohort.teacher_id)
        .where(CohortMember.teacher_id == teacher.id, CohortMember.role != Role.owner.name)
        .order_by(CohortMember.created_at, Cohort.id)
    )).all()
    shared = [
        SharedCohort(name=name, year=year, owner_email=email, owner_display_name=display_name, role=role,
                     joined=joined.strftime("%Y-%m-%d") if joined else "")
        for name, year, email, display_name, role, joined in shared_rows
    ]
    my_comments = await _my_comments(db, teacher)
    now = datetime.now(timezone.utc)
    content = build_account_workbook(
        teacher.school_name, now.strftime("%Y-%m-%d %H:%M UTC"), data, shared, my_comments,
    )
    stem = safe_filename_stem(f"kid splitter - {teacher.school_name} - {now:%Y-%m-%d}")
    return Response(content=content, media_type=XLSX_MEDIA_TYPE,
                    headers={"Content-Disposition": content_disposition(f"{stem}.xlsx")})


@router.post("/delete", status_code=204)
@limiter.limit("5/hour")
async def delete_account(
    background: BackgroundTasks,
    request: Request,
    body: DeleteAccountRequest,
    response: Response,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    """Permanently delete the login and every cohort, student, rule, solution and share link.
    The password is re-checked so an unattended session can't do this."""
    if not SUPABASE_SECRET_KEY:
        raise HTTPException(status_code=503, detail="Account deletion isn't configured on this server yet")

    status, data = await _supabase_post(
        "/auth/v1/token?grant_type=password", {"email": teacher.email, "password": body.password},
    )
    try:
        _, user = login_outcome(status, data)
    except HTTPException as e:
        # 403, not 401: the api client treats 401 as "session expired" and would refresh
        # the token and send this password a second time.
        if e.status_code == 401:
            raise HTTPException(status_code=403, detail="Incorrect password")
        raise

    # Login first: if this fails nothing is deleted. If the local delete then fails, the
    # login is already gone, so the account can't be used either way.
    async with httpx.AsyncClient() as client:
        resp = await client.delete(
            f"{SUPABASE_URL}/auth/v1/admin/users/{user['id']}",
            headers={"apikey": SUPABASE_SECRET_KEY, "Authorization": f"Bearer {SUPABASE_SECRET_KEY}"},
        )
    admin_delete_outcome(resp.status_code, {})

    # Hand each owned cohort with an editor to its oldest editor. Old owner's row goes first
    # so the one-owner index never sees two owners.
    plans = await _cohort_plan(db, teacher)
    moves = [(p.cohort.id, p.heir_id) for p in plans if p.heir_id]
    old_owner_id = teacher.id
    for cohort_id, heir_id in moves:
        await db.execute(delete(CohortMember).where(
            CohortMember.cohort_id == cohort_id, CohortMember.teacher_id == old_owner_id,
        ))
        await db.execute(update(CohortMember).where(
            CohortMember.cohort_id == cohort_id, CohortMember.teacher_id == heir_id,
        ).values(role=Role.owner.name))
        await db.execute(update(Cohort).where(Cohort.id == cohort_id).values(teacher_id=heir_id))
    await db.flush()

    await db.delete(teacher)  # ON DELETE CASCADE removes the cohorts without an editor and every membership
    await db.commit()
    for p in plans:
        if p.heir_id:
            emit(background, p.cohort.id, "members", "transfer", by=old_owner_id, id=p.heir_id)
        else:
            emit(background, p.cohort.id, "cohort", "delete", by=old_owner_id, id=p.cohort.id)
    response.set_cookie("access_token", "", max_age=0, **_COOKIE_OPTS)
    response.set_cookie("refresh_token", "", max_age=0, **_COOKIE_OPTS)
