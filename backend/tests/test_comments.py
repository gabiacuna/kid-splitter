"""Comment threads, the commenter role, mentions, suggestions, summary and read markers
(spec: phase 5, "Comments API" and "Tests"). Needs TEST_DATABASE_URL.

Models are imported inside the helpers: until the comments models exist, the failing tests
say so one by one instead of breaking collection for the whole file.
"""
from io import BytesIO
from types import SimpleNamespace

import pytest
from openpyxl import load_workbook
from sqlalchemy import select

from app.models.constraint import BinaryConstraint, UnaryConstraint
from app.models.solution import Solution
from app.models.student import Student

COMMENT_KEYS = {
    "id", "cohort_id", "target_type", "target_id", "target_label", "target_deleted", "parent_id",
    "author", "body", "mentions", "suggestion", "suggestion_status", "resolved_at", "resolved_by",
    "created_at", "edited_at", "deleted",
}
THREAD_KEYS = COMMENT_KEYS | {"replies"}


@pytest.fixture
async def world(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher(email="owner@test.cl", school="Colegio Owner")
    editor = await make_teacher(email="editor@test.cl", school="Colegio Editor")
    commenter = await make_teacher(email="commenter@test.cl", school="Colegio Comenta")
    other_commenter = await make_teacher(email="otro@test.cl", school="Colegio Otro")
    viewer = await make_teacher(email="viewer@test.cl", school="Colegio Viewer")
    stranger = await make_teacher(email="stranger@test.cl", school="Colegio Extraño")

    cohort = await make_cohort(owner, name="3B")
    await add_member(cohort, editor, "editor")
    await add_member(cohort, commenter, "commenter")
    await add_member(cohort, other_commenter, "commenter")
    await add_member(cohort, viewer, "viewer")
    stranger_cohort = await make_cohort(stranger, name="Stranger 1A")

    tomas = Student(cohort_id=cohort.id, first_name="Tomás", last_name="Rojas", tags=[], import_source="manual")
    lucas = Student(cohort_id=cohort.id, first_name="Lucas", last_name="Muñoz", tags=[], import_source="manual")
    outsider = Student(cohort_id=stranger_cohort.id, first_name="Otra", last_name="Persona", tags=[],
                       import_source="manual")
    db.add_all([tomas, lucas, outsider])
    await db.commit()

    binary = BinaryConstraint(cohort_id=cohort.id, student_a_id=tomas.id, student_b_id=lucas.id,
                              type="separate", is_hard=False, weight=1.0)
    unary = UnaryConstraint(cohort_id=cohort.id, student_id=tomas.id, type="small_class",
                            is_hard=False, weight=1.0)
    solution = Solution(cohort_id=cohort.id, label="A", score=1.0, hard_violations=0, soft_violations=0,
                        share_enabled=False,
                        solver_metadata={"wall_time_s": 0.1, "objective_value": 0, "status": "OPTIMAL"})
    db.add_all([binary, unary, solution])
    await db.commit()

    return SimpleNamespace(
        owner=owner, editor=editor, commenter=commenter, other_commenter=other_commenter,
        viewer=viewer, stranger=stranger, cohort=cohort, stranger_cohort=stranger_cohort,
        tomas=tomas, lucas=lucas, outsider=outsider, binary=binary, unary=unary, solution=solution,
    )


def _url(w) -> str:
    return f"/api/cohorts/{w.cohort.id}/comments"


async def _post(client_as, teacher, w, **payload):
    return await client_as(teacher).post(_url(w), json=payload)


async def _comment(client_as, teacher, w, body="Hola", **extra) -> dict:
    """A cohort-level comment by `teacher`; asserts it was created."""
    resp = await _post(client_as, teacher, w, target_type="cohort", body=body, **extra)
    assert resp.status_code == 201, resp.text
    return resp.json()


async def _thread(client_as, teacher, w, **params) -> list[dict]:
    resp = await client_as(teacher).get(_url(w), params=params)
    assert resp.status_code == 200, resp.text
    return resp.json()


async def _find_thread(client_as, teacher, w, comment_id: str) -> dict:
    for thread in await _thread(client_as, teacher, w):
        if thread["id"] == comment_id:
            return thread
    raise AssertionError(f"thread {comment_id} not listed")


async def _comment_row(db, comment_id: str) -> dict:
    """Column select, not the ORM: the identity map may hold a stale copy."""
    from app.models.comment import CohortComment

    table = CohortComment.__table__
    return (await db.execute(select(table).where(table.c.id == comment_id))).mappings().one()


async def _mention_ids(db, comment_id: str) -> set[str]:
    from app.models.comment import CommentMention

    rows = await db.execute(select(CommentMention.teacher_id).where(CommentMention.comment_id == comment_id))
    return set(rows.scalars().all())


async def _row(db, model, row_id) -> dict:
    table = model.__table__
    return (await db.execute(select(table).where(table.c.id == row_id))).mappings().one()


# --- shape ---------------------------------------------------------------------

async def test_rule_comment_has_the_agreed_shape(world, client_as, db):
    resp = await _post(
        client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
        body="¿Separados de verdad?", mention_ids=[world.editor.id],
    )

    assert resp.status_code == 201, resp.text
    c = resp.json()
    assert set(c) == COMMENT_KEYS
    assert c["cohort_id"] == world.cohort.id
    assert c["target_type"] == "binary"
    assert c["target_id"] == world.binary.id
    assert c["target_label"] == "Tomás Rojas y Lucas Muñoz"
    assert c["target_deleted"] is False
    assert c["parent_id"] is None
    assert c["author"] == {"teacher_id": world.commenter.id, "email": world.commenter.email, "display_name": None}
    assert c["body"] == "¿Separados de verdad?"
    assert c["mentions"] == [{"teacher_id": world.editor.id, "email": world.editor.email, "display_name": None}]
    assert c["suggestion"] is None
    assert c["suggestion_status"] is None
    assert c["resolved_at"] is None
    assert c["resolved_by"] is None
    assert c["edited_at"] is None
    assert c["deleted"] is False
    assert await _mention_ids(db, c["id"]) == {world.editor.id}


async def test_student_and_cohort_labels(world, client_as):
    student = await _post(client_as, world.commenter, world, target_type="student",
                          target_id=world.tomas.id, body="Sentado adelante")
    cohort = await _comment(client_as, world.commenter, world, body="Curso")

    assert student.json()["target_label"] == "Tomás Rojas"
    assert cohort["target_type"] == "cohort"
    assert cohort["target_id"] is None
    assert cohort["target_label"] is None


async def test_thread_is_the_comment_plus_replies(world, client_as):
    top = await _comment(client_as, world.commenter, world)
    await _post(client_as, world.editor, world, target_type="cohort", parent_id=top["id"], body="Ok")

    threads = await _thread(client_as, world.viewer, world)

    assert len(threads) == 1
    assert set(threads[0]) == THREAD_KEYS
    assert threads[0]["id"] == top["id"]
    assert [r["body"] for r in threads[0]["replies"]] == ["Ok"]
    assert set(threads[0]["replies"][0]) == COMMENT_KEYS


# --- viewer, commenter and the basic rules --------------------------------------

async def test_viewer_reads_threads_but_cannot_post(world, client_as):
    await _comment(client_as, world.commenter, world, body="Visible para todos")

    assert [t["body"] for t in await _thread(client_as, world.viewer, world)] == ["Visible para todos"]
    resp = await _post(client_as, world.viewer, world, target_type="cohort", body="No debería")
    assert resp.status_code == 403, resp.text


async def test_commenter_cannot_change_rules_but_can_comment_on_them(world, client_as, db):
    resp = await client_as(world.commenter).put(
        f"/api/constraints/binary/{world.binary.id}", json={"weight": 2.0}
    )
    assert resp.status_code == 403, resp.text

    resp = await _post(client_as, world.commenter, world, target_type="binary",
                       target_id=world.binary.id, body="Solo comento")
    assert resp.status_code == 201, resp.text


async def test_commenter_replies_to_own_thread(world, client_as):
    top = await _comment(client_as, world.commenter, world, body="Pregunta")

    resp = await _post(client_as, world.commenter, world, target_type="cohort",
                       parent_id=top["id"], body="Respuesta mía")

    assert resp.status_code == 201, resp.text
    assert resp.json()["parent_id"] == top["id"]
    thread = await _find_thread(client_as, world.viewer, world, top["id"])
    assert [r["body"] for r in thread["replies"]] == ["Respuesta mía"]


async def test_reply_inherits_target_of_its_parent(world, client_as):
    top = await _post(client_as, world.commenter, world, target_type="binary",
                      target_id=world.binary.id, body="Sobre el par")

    resp = await _post(client_as, world.editor, world, target_type="binary",
                       target_id=world.binary.id, parent_id=top.json()["id"], body="De acuerdo")

    assert resp.status_code == 201, resp.text
    assert resp.json()["target_id"] == world.binary.id
    assert resp.json()["target_label"] == "Tomás Rojas y Lucas Muñoz"


async def test_reply_to_a_reply_is_422(world, client_as):
    top = await _comment(client_as, world.commenter, world)
    reply = await _post(client_as, world.commenter, world, target_type="cohort",
                        parent_id=top["id"], body="Respuesta")

    resp = await _post(client_as, world.commenter, world, target_type="cohort",
                       parent_id=reply.json()["id"], body="Respuesta a la respuesta")

    assert resp.status_code == 422, resp.text


async def test_reply_to_a_comment_of_another_cohort_is_422(world, client_as):
    foreign = await client_as(world.stranger).post(
        f"/api/cohorts/{world.stranger_cohort.id}/comments", json={"target_type": "cohort", "body": "Ajena"}
    )
    assert foreign.status_code == 201, foreign.text

    resp = await _post(client_as, world.commenter, world, target_type="cohort",
                       parent_id=foreign.json()["id"], body="Intruso")

    assert resp.status_code == 422, resp.text


async def test_reply_with_a_different_target_than_its_parent_is_422(world, client_as):
    top = await _post(client_as, world.commenter, world, target_type="binary",
                      target_id=world.binary.id, body="Sobre el par")

    resp = await _post(client_as, world.editor, world, target_type="student",
                       target_id=world.tomas.id, parent_id=top.json()["id"], body="Otro tema")

    assert resp.status_code == 422, resp.text


@pytest.mark.parametrize("payload", [
    {"target_type": "cohort", "body": "   "},
    {"target_type": "cohort", "body": "a" * 2001},
    {"target_type": "cohort"},
    {"target_type": "binary", "body": "sin id"},
    {"target_type": "cohort", "target_id": "algo", "body": "cohorte con id"},
    {"target_type": "rubric", "target_id": "x", "body": "tipo raro"},
])
async def test_invalid_payloads_are_422(world, client_as, payload):
    resp = await _post(client_as, world.commenter, world, **payload)

    assert resp.status_code == 422, resp.text


async def test_body_is_stripped_and_2000_chars_is_the_limit(world, client_as):
    resp = await _comment(client_as, world.commenter, world, body="  " + "a" * 2000 + "  ")
    assert resp["body"] == "a" * 2000


async def test_target_from_another_cohort_is_422(world, client_as):
    resp = await _post(client_as, world.commenter, world, target_type="student",
                       target_id=world.outsider.id, body="Ajeno")

    assert resp.status_code == 422, resp.text


async def test_mention_of_a_non_member_is_422(world, client_as):
    resp = await _post(client_as, world.commenter, world, target_type="cohort",
                       body="Hola", mention_ids=[world.stranger.id])

    assert resp.status_code == 422, resp.text


async def test_commenter_resolves_own_thread_and_can_reopen_it(world, client_as):
    top = await _comment(client_as, world.commenter, world)

    resp = await client_as(world.commenter).patch(f"/api/comments/{top['id']}", json={"resolved": True})
    assert resp.status_code == 200, resp.text
    assert resp.json()["resolved_at"] is not None
    assert resp.json()["resolved_by"] == {"teacher_id": world.commenter.id, "email": world.commenter.email, "display_name": None}

    resp = await client_as(world.commenter).patch(f"/api/comments/{top['id']}", json={"resolved": False})
    assert resp.status_code == 200, resp.text
    assert resp.json()["resolved_at"] is None
    assert resp.json()["resolved_by"] is None


async def test_commenter_cannot_resolve_someone_elses_thread(world, client_as, db):
    top = await _comment(client_as, world.commenter, world)

    resp = await client_as(world.other_commenter).patch(f"/api/comments/{top['id']}", json={"resolved": True})

    assert resp.status_code == 403, resp.text
    assert (await _comment_row(db, top["id"]))["resolved_at"] is None


async def test_editor_resolves_anyones_thread(world, client_as, db):
    top = await _comment(client_as, world.commenter, world)

    resp = await client_as(world.editor).patch(f"/api/comments/{top['id']}", json={"resolved": True})

    assert resp.status_code == 200, resp.text
    assert (await _comment_row(db, top["id"]))["resolved_by"] == world.editor.id


async def test_viewer_cannot_resolve(world, client_as):
    top = await _comment(client_as, world.commenter, world)

    resp = await client_as(world.viewer).patch(f"/api/comments/{top['id']}", json={"resolved": True})

    assert resp.status_code == 403, resp.text


async def test_resolving_a_reply_is_422(world, client_as):
    top = await _comment(client_as, world.commenter, world)
    reply = await _post(client_as, world.commenter, world, target_type="cohort",
                        parent_id=top["id"], body="Respuesta")

    resp = await client_as(world.commenter).patch(f"/api/comments/{reply.json()['id']}", json={"resolved": True})

    assert resp.status_code == 422, resp.text


async def test_author_edits_own_comment_and_mentions(world, client_as, db):
    top = await _post(client_as, world.commenter, world, target_type="cohort", body="Primera versión",
                      mention_ids=[world.editor.id])

    resp = await client_as(world.commenter).patch(
        f"/api/comments/{top.json()['id']}", json={"body": "Versión final", "mention_ids": []},
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["body"] == "Versión final"
    assert resp.json()["edited_at"] is not None
    assert resp.json()["mentions"] == []
    assert await _mention_ids(db, top.json()["id"]) == set()


async def test_others_cannot_edit_a_comment_even_as_editor(world, client_as, db):
    top = await _comment(client_as, world.commenter, world, body="Mío")

    resp = await client_as(world.editor).patch(f"/api/comments/{top['id']}", json={"body": "Cambio"})

    assert resp.status_code == 403, resp.text
    assert (await _comment_row(db, top["id"]))["body"] == "Mío"


async def test_editing_a_deleted_comment_is_410(world, client_as):
    top = await _comment(client_as, world.commenter, world)
    assert (await client_as(world.commenter).delete(f"/api/comments/{top['id']}")).status_code == 204

    resp = await client_as(world.commenter).patch(f"/api/comments/{top['id']}", json={"body": "Tarde"})

    assert resp.status_code == 410, resp.text


async def test_comment_routes_hide_non_members_as_404(world, client_as):
    top = await _comment(client_as, world.commenter, world)

    resp = await client_as(world.stranger).patch(f"/api/comments/{top['id']}", json={"body": "Hola"})
    assert resp.status_code == 404, resp.text
    resp = await client_as(world.stranger).delete(f"/api/comments/{top['id']}")
    assert resp.status_code == 404, resp.text


async def test_owner_deletes_anyones_comment(world, client_as, db):
    top = await _comment(client_as, world.commenter, world)

    resp = await client_as(world.owner).delete(f"/api/comments/{top['id']}")

    assert resp.status_code == 204, resp.text
    assert (await _comment_row(db, top["id"]))["deleted_at"] is not None


async def test_editor_cannot_delete_someone_elses_comment(world, client_as, db):
    top = await _comment(client_as, world.commenter, world)

    resp = await client_as(world.editor).delete(f"/api/comments/{top['id']}")

    assert resp.status_code == 403, resp.text
    assert (await _comment_row(db, top["id"]))["deleted_at"] is None


async def test_author_deletes_own_comment(world, client_as):
    top = await _comment(client_as, world.commenter, world)

    resp = await client_as(world.commenter).delete(f"/api/comments/{top['id']}")

    assert resp.status_code == 204, resp.text


async def test_deleted_reply_keeps_a_placeholder_in_its_thread(world, client_as, db):
    top = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                      body="Tema")
    reply = await _post(client_as, world.editor, world, target_type="binary", target_id=world.binary.id,
                        parent_id=top.json()["id"], body="Pregunta con @", mention_ids=[world.commenter.id])
    await client_as(world.editor).delete(f"/api/comments/{reply.json()['id']}")

    thread = await _find_thread(client_as, world.viewer, world, top.json()["id"])

    [placeholder] = thread["replies"]
    assert set(placeholder) == COMMENT_KEYS
    assert placeholder["deleted"] is True
    assert placeholder["body"] == ""
    assert placeholder["mentions"] == []
    assert placeholder["suggestion"] is None
    assert (await _comment_row(db, reply.json()["id"]))["body"] == "Pregunta con @"
    assert await _mention_ids(db, reply.json()["id"]) == set()


async def test_deleted_thread_leaves_the_listing(world, client_as):
    top = await _comment(client_as, world.commenter, world, body="Se va")
    await client_as(world.commenter).delete(f"/api/comments/{top['id']}")

    assert await _thread(client_as, world.viewer, world) == []


async def test_mentions_must_be_members_and_are_listed_with_email(world, client_as):
    resp = await _post(client_as, world.commenter, world, target_type="cohort", body="Hola @editor",
                       mention_ids=[world.editor.id, world.other_commenter.id])

    assert resp.status_code == 201, resp.text
    assert {m["teacher_id"] for m in resp.json()["mentions"]} == {world.editor.id, world.other_commenter.id}
    assert {m["email"] for m in resp.json()["mentions"]} == {world.editor.email, world.other_commenter.email}


# --- suggestions ----------------------------------------------------------------

async def test_suggestion_is_stored_on_a_binary_thread(world, client_as):
    resp = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                       body="Mejor preferencia", suggestion={"is_hard": False, "weight": 3})

    assert resp.status_code == 201, resp.text
    assert resp.json()["suggestion"] == {"is_hard": False, "weight": 3.0}
    assert resp.json()["suggestion_status"] is None


async def test_suggestion_on_unary_takes_parameter(world, client_as):
    resp = await _post(client_as, world.commenter, world, target_type="unary", target_id=world.unary.id,
                       body="Clase más chica", suggestion={"parameter": 3})

    assert resp.status_code == 201, resp.text
    assert resp.json()["suggestion"] == {"parameter": 3}


@pytest.mark.parametrize("target, suggestion", [
    ("cohort", {"weight": 3}),           # no rule to change
    ("student", {"weight": 3}),          # students have no suggestable fields here
    ("binary", {}),                      # at least one field
    ("binary", {"weight": 11}),          # same range as the update schema
    ("binary", {"type": "pairs"}),       # unknown type
    ("binary", {"parameter": 2}),        # not a binary field
    ("unary", {"type": "together"}),     # unary has no type suggestion
])
async def test_invalid_suggestions_are_422(world, client_as, target, suggestion):
    target_id = {"cohort": None, "student": world.tomas.id, "binary": world.binary.id,
                 "unary": world.unary.id}[target]
    payload = {"target_type": target, "body": "x", "suggestion": suggestion}
    if target_id is not None:
        payload["target_id"] = target_id
    resp = await _post(client_as, world.commenter, world, **payload)

    assert resp.status_code == 422, resp.text


async def test_suggestion_on_a_reply_is_422(world, client_as):
    top = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                      body="Tema")

    resp = await _post(client_as, world.editor, world, target_type="binary", target_id=world.binary.id,
                       parent_id=top.json()["id"], body="Sugiero", suggestion={"weight": 2})

    assert resp.status_code == 422, resp.text


async def test_commenter_cannot_apply_a_suggestion(world, client_as, db):
    top = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                      body="Sugiero", suggestion={"is_hard": True})

    resp = await client_as(world.commenter).post(f"/api/comments/{top.json()['id']}/suggestion/apply")

    assert resp.status_code == 403, resp.text
    assert (await _row(db, BinaryConstraint, world.binary.id))["is_hard"] is False


async def test_editor_applies_suggestion_to_the_rule(world, client_as, db):
    top = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                      body="Obligatoria", suggestion={"is_hard": True, "weight": 3})
    before = await _row(db, BinaryConstraint, world.binary.id)

    resp = await client_as(world.editor).post(f"/api/comments/{top.json()['id']}/suggestion/apply")

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert set(body) == {"comment", "constraint"}
    assert body["comment"]["suggestion_status"] == "applied"
    assert body["comment"]["resolved_at"] is not None
    assert body["comment"]["resolved_by"]["teacher_id"] == world.editor.id
    assert body["constraint"]["is_hard"] is True
    assert body["constraint"]["weight"] == 3.0
    assert body["constraint"]["version"] == before["version"] + 1
    assert body["constraint"]["updated_by"]["teacher_id"] == world.editor.id

    row = await _row(db, BinaryConstraint, world.binary.id)
    assert row["is_hard"] is True
    assert row["weight"] == 3.0
    assert row["type"] == "separate"  # untouched by the suggestion
    assert row["version"] == before["version"] + 1
    assert row["updated_by"] == world.editor.id
    comment = await _comment_row(db, top.json()["id"])
    assert comment["suggestion_status"] == "applied"
    assert comment["resolved_at"] is not None


async def test_applying_a_unary_suggestion_updates_the_unary_rule(world, client_as, db):
    top = await _post(client_as, world.commenter, world, target_type="unary", target_id=world.unary.id,
                      body="Más chica", suggestion={"parameter": 4, "weight": 2})

    resp = await client_as(world.editor).post(f"/api/comments/{top.json()['id']}/suggestion/apply")

    assert resp.status_code == 200, resp.text
    assert resp.json()["constraint"]["parameter"] == 4
    row = await _row(db, UnaryConstraint, world.unary.id)
    assert row["parameter"] == 4
    assert row["weight"] == 2.0
    assert row["updated_by"] == world.editor.id


async def test_applying_to_a_deleted_rule_is_410(world, client_as, db):
    top = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                      body="Obsoleta", suggestion={"weight": 2})
    await client_as(world.editor).delete(f"/api/constraints/binary/{world.binary.id}")

    resp = await client_as(world.editor).post(f"/api/comments/{top.json()['id']}/suggestion/apply")

    assert resp.status_code == 410, resp.text
    assert (await _comment_row(db, top.json()["id"]))["suggestion_status"] is None


async def test_a_suggestion_is_applied_or_dismissed_only_once(world, client_as):
    applied = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                          body="Uno", suggestion={"weight": 2})
    dismissed = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                            body="Dos", suggestion={"weight": 5})
    assert (await client_as(world.editor).post(f"/api/comments/{applied.json()['id']}/suggestion/apply")).status_code == 200
    assert (await client_as(world.editor).post(f"/api/comments/{dismissed.json()['id']}/suggestion/dismiss")).status_code == 200

    again = await client_as(world.editor).post(f"/api/comments/{applied.json()['id']}/suggestion/apply")
    late = await client_as(world.editor).post(f"/api/comments/{dismissed.json()['id']}/suggestion/apply")
    redismiss = await client_as(world.editor).post(f"/api/comments/{applied.json()['id']}/suggestion/dismiss")

    assert again.status_code == 409, again.text
    assert late.status_code == 409, late.text
    assert redismiss.status_code == 409, redismiss.text


async def test_author_and_editor_can_dismiss_a_suggestion(world, client_as, db):
    mine = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                       body="Mía", suggestion={"weight": 2})
    theirs = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                         body="Tuya", suggestion={"weight": 2})

    own = await client_as(world.commenter).post(f"/api/comments/{mine.json()['id']}/suggestion/dismiss")
    by_editor = await client_as(world.editor).post(f"/api/comments/{theirs.json()['id']}/suggestion/dismiss")

    assert own.status_code == 200, own.text
    assert by_editor.status_code == 200, by_editor.text
    assert (await _comment_row(db, mine.json()["id"]))["suggestion_status"] == "dismissed"
    assert (await _comment_row(db, theirs.json()["id"]))["suggestion_status"] == "dismissed"
    assert (await _row(db, BinaryConstraint, world.binary.id))["weight"] == 1.0


async def test_another_commenter_cannot_dismiss_a_suggestion(world, client_as, db):
    top = await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                      body="Mía", suggestion={"weight": 2})

    resp = await client_as(world.other_commenter).post(f"/api/comments/{top.json()['id']}/suggestion/dismiss")

    assert resp.status_code == 403, resp.text
    assert (await _comment_row(db, top.json()["id"]))["suggestion_status"] is None


# --- listing, summary and read markers ---------------------------------------------

async def test_status_filters(world, client_as):
    open_top = await _comment(client_as, world.commenter, world, body="Abierto")
    done_top = await _comment(client_as, world.commenter, world, body="Resuelto")
    await client_as(world.editor).patch(f"/api/comments/{done_top['id']}", json={"resolved": True})
    mention = await _post(client_as, world.commenter, world, target_type="student", target_id=world.lucas.id,
                          body="Para ti", mention_ids=[world.viewer.id])

    def bodies(rows):
        return {t["body"] for t in rows}

    assert bodies(await _thread(client_as, world.viewer, world, status="open")) == {"Abierto", "Para ti"}
    assert bodies(await _thread(client_as, world.viewer, world, status="resolved")) == {"Resuelto"}
    assert bodies(await _thread(client_as, world.viewer, world, status="mentions")) == {"Para ti"}
    assert len(await _thread(client_as, world.viewer, world)) == 3
    assert open_top["id"] != mention.json()["id"]  # two separate threads


async def test_target_filter(world, client_as):
    await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id, body="Par")
    await _post(client_as, world.commenter, world, target_type="student", target_id=world.lucas.id, body="Lucas")

    rows = await _thread(client_as, world.viewer, world, target_type="binary", target_id=world.binary.id)

    assert [t["body"] for t in rows] == ["Par"]


async def test_listing_is_newest_activity_first(world, client_as):
    first = await _comment(client_as, world.commenter, world, body="Viejo")
    await _comment(client_as, world.commenter, world, body="Nuevo")

    await _post(client_as, world.editor, world, target_type="cohort", parent_id=first["id"], body="Reactivado")

    assert [t["body"] for t in await _thread(client_as, world.viewer, world)] == ["Viejo", "Nuevo"]


async def test_summary_counts_open_threads_unread_and_mentions(world, client_as):
    await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                body="Con mención", mention_ids=[world.editor.id])
    await _comment(client_as, world.commenter, world, body="General")
    await _comment(client_as, world.editor, world, body="Mío, no cuenta")

    resp = await client_as(world.editor).get(f"/api/cohorts/{world.cohort.id}/comments/summary")

    assert resp.status_code == 200, resp.text
    assert resp.json() == {
        "open": 3,
        "by_target": {f"binary:{world.binary.id}": 1},
        "unread": 2,
        "unread_mentions": 1,
    }


async def test_read_marker_clears_unread_until_the_next_comment(world, client_as):
    await _comment(client_as, world.commenter, world, body="Antes")

    resp = await client_as(world.editor).post(f"/api/cohorts/{world.cohort.id}/comments/read")
    assert resp.status_code == 204, resp.text
    summary = (await client_as(world.editor).get(f"/api/cohorts/{world.cohort.id}/comments/summary")).json()
    assert summary["unread"] == 0

    await _comment(client_as, world.commenter, world, body="Después")
    summary = (await client_as(world.editor).get(f"/api/cohorts/{world.cohort.id}/comments/summary")).json()
    assert summary["unread"] == 1


async def test_viewer_can_read_summary_and_mark_read(world, client_as):
    await _comment(client_as, world.commenter, world)

    summary = (await client_as(world.viewer).get(f"/api/cohorts/{world.cohort.id}/comments/summary")).json()
    resp = await client_as(world.viewer).post(f"/api/cohorts/{world.cohort.id}/comments/read")

    assert summary["unread"] == 1
    assert resp.status_code == 204


async def test_deleted_student_keeps_its_comments_labelled(world, client_as):
    await _post(client_as, world.commenter, world, target_type="student", target_id=world.lucas.id,
                body="Sobre Lucas")
    resp = await client_as(world.editor).delete(f"/api/students/{world.lucas.id}")
    assert resp.status_code == 204, resp.text

    [thread] = await _thread(client_as, world.viewer, world)

    assert thread["body"] == "Sobre Lucas"
    assert thread["target_deleted"] is True
    assert thread["target_label"] is None


async def test_deleted_binary_rule_keeps_its_comments(world, client_as):
    await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                body="Sobre el par")
    resp = await client_as(world.editor).delete(f"/api/constraints/binary/{world.binary.id}")
    assert resp.status_code == 204, resp.text

    [thread] = await _thread(client_as, world.viewer, world)

    assert thread["target_deleted"] is True
    assert thread["target_label"] is None


# --- roles in the member and invite routes ----------------------------------------

async def test_owner_grants_commenter_by_patch_and_invites_with_it(world, client_as, db):
    from app.models.membership import CohortMember

    resp = await client_as(world.owner).patch(
        f"/api/cohorts/{world.cohort.id}/members/{world.viewer.id}", json={"role": "commenter"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["role"] == "commenter"
    resp = await _post(client_as, world.viewer, world, target_type="cohort", body="Ahora sí")
    assert resp.status_code == 201, resp.text

    resp = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/invites", json={"email": "nueva@test.cl", "role": "commenter"},
    )
    assert resp.status_code == 201, resp.text
    assert resp.json()["role"] == "commenter"
    role = await db.scalar(select(CohortMember.role).where(CohortMember.teacher_id == world.viewer.id))
    assert role == "commenter"


async def test_removed_member_keeps_their_comments_with_author_email(world, client_as):
    top = await _comment(client_as, world.commenter, world, body="Quedará")

    resp = await client_as(world.owner).delete(f"/api/cohorts/{world.cohort.id}/members/{world.commenter.id}")
    assert resp.status_code == 204, resp.text

    thread = await _find_thread(client_as, world.owner, world, top["id"])
    assert thread["author"] == {"teacher_id": world.commenter.id, "email": world.commenter.email, "display_name": None}


# --- share links and account export --------------------------------------------------

async def test_share_endpoint_never_includes_comments(world, client_as):
    resp = await client_as(world.owner).post(f"/api/solutions/{world.solution.id}/share")
    token = resp.json()["share_token"]
    await _post(client_as, world.commenter, world, target_type="solution", target_id=world.solution.id,
                body="SECRETO-DE-COMENTARIO")
    await _comment(client_as, world.commenter, world, body="SECRETO-DE-CURSO")

    resp = await client_as(world.stranger).get(f"/api/share/{token}")

    assert resp.status_code == 200, resp.text
    assert set(resp.json()) == {"solution_id", "cohort_name", "label", "classes"}
    assert "SECRETO" not in resp.text
    assert "comment" not in resp.text.lower()


async def test_account_export_has_my_comments_sheet(world, client_as):
    mine = await _comment(client_as, world.commenter, world, body="Mi comentario")
    await _post(client_as, world.commenter, world, target_type="binary", target_id=world.binary.id,
                body="Sobre el par")
    await _comment(client_as, world.editor, world, body="Comentario del editor")
    deleted = await _comment(client_as, world.commenter, world, body="Borrado")
    await client_as(world.commenter).delete(f"/api/comments/{deleted['id']}")
    await client_as(world.commenter).patch(f"/api/comments/{mine['id']}", json={"resolved": True})

    resp = await client_as(world.commenter).get("/api/account/export.xlsx")

    assert resp.status_code == 200, resp.text
    wb = load_workbook(BytesIO(resp.content))
    assert "My comments" in wb.sheetnames
    rows = [[c.value for c in row] for row in wb["My comments"].iter_rows()]
    assert rows[0] == ["Cohort", "On", "Comment", "Created", "Resolved"]
    data = rows[1:]
    assert sorted(r[2] for r in data) == ["Mi comentario", "Sobre el par"]
    by_body = {r[2]: r for r in data}
    assert by_body["Mi comentario"][0] == "3B"
    assert by_body["Mi comentario"][1] == "Whole cohort"
    assert by_body["Mi comentario"][4] == "Yes"
    assert by_body["Sobre el par"][1] == "Tomás Rojas y Lucas Muñoz"
    assert by_body["Sobre el par"][4] == "No"
    assert "Comentario del editor" not in by_body
    assert "Borrado" not in by_body


async def test_account_export_comment_sheet_is_present_for_a_teacher_without_comments(world, client_as):
    resp = await client_as(world.viewer).get("/api/account/export.xlsx")

    wb = load_workbook(BytesIO(resp.content))
    assert "My comments" in wb.sheetnames
    assert [c.value for c in wb["My comments"][1]] == ["Cohort", "On", "Comment", "Created", "Resolved"]
    assert wb["My comments"].max_row == 1


@pytest.mark.parametrize("actor", ["viewer", "commenter"])
async def test_commenters_and_viewers_can_list_members(world, client_as, actor):
    resp = await client_as(getattr(world, actor)).get(f"/api/cohorts/{world.cohort.id}/members")

    assert resp.status_code == 200, resp.text
    assert {m["role"] for m in resp.json()} == {"owner", "editor", "commenter", "viewer"}
