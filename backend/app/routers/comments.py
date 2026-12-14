"""Comment threads on a cohort's rules, students, solutions and the cohort itself.

Viewers read. Commenters write (comment, reply, mention, suggest) and can resolve their own
threads and edit or delete their own comments. Editors resolve anyone's thread and apply or
dismiss suggestions. Owners can delete anyone's comment. Writes to rules go through the same
helpers as the rules routes (routers/constraints.py), so a suggestion applied here is a
forced write of the current row: version bumped, updated_by set.
"""
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, Response
from pydantic import ValidationError
from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from ..db import get_db
from ..dependencies import current_teacher
from ..limiter import client_ip, limiter
from ..models.comment import CohortComment, CommentMention, CommentRead
from ..models.constraint import BinaryConstraint, UnaryConstraint
from ..models.solution import Solution
from ..models.student import Student
from ..models.teacher import Teacher
from ..permissions import CohortAccess, Role, cohort_role, require_access_to
from ..schemas.comment import (
    BinarySuggestion, CommentCreate, CommentOut, CommentPatch, SuggestionApplyOut,
    SummaryOut, ThreadOut, UnarySuggestion,
)
from ..schemas.constraint import BinaryConstraintOut, BinaryConstraintUpdate, UnaryConstraintOut, UnaryConstraintUpdate
from ..services.comments import list_threads, load_view, member_ids, summary
from ..services.concurrency import lock_and_reload
from ..services.realtime import emit
from .constraints import write_binary, write_unary

router = APIRouter(tags=["comments"])

TARGET_MODELS = {"student": Student, "binary": BinaryConstraint, "unary": UnaryConstraint, "solution": Solution}


def _teacher_key(request: Request) -> str:
    return getattr(request.state, "teacher_id", client_ip(request))


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def _check_target(db: AsyncSession, cohort_id: str, target_type: str, target_id: str | None) -> None:
    if target_type == "cohort":
        if target_id is not None:
            raise HTTPException(status_code=422, detail="A cohort comment has no target_id")
        return
    if target_id is None:
        raise HTTPException(status_code=422, detail=f"A {target_type} comment needs a target_id")
    model = TARGET_MODELS[target_type]
    found = await db.scalar(select(model.id).where(model.id == target_id, model.cohort_id == cohort_id))
    if found is None:
        raise HTTPException(status_code=422, detail="Target not found in this cohort")


def _validated_suggestion(target_type: str, raw: dict) -> dict:
    if target_type not in ("binary", "unary"):
        raise HTTPException(status_code=422, detail="Only a binary or unary rule can have a suggestion")
    model = BinarySuggestion if target_type == "binary" else UnarySuggestion
    try:
        return model.model_validate(raw).model_dump(exclude_none=True)
    except ValidationError:
        raise HTTPException(status_code=422, detail="Invalid suggestion")


async def _set_mentions(db: AsyncSession, cohort_id: str, comment_id: str, mention_ids: list[str]) -> None:
    ids = list(dict.fromkeys(mention_ids))
    if len(await member_ids(db, cohort_id, set(ids))) != len(ids):
        raise HTTPException(status_code=422, detail="Mentions must be members of this cohort")
    await db.execute(delete(CommentMention).where(CommentMention.comment_id == comment_id))
    for teacher_id in ids:
        db.add(CommentMention(comment_id=comment_id, teacher_id=teacher_id))


async def _out(db: AsyncSession, comment: CohortComment) -> CommentOut:
    view = await load_view(db, comment.cohort_id, [comment])
    return view.out(comment)


@router.get("/cohorts/{cohort_id}/comments", response_model=list[ThreadOut])
async def list_comment_threads(
    status: Literal["open", "resolved", "mentions"] | None = Query(default=None),
    target_type: Literal["cohort", "student", "binary", "unary", "solution"] | None = Query(default=None),
    target_id: str | None = Query(default=None),
    access: CohortAccess = Depends(cohort_role(Role.viewer)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    return await list_threads(db, access.cohort.id, teacher.id, status, target_type, target_id)


@router.get("/cohorts/{cohort_id}/comments/summary", response_model=SummaryOut)
async def comment_summary(
    access: CohortAccess = Depends(cohort_role(Role.viewer)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    return await summary(db, access.cohort.id, teacher.id)


@router.post("/cohorts/{cohort_id}/comments/read", status_code=204)
async def mark_comments_read(
    access: CohortAccess = Depends(cohort_role(Role.viewer)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    stmt = insert(CommentRead).values(teacher_id=teacher.id, cohort_id=access.cohort.id, last_read_at=func.now())
    await db.execute(stmt.on_conflict_do_update(
        index_elements=["teacher_id", "cohort_id"], set_={"last_read_at": func.now()},
    ))
    await db.commit()
    return Response(status_code=204)


@router.post("/cohorts/{cohort_id}/comments", response_model=CommentOut, status_code=201)
@limiter.limit("60/hour", key_func=_teacher_key)
async def create_comment(
    background: BackgroundTasks,
    request: Request,
    body: CommentCreate,
    access: CohortAccess = Depends(cohort_role(Role.commenter)),
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    cohort = access.cohort
    if body.parent_id is not None:
        parent = await db.get(CohortComment, body.parent_id)
        if (parent is None or parent.cohort_id != cohort.id or parent.parent_id is not None
                or parent.deleted_at is not None):
            raise HTTPException(status_code=422, detail="You can only reply to a live top-level comment here")
        if (body.target_type, body.target_id) != (parent.target_type, parent.target_id):
            raise HTTPException(status_code=422, detail="A reply has the same target as the comment it answers")
        if body.suggestion is not None:
            raise HTTPException(status_code=422, detail="Only a top-level comment can suggest a change")
    else:
        await _check_target(db, cohort.id, body.target_type, body.target_id)

    suggestion = None
    if body.suggestion is not None:
        suggestion = _validated_suggestion(body.target_type, body.suggestion)
    mention_ids = list(dict.fromkeys(body.mention_ids))

    comment = CohortComment(
        cohort_id=cohort.id,
        author_id=teacher.id,
        target_type=body.target_type,
        target_id=body.target_id,
        parent_id=body.parent_id,
        body=body.body,
        suggestion=suggestion,
    )
    db.add(comment)
    await db.flush()
    await _set_mentions(db, cohort.id, comment.id, mention_ids)
    await db.commit()
    emit(background, cohort.id, "comment", "create", by=teacher.id, id=comment.id)
    await db.refresh(comment)
    return await _out(db, comment)


@router.patch("/comments/{comment_id}", response_model=CommentOut)
async def edit_comment(
    background: BackgroundTasks,
    comment_id: str,
    body: CommentPatch,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    comment, _, role = await require_access_to(db, CohortComment, comment_id, teacher, Role.commenter)
    if comment.deleted_at is not None:
        raise HTTPException(status_code=410, detail="This comment was deleted.")

    was_resolved = comment.resolved_at is not None
    if body.resolved is not None:
        if body.body is not None or body.mention_ids is not None:
            raise HTTPException(status_code=422, detail="Resolve and edit are separate requests")
        if comment.parent_id is not None:
            raise HTTPException(status_code=422, detail="Only a top-level comment can be resolved")
        if comment.author_id != teacher.id and role < Role.editor:
            raise HTTPException(status_code=403, detail="Only the author or an editor can resolve this thread")
        if body.resolved:
            if comment.resolved_at is None:
                comment.resolved_at = _now()
                comment.resolved_by = teacher.id
        else:
            comment.resolved_at = None
            comment.resolved_by = None
    else:
        if comment.author_id != teacher.id:
            raise HTTPException(status_code=403, detail="Only the author can edit this comment")
        if body.body is None and body.mention_ids is None:
            raise HTTPException(status_code=422, detail="Nothing to change")
        if body.body is not None:
            comment.body = body.body
        if body.mention_ids is not None:
            await _set_mentions(db, comment.cohort_id, comment.id, body.mention_ids)
        comment.edited_at = _now()

    await db.commit()
    await db.refresh(comment)
    if body.resolved is not None:
        if (comment.resolved_at is not None) != was_resolved:
            emit(background, comment.cohort_id, "comment", "resolve", by=teacher.id, id=comment.id, fields=["resolved"])
    else:
        changed = [name for name, value in (("body", body.body), ("mentions", body.mention_ids)) if value is not None]
        emit(background, comment.cohort_id, "comment", "update", by=teacher.id, id=comment.id, fields=changed)
    return await _out(db, comment)


@router.delete("/comments/{comment_id}", status_code=204)
async def delete_comment(
    background: BackgroundTasks,
    comment_id: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    comment, _, role = await require_access_to(db, CohortComment, comment_id, teacher, Role.commenter)
    if comment.deleted_at is not None:
        raise HTTPException(status_code=410, detail="This comment was already deleted.")
    if comment.author_id != teacher.id and role < Role.owner:
        raise HTTPException(status_code=403, detail="Only the author or the owner can delete this comment")
    comment.deleted_at = _now()
    await db.execute(delete(CommentMention).where(CommentMention.comment_id == comment.id))
    await db.commit()
    emit(background, comment.cohort_id, "comment", "delete", by=teacher.id, id=comment.id)
    return Response(status_code=204)


@router.post("/comments/{comment_id}/suggestion/apply", response_model=SuggestionApplyOut)
async def apply_suggestion(
    background: BackgroundTasks,
    comment_id: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    comment, cohort, _ = await require_access_to(db, CohortComment, comment_id, teacher, Role.editor)
    if comment.deleted_at is not None:
        raise HTTPException(status_code=410, detail="This comment was deleted.")
    if comment.parent_id is not None or comment.suggestion is None:
        raise HTTPException(status_code=422, detail="This comment has no suggestion")
    if comment.suggestion_status is not None:
        raise HTTPException(status_code=409, detail=f"This suggestion was already {comment.suggestion_status}.")

    if comment.target_type == "binary":
        model, update_schema, out_schema, write = BinaryConstraint, BinaryConstraintUpdate, BinaryConstraintOut, write_binary
    else:
        model, update_schema, out_schema, write = UnaryConstraint, UnaryConstraintUpdate, UnaryConstraintOut, write_unary
    rule = await lock_and_reload(db, model, comment.target_id)
    if rule is None:
        raise HTTPException(status_code=410, detail="The rule this suggestion targets was deleted.")

    # Same write as the rules route, forced onto the current version, in this transaction.
    await write(db, rule, update_schema(**comment.suggestion), teacher.id)
    newly_resolved = comment.resolved_at is None
    comment.suggestion_status = "applied"
    if comment.resolved_at is None:
        comment.resolved_at = _now()
        comment.resolved_by = teacher.id
    await db.commit()
    await db.refresh(rule)
    await db.refresh(comment)
    emit(background, rule.cohort_id, comment.target_type, "update", by=teacher.id, id=rule.id,
         version=rule.version, fields=list(comment.suggestion))
    emit(background, comment.cohort_id, "comment", "suggestion", by=teacher.id, id=comment.id,
         fields=["suggestion_status", "resolved"] if newly_resolved else ["suggestion_status"])
    return SuggestionApplyOut(comment=await _out(db, comment), constraint=out_schema.model_validate(rule))


@router.post("/comments/{comment_id}/suggestion/dismiss", response_model=CommentOut)
async def dismiss_suggestion(
    background: BackgroundTasks,
    comment_id: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
):
    comment, _, role = await require_access_to(db, CohortComment, comment_id, teacher, Role.commenter)
    if comment.deleted_at is not None:
        raise HTTPException(status_code=410, detail="This comment was deleted.")
    if comment.author_id != teacher.id and role < Role.editor:
        raise HTTPException(status_code=403, detail="Only the author or an editor can dismiss this suggestion")
    if comment.parent_id is not None or comment.suggestion is None:
        raise HTTPException(status_code=422, detail="This comment has no suggestion")
    if comment.suggestion_status is not None:
        raise HTTPException(status_code=409, detail=f"This suggestion was already {comment.suggestion_status}.")
    comment.suggestion_status = "dismissed"
    await db.commit()
    await db.refresh(comment)
    emit(background, comment.cohort_id, "comment", "suggestion", by=teacher.id, id=comment.id, fields=["suggestion_status"])
    return await _out(db, comment)
