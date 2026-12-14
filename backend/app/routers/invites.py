"""Invite links bound to an email address.

The raw token exists only in the invite URL returned to the owner (on create and renew).
The database keeps its SHA-256 hash, so a lost link is replaced by renewing the invite.
"""
import hashlib
import os
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import get_db
from ..dependencies import current_teacher
from ..limiter import client_ip, limiter
from ..models.cohort import Cohort
from ..models.membership import CohortInvite, CohortMember
from ..models.teacher import Teacher
from ..permissions import CohortAccess, Role, cohort_role, require_cohort_role
from ..services.realtime import emit
from ..schemas.membership import (
    CreatedInviteOut,
    InviteAcceptOut,
    InviteCreate,
    InviteOut,
    InvitePreviewOut,
)

router = APIRouter(tags=["invites"])

SHARE_BASE_URL = os.environ.get("SHARE_BASE_URL", "http://localhost:5173")
INVITE_TTL = timedelta(days=7)


def _teacher_key(request: Request) -> str:
    return getattr(request.state, "teacher_id", client_ip(request))


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _status(invite: CohortInvite, now: datetime) -> str:
    if invite.accepted_at is not None:
        return "accepted"
    if invite.revoked_at is not None:
        return "revoked"
    if invite.expires_at <= now:
        return "expired"
    return "pending"


def _email_hint(email: str) -> str:
    local, domain = email.split("@", 1)
    return f"{local[0]}***@{domain}"


def _created_out(invite: CohortInvite, token: str) -> CreatedInviteOut:
    return CreatedInviteOut(
        id=invite.id,
        email=invite.email,
        role=invite.role,
        created_at=invite.created_at,
        expires_at=invite.expires_at,
        invite_url=f"{SHARE_BASE_URL}/invite/{token}",
    )


def _issue_token(invite: CohortInvite, now: datetime) -> str:
    token = secrets.token_urlsafe(32)
    invite.token_hash = _hash(token)
    invite.expires_at = now + INVITE_TTL
    return token


async def _owned_pending_invite(db: AsyncSession, invite_id: str, teacher: Teacher) -> CohortInvite:
    """Pending invite of a cohort the teacher owns.

    404 if the invite is missing or not pending, or the teacher isn't in its cohort.
    403 if they are a member but not the owner.
    """
    invite = await db.get(CohortInvite, invite_id)
    if invite is None or _status(invite, _now()) != "pending":
        raise HTTPException(status_code=404)
    await require_cohort_role(db, invite.cohort_id, teacher, Role.owner)
    return invite


async def _invite_by_token(db: AsyncSession, token: str) -> tuple[CohortInvite, Cohort, Teacher | None]:
    row = (await db.execute(
        select(CohortInvite, Cohort, Teacher)
        .join(Cohort, Cohort.id == CohortInvite.cohort_id)
        .outerjoin(Teacher, Teacher.id == CohortInvite.invited_by)
        .where(CohortInvite.token_hash == _hash(token))
    )).first()
    if row is None:
        raise HTTPException(status_code=404)
    return row


@router.post("/cohorts/{cohort_id}/invites", response_model=CreatedInviteOut, status_code=201)
@limiter.limit("30/hour", key_func=_teacher_key)
async def create_invite(
    background: BackgroundTasks,
    request: Request,
    body: InviteCreate,
    access: CohortAccess = Depends(cohort_role(Role.owner)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    cohort = access.cohort
    already_member = await db.scalar(
        select(CohortMember.teacher_id)
        .join(Teacher, Teacher.id == CohortMember.teacher_id)
        .where(CohortMember.cohort_id == cohort.id, func.lower(Teacher.email) == body.email)
    )
    if already_member is not None:
        raise HTTPException(status_code=409, detail="That teacher is already a member of this cohort.")

    now = _now()
    # A new invite replaces any still-open invite for the same email.
    await db.execute(
        update(CohortInvite)
        .where(
            CohortInvite.cohort_id == cohort.id,
            CohortInvite.email == body.email,
            CohortInvite.accepted_at.is_(None),
            CohortInvite.revoked_at.is_(None),
        )
        .values(revoked_at=now)
        .execution_options(synchronize_session=False)
    )

    token = secrets.token_urlsafe(32)
    invite = CohortInvite(
        cohort_id=cohort.id,
        email=body.email,
        role=body.role,
        token_hash=_hash(token),
        invited_by=teacher.id,
        created_at=now,
        expires_at=now + INVITE_TTL,
    )
    db.add(invite)
    await db.commit()
    emit(background, cohort.id, "members", "invite", by=teacher.id, id=invite.id)
    return _created_out(invite, token)


@router.get("/cohorts/{cohort_id}/invites", response_model=list[InviteOut])
async def list_pending_invites(
    access: CohortAccess = Depends(cohort_role(Role.owner)),
    db: AsyncSession = Depends(get_db),
):
    invites = (await db.execute(
        select(CohortInvite)
        .where(
            CohortInvite.cohort_id == access.cohort.id,
            CohortInvite.accepted_at.is_(None),
            CohortInvite.revoked_at.is_(None),
            CohortInvite.expires_at > _now(),
        )
        .order_by(CohortInvite.created_at)
    )).scalars().all()
    return [
        InviteOut(id=i.id, email=i.email, role=i.role, created_at=i.created_at, expires_at=i.expires_at)
        for i in invites
    ]


@router.post("/invites/{invite_id}/renew", response_model=CreatedInviteOut, status_code=201)
async def renew_invite(
    background: BackgroundTasks,
    invite_id: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    invite = await _owned_pending_invite(db, invite_id, teacher)
    token = _issue_token(invite, _now())
    await db.commit()
    emit(background, invite.cohort_id, "members", "invite", by=teacher.id, id=invite.id)
    return _created_out(invite, token)


@router.delete("/invites/{invite_id}", status_code=204)
async def revoke_invite(
    background: BackgroundTasks,
    invite_id: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    invite = await _owned_pending_invite(db, invite_id, teacher)
    invite.revoked_at = _now()
    await db.commit()
    emit(background, invite.cohort_id, "members", "invite", by=teacher.id, id=invite.id)


@router.get("/invites/by-token/{token}", response_model=InvitePreviewOut)
@limiter.limit("30/hour", key_func=_teacher_key)
async def preview_invite(
    request: Request,
    token: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    invite, cohort, inviter = await _invite_by_token(db, token)
    return InvitePreviewOut(
        cohort_id=cohort.id,
        cohort_name=cohort.name,
        cohort_year=cohort.year,
        inviter_email=inviter.email if inviter else None,
        inviter_display_name=inviter.display_name if inviter else None,
        inviter_school=inviter.school_name if inviter else None,
        role=invite.role,
        email_hint=_email_hint(invite.email),
        email_matches=_same_email(teacher.email, invite.email),
        status=_status(invite, _now()),
    )


@router.post("/invites/by-token/{token}/accept", response_model=InviteAcceptOut)
@limiter.limit("30/hour", key_func=_teacher_key)
async def accept_invite(
    background: BackgroundTasks,
    request: Request,
    token: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    invite, cohort, _ = await _invite_by_token(db, token)
    now = _now()
    if _status(invite, now) != "pending":
        raise HTTPException(status_code=410, detail="This invite is no longer valid.")
    if not _same_email(teacher.email, invite.email):
        raise HTTPException(status_code=403, detail="This invite was sent to a different email address.")

    # Claim the invite in one conditional UPDATE so two concurrent accepts can't both win.
    claimed = await db.execute(
        update(CohortInvite)
        .where(
            CohortInvite.id == invite.id,
            CohortInvite.accepted_at.is_(None),
            CohortInvite.revoked_at.is_(None),
            CohortInvite.expires_at > now,
        )
        .values(accepted_at=now, accepted_by=teacher.id)
        .execution_options(synchronize_session=False)
    )
    if claimed.rowcount != 1:
        raise HTTPException(status_code=410, detail="This invite is no longer valid.")

    member = await db.get(CohortMember, (cohort.id, teacher.id))
    joined = member is None
    if member is None:
        member = CohortMember(cohort_id=cohort.id, teacher_id=teacher.id, role=invite.role, created_at=now)
        db.add(member)
    # An existing membership keeps its role: an invite never downgrades anyone.
    await db.commit()
    if joined:
        emit(background, cohort.id, "members", "join", by=teacher.id, id=teacher.id)
    return InviteAcceptOut(cohort_id=cohort.id, role=member.role)


def _same_email(a: str, b: str) -> bool:
    return a.strip().lower() == b.strip().lower()
