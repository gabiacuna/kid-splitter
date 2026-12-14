"""Migration 007 (commenter role, comment tables): role checks, cascades, SET NULL, lockdown.
Needs TEST_DATABASE_URL.
Run: TEST_DATABASE_URL=... uv run pytest tests/test_migration_007.py
"""
import pytest
from sqlalchemy import func, select, text
from sqlalchemy.exc import IntegrityError

from app.models.membership import CohortInvite, CohortMember

NEW_TABLES = ("cohort_comments", "comment_mentions", "comment_reads")


async def _count(db, table: str, where: str = "TRUE", **params) -> int:
    return await db.scalar(text(f"SELECT count(*) FROM {table} WHERE {where}"), params)


async def _comment(db, cohort_id: str, author_id: str | None, body: str = "hola", **extra) -> str:
    from app.models.comment import CohortComment

    comment = CohortComment(cohort_id=cohort_id, author_id=author_id, target_type="cohort", body=body, **extra)
    db.add(comment)
    await db.commit()
    return comment.id


async def test_member_role_check_accepts_commenter(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher()
    other = await make_teacher()
    cohort = await make_cohort(owner)

    await add_member(cohort, other, "commenter")

    assert await db.scalar(
        select(CohortMember.role).where(CohortMember.cohort_id == cohort.id, CohortMember.teacher_id == other.id)
    ) == "commenter"


async def test_member_role_check_still_rejects_unknown_roles(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher()
    other = await make_teacher()
    cohort = await make_cohort(owner)
    cohort_id, owner_id = cohort.id, owner.id

    with pytest.raises(IntegrityError):
        await add_member(cohort, other, "admin")
    await db.rollback()

    assert await db.scalar(
        select(func.count()).select_from(CohortMember).where(CohortMember.cohort_id == cohort_id)
    ) == 1
    assert owner_id


async def test_invite_role_check_accepts_commenter(db, make_teacher, make_cohort):
    owner = await make_teacher()
    cohort = await make_cohort(owner)

    db.add(CohortInvite(
        cohort_id=cohort.id, email="new@test.cl", role="commenter", token_hash="hash-commenter",
        invited_by=owner.id, expires_at=func.now(),
    ))
    await db.commit()

    assert await _count(db, "cohort_invites", "role = 'commenter'") == 1


async def test_invite_role_check_still_rejects_owner(db, make_teacher, make_cohort):
    owner = await make_teacher()
    cohort = await make_cohort(owner)

    db.add(CohortInvite(
        cohort_id=cohort.id, email="new@test.cl", role="owner", token_hash="hash-owner-2",
        invited_by=owner.id, expires_at=func.now(),
    ))
    with pytest.raises(IntegrityError):
        await db.commit()
    await db.rollback()


async def test_comment_tables_exist_with_rls_enabled(db):
    rows = (await db.execute(text(
        "SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
        "WHERE n.nspname = 'public' AND c.relname = ANY(:names)"
    ), {"names": list(NEW_TABLES)})).all()

    assert {name for name, _ in rows} == set(NEW_TABLES)
    assert all(enabled for _, enabled in rows)


async def test_target_type_check_rejects_unknown_target(db, make_teacher, make_cohort):
    from app.models.comment import CohortComment

    owner = await make_teacher()
    cohort = await make_cohort(owner)
    db.add(CohortComment(cohort_id=cohort.id, author_id=owner.id, target_type="rubric", target_id="x", body="x"))

    with pytest.raises(IntegrityError):
        await db.commit()
    await db.rollback()


async def test_cohort_target_must_not_carry_a_target_id(db, make_teacher, make_cohort):
    from app.models.comment import CohortComment

    owner = await make_teacher()
    cohort = await make_cohort(owner)
    db.add(CohortComment(cohort_id=cohort.id, author_id=owner.id, target_type="cohort", target_id="x", body="x"))

    with pytest.raises(IntegrityError):
        await db.commit()
    await db.rollback()


async def test_deleting_cohort_cascades_comments_mentions_and_reads(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher()
    editor = await make_teacher()
    cohort = await make_cohort(owner)
    await add_member(cohort, editor, "editor")
    top = await _comment(db, cohort.id, owner.id)
    await _comment(db, cohort.id, editor.id, parent_id=top)
    await db.execute(text("INSERT INTO comment_mentions (comment_id, teacher_id) VALUES (:c, :t)"),
                     {"c": top, "t": editor.id})
    await db.execute(text("INSERT INTO comment_reads (teacher_id, cohort_id, last_read_at) "
                          "VALUES (:t, :c, now())"), {"t": editor.id, "c": cohort.id})
    await db.commit()

    await db.execute(text("DELETE FROM cohorts WHERE id = :id"), {"id": cohort.id})
    await db.commit()

    for table in NEW_TABLES:
        assert await _count(db, table) == 0, table


async def test_deleting_a_parent_comment_cascades_replies(db, make_teacher, make_cohort):
    owner = await make_teacher()
    cohort = await make_cohort(owner)
    top = await _comment(db, cohort.id, owner.id)
    await _comment(db, cohort.id, owner.id, parent_id=top)

    await db.execute(text("DELETE FROM cohort_comments WHERE id = :id"), {"id": top})
    await db.commit()

    assert await _count(db, "cohort_comments") == 0


async def test_deleting_the_author_keeps_the_comment_with_null_author(db, make_teacher, make_cohort):
    owner = await make_teacher()
    author = await make_teacher()
    cohort = await make_cohort(owner)
    comment_id = await _comment(db, cohort.id, author.id, body="Quedo yo")

    await db.execute(text("DELETE FROM teachers WHERE id = :id"), {"id": author.id})
    await db.commit()

    row = (await db.execute(text(
        "SELECT author_id, body FROM cohort_comments WHERE id = :id"
    ), {"id": comment_id})).one()
    assert row.author_id is None
    assert row.body == "Quedo yo"


async def test_deleting_a_mentioned_teacher_removes_only_the_mention(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher()
    mentioned = await make_teacher()
    cohort = await make_cohort(owner)
    await add_member(cohort, mentioned, "commenter")
    comment_id = await _comment(db, cohort.id, owner.id)
    await db.execute(text("INSERT INTO comment_mentions (comment_id, teacher_id) VALUES (:c, :t)"),
                     {"c": comment_id, "t": mentioned.id})
    await db.commit()

    await db.execute(text("DELETE FROM teachers WHERE id = :id"), {"id": mentioned.id})
    await db.commit()

    assert await _count(db, "comment_mentions") == 0
    assert await _count(db, "cohort_comments") == 1


async def test_deleting_a_reader_removes_their_read_marker(db, make_teacher, make_cohort):
    owner = await make_teacher()
    reader = await make_teacher()
    cohort = await make_cohort(owner)
    await db.execute(text("INSERT INTO comment_reads (teacher_id, cohort_id, last_read_at) "
                          "VALUES (:t, :c, now())"), {"t": reader.id, "c": cohort.id})
    await db.commit()

    await db.execute(text("DELETE FROM teachers WHERE id = :id"), {"id": reader.id})
    await db.commit()

    assert await _count(db, "comment_reads") == 0
