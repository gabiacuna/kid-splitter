"""Reading comments: labels for what each comment is about, people, mentions, threads, summary.

Everything the API returns about comments is built here, so the router only checks permissions
and writes. Labels are computed from the current rows; a target that no longer exists is
reported as deleted (no label). Deleted comments keep their place in a thread as placeholders.
"""
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import func, select, true
from sqlalchemy.ext.asyncio import AsyncSession

from ..models.comment import CohortComment, CommentMention, CommentRead
from ..models.constraint import BinaryConstraint, UnaryConstraint
from ..models.student import Student
from ..models.solution import Solution
from ..models.teacher import Teacher
from ..models.membership import CohortMember
from ..schemas.comment import CommentOut, PersonOut, SummaryOut, ThreadOut

STATUSES = ("open", "resolved", "mentions")


def _name(student: Student | None) -> str | None:
    return f"{student.first_name} {student.last_name}" if student else None


@dataclass
class View:
    """Everything needed to serialise a set of comments: people, mentions, target labels."""
    people:   dict[str, PersonOut]
    mentions: dict[str, list[str]]           # comment id -> mentioned teacher ids
    labels:   dict[tuple[str, str | None], tuple[str | None, bool]]  # (type, id) -> (label, deleted)

    def out(self, c: CohortComment) -> CommentOut:
        deleted = c.deleted_at is not None
        label, target_deleted = self.labels.get((c.target_type, c.target_id), (None, False))
        return CommentOut(
            id=c.id,
            cohort_id=c.cohort_id,
            target_type=c.target_type,
            target_id=c.target_id,
            target_label=label,
            target_deleted=target_deleted,
            parent_id=c.parent_id,
            author=self.people.get(c.author_id) if c.author_id else None,
            body="" if deleted else c.body,
            mentions=[] if deleted else [self.people[t] for t in self.mentions.get(c.id, []) if t in self.people],
            suggestion=None if deleted else c.suggestion,
            suggestion_status=None if deleted else c.suggestion_status,
            resolved_at=c.resolved_at,
            resolved_by=self.people.get(c.resolved_by) if c.resolved_by else None,
            created_at=c.created_at,
            edited_at=c.edited_at,
            deleted=deleted,
        )


async def load_labels(db: AsyncSession, cohort_id: str, keys: set[tuple[str, str | None]]) -> dict:
    """Label and deleted flag for each (target_type, target_id) of one cohort."""
    result: dict[tuple[str, str | None], tuple[str | None, bool]] = {}
    by_type: dict[str, set[str]] = defaultdict(set)
    for target_type, target_id in keys:
        if target_type == "cohort":
            result[(target_type, target_id)] = (None, False)
        elif target_id is not None:
            by_type[target_type].add(target_id)

    binaries = {}
    unaries = {}
    solutions = {}
    if by_type["binary"]:
        binaries = {b.id: b for b in (await db.execute(select(BinaryConstraint).where(
            BinaryConstraint.id.in_(by_type["binary"]), BinaryConstraint.cohort_id == cohort_id))).scalars()}
    if by_type["unary"]:
        unaries = {u.id: u for u in (await db.execute(select(UnaryConstraint).where(
            UnaryConstraint.id.in_(by_type["unary"]), UnaryConstraint.cohort_id == cohort_id))).scalars()}
    if by_type["solution"]:
        solutions = {s.id: s for s in (await db.execute(select(Solution).where(
            Solution.id.in_(by_type["solution"]), Solution.cohort_id == cohort_id))).scalars()}

    student_ids = set(by_type["student"])
    student_ids |= {b.student_a_id for b in binaries.values()} | {b.student_b_id for b in binaries.values()}
    student_ids |= {u.student_id for u in unaries.values()}
    students: dict[str, Student] = {}
    if student_ids:
        students = {s.id: s for s in (await db.execute(select(Student).where(
            Student.id.in_(student_ids), Student.cohort_id == cohort_id))).scalars()}

    for target_type, target_id in keys:
        if target_type == "cohort" or target_id is None:
            continue
        if target_type == "student":
            name = _name(students.get(target_id))
            result[(target_type, target_id)] = (name, name is None)
        elif target_type == "binary":
            b = binaries.get(target_id)
            a, other = (_name(students.get(b.student_a_id)), _name(students.get(b.student_b_id))) if b else (None, None)
            label = f"{a} y {other}" if a and other else None
            result[(target_type, target_id)] = (label, label is None)
        elif target_type == "unary":
            u = unaries.get(target_id)
            name = _name(students.get(u.student_id)) if u else None
            result[(target_type, target_id)] = (name, name is None)
        elif target_type == "solution":
            s = solutions.get(target_id)
            result[(target_type, target_id)] = ((s.label or None), False) if s else (None, True)
    return result


async def load_view(db: AsyncSession, cohort_id: str, comments: list[CohortComment]) -> View:
    ids = [c.id for c in comments]
    mentions: dict[str, list[str]] = defaultdict(list)
    if ids:
        for comment_id, teacher_id in (await db.execute(
            select(CommentMention.comment_id, CommentMention.teacher_id)
            .where(CommentMention.comment_id.in_(ids))
        )).all():
            mentions[comment_id].append(teacher_id)

    teacher_ids = {c.author_id for c in comments if c.author_id}
    teacher_ids |= {c.resolved_by for c in comments if c.resolved_by}
    teacher_ids |= {t for ts in mentions.values() for t in ts}
    people: dict[str, PersonOut] = {}
    if teacher_ids:
        people = {
            t.id: PersonOut(teacher_id=t.id, email=t.email, display_name=t.display_name)
            for t in (await db.execute(select(Teacher).where(Teacher.id.in_(teacher_ids)))).scalars()
        }

    keys = {(c.target_type, c.target_id) for c in comments}
    labels = await load_labels(db, cohort_id, keys)
    return View(people=people, mentions=dict(mentions), labels=labels)


async def _live_comments(db: AsyncSession, cohort_id: str, target_type: str | None = None,
                         target_id: str | None = None) -> list[CohortComment]:
    stmt = select(CohortComment).where(CohortComment.cohort_id == cohort_id)
    if target_type is not None:
        stmt = stmt.where(CohortComment.target_type == target_type)
    if target_id is not None:
        stmt = stmt.where(CohortComment.target_id == target_id)
    return list((await db.execute(stmt.order_by(CohortComment.created_at, CohortComment.id))).scalars().all())


async def list_threads(
    db: AsyncSession,
    cohort_id: str,
    me: str,
    status: str | None = None,
    target_type: str | None = None,
    target_id: str | None = None,
) -> list[ThreadOut]:
    """Top-level comments (live) with their replies, newest activity first.

    open: unresolved. resolved: resolved. mentions: a live comment in the thread mentions `me`.
    A deleted top-level comment drops its whole thread; deleted replies stay as placeholders.
    """
    rows = await _live_comments(db, cohort_id, target_type, target_id)
    view = await load_view(db, cohort_id, rows)
    tops = [c for c in rows if c.parent_id is None and c.deleted_at is None]
    replies: dict[str, list[CohortComment]] = defaultdict(list)
    for c in rows:
        if c.parent_id is not None:
            replies[c.parent_id].append(c)

    threads: list[tuple[datetime, ThreadOut]] = []
    for top in tops:
        family = [top] + replies.get(top.id, [])
        live = [c for c in family if c.deleted_at is None]
        if status == "open" and top.resolved_at is not None:
            continue
        if status == "resolved" and top.resolved_at is None:
            continue
        if status == "mentions" and not any(me in view.mentions.get(c.id, []) for c in live):
            continue
        activity = max(c.created_at for c in live)
        out = view.out(top)
        threads.append((activity, ThreadOut(
            **out.model_dump(),
            replies=[view.out(r) for r in sorted(replies.get(top.id, []), key=lambda r: (r.created_at, r.id))],
        )))
    threads.sort(key=lambda t: t[0], reverse=True)
    return [t for _, t in threads]


async def summary(db: AsyncSession, cohort_id: str, me: str) -> SummaryOut:
    rows = await _live_comments(db, cohort_id)
    tops_open = [c for c in rows if c.parent_id is None and c.resolved_at is None]
    by_target: dict[str, int] = defaultdict(int)
    for c in tops_open:
        if c.target_type != "cohort" and c.target_id is not None:
            by_target[f"{c.target_type}:{c.target_id}"] += 1

    last_read = await db.scalar(select(CommentRead.last_read_at).where(
        CommentRead.teacher_id == me, CommentRead.cohort_id == cohort_id))

    # Everything counts as unread until the teacher has opened the comments once.
    newer = (CohortComment.created_at > last_read) if last_read is not None else true()
    others = (CohortComment.author_id.is_(None)) | (CohortComment.author_id != me)
    unread = await db.scalar(
        select(func.count(CohortComment.id)).where(
            CohortComment.cohort_id == cohort_id,
            CohortComment.deleted_at.is_(None),
            others,
            newer,
        )
    )
    unread_mentions = await db.scalar(
        select(func.count(CommentMention.comment_id))
        .join(CohortComment, CohortComment.id == CommentMention.comment_id)
        .where(
            CohortComment.cohort_id == cohort_id,
            CohortComment.deleted_at.is_(None),
            CommentMention.teacher_id == me,
            others,
            newer,
        )
    )
    return SummaryOut(
        open=len(tops_open),
        by_target=dict(by_target),
        unread=unread or 0,
        unread_mentions=unread_mentions or 0,
    )


async def member_ids(db: AsyncSession, cohort_id: str, teacher_ids: set[str]) -> set[str]:
    if not teacher_ids:
        return set()
    return set(await db.scalars(select(CohortMember.teacher_id).where(
        CohortMember.cohort_id == cohort_id, CohortMember.teacher_id.in_(teacher_ids))))
