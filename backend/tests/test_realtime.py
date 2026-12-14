"""Realtime: the browser's token endpoint, change broadcasts, the CSP host and the broadcast client.

Every change to a cohort's data emits one "change" event on the topic cohort:<id> after the
commit. Payloads carry ids, versions, field names and the actor's teacher id only: never student
names, emails, notes or comment text. Supabase is never reached: broadcast is replaced by a
recorder, and the HTTP client is a MockTransport. Needs TEST_DATABASE_URL.
"""
import json
import logging
import time
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient
from jose import jwt
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.limiter import limiter
from app.routers import account

SUPABASE_URL = "https://abc123.supabase.co"
SECRET = "sb_secret_test_only"
PUBLISHABLE = "sb_publishable_test_only"


# --- fixtures -----------------------------------------------------------------

@pytest.fixture
def events(monkeypatch):
    """Replaces the broadcast client. Records (cohort_id, event, payload) for every call."""
    from app.services import realtime

    sent: list[tuple[str, str, dict]] = []

    async def _record(cohort_id, event, payload):
        sent.append((cohort_id, event, payload))

    monkeypatch.setattr(realtime, "broadcast", _record)
    return sent


@pytest.fixture
async def world(db, make_teacher, make_cohort, add_member):
    from app.models.constraint import BinaryConstraint, UnaryConstraint
    from app.models.solution import ClassAssignment, Solution
    from app.models.student import Student

    owner = await make_teacher(email="owner@test.cl", school="Colegio Owner")
    editor = await make_teacher(email="editor@test.cl", school="Colegio Editor")
    commenter = await make_teacher(email="commenter@test.cl", school="Colegio Comenta")
    viewer = await make_teacher(email="viewer@test.cl", school="Colegio Viewer")
    stranger = await make_teacher(email="stranger@test.cl", school="Colegio Extraño")

    cohort = await make_cohort(owner, name="3B")
    await add_member(cohort, editor, "editor")
    await add_member(cohort, commenter, "commenter")
    await add_member(cohort, viewer, "viewer")
    stranger_cohort = await make_cohort(stranger, name="Stranger 1A")

    s1 = Student(cohort_id=cohort.id, first_name="Ana", last_name="Pérez", tags=["esl"], import_source="manual")
    s2 = Student(cohort_id=cohort.id, first_name="Beto", last_name="Soto", tags=[], import_source="manual")
    s3 = Student(cohort_id=cohort.id, first_name="Caro", last_name="Lee", tags=[], import_source="manual")
    db.add_all([s1, s2, s3])
    await db.commit()

    binary = BinaryConstraint(
        cohort_id=cohort.id, student_a_id=s1.id, student_b_id=s2.id,
        type="together", is_hard=False, weight=1.0, notes="nota privada de la regla",
    )
    unary = UnaryConstraint(cohort_id=cohort.id, student_id=s1.id, type="small_class", is_hard=False, weight=1.0)
    solution = Solution(
        cohort_id=cohort.id, label="soft_priority", score=100.0, hard_violations=0, soft_violations=0,
        share_enabled=False, solver_metadata={"wall_time_s": 0.1, "objective_value": 0, "status": "OPTIMAL"},
    )
    db.add_all([binary, unary, solution])
    await db.commit()
    db.add_all([
        ClassAssignment(solution_id=solution.id, student_id=s1.id, class_number=1),
        ClassAssignment(solution_id=solution.id, student_id=s2.id, class_number=2),
    ])
    await db.commit()

    return SimpleNamespace(
        owner=owner, editor=editor, commenter=commenter, viewer=viewer, stranger=stranger,
        cohort=cohort, stranger_cohort=stranger_cohort,
        s1=s1, s2=s2, s3=s3, binary=binary, unary=unary, solution=solution,
    )


def _cohort_url(w, path: str = "") -> str:
    return f"/api/cohorts/{w.cohort.id}{path}"


# --- token endpoint -------------------------------------------------------------

@pytest.fixture
def supabase_env(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", PUBLISHABLE)
    monkeypatch.delenv("SUPABASE_SECRET_KEY", raising=False)
    return SUPABASE_URL


def _access_token(email: str, exp: int) -> str:
    # Signed with a throwaway key: the endpoint reads the claims, current_teacher checks the signature.
    return jwt.encode({"sub": "supabase-user", "email": email, "aud": "authenticated", "exp": exp},
                      "not-a-real-key", algorithm="HS256")


async def test_realtime_token_returns_the_cookie_token_with_its_expiry_and_config(
    world, client_as, supabase_env,
):
    exp = int(time.time()) + 3000
    token = _access_token(world.owner.email, exp)
    client = client_as(world.owner)
    client.cookies.set("access_token", token)

    resp = await client.get("/api/auth/realtime-token")

    assert resp.status_code == 200
    assert resp.json() == {
        "access_token": token,
        "expires_at": exp,
        "supabase_url": SUPABASE_URL,
        "publishable_key": PUBLISHABLE,
    }


async def test_realtime_token_is_never_cached(world, client_as, supabase_env):
    client = client_as(world.owner)
    client.cookies.set("access_token", _access_token(world.owner.email, int(time.time()) + 3000))

    resp = await client.get("/api/auth/realtime-token")

    assert resp.headers["Cache-Control"] == "no-store"


async def test_realtime_token_is_401_without_a_session_cookie(world, client_as, supabase_env):
    resp = await client_as(world.owner).get("/api/auth/realtime-token")

    assert resp.status_code == 401


async def test_realtime_token_never_reaches_the_logs(world, client_as, supabase_env, caplog):
    caplog.set_level(logging.DEBUG)
    token = _access_token(world.owner.email, int(time.time()) + 3000)
    client = client_as(world.owner)
    client.cookies.set("access_token", token)

    await client.get("/api/auth/realtime-token")
    await client.get("/api/auth/realtime-token")

    assert token not in caplog.text


async def test_realtime_token_is_not_readable_cross_origin(world, client_as, supabase_env):
    client = client_as(world.owner)
    client.cookies.set("access_token", _access_token(world.owner.email, int(time.time()) + 3000))

    resp = await client.get("/api/auth/realtime-token", headers={"Origin": "https://evil.example"})

    assert "access-control-allow-origin" not in resp.headers


async def test_realtime_token_is_rate_limited_per_teacher(world, client_as, supabase_env):
    limiter.reset()
    client = client_as(world.owner)
    client.cookies.set("access_token", _access_token(world.owner.email, int(time.time()) + 3000))

    codes = [(await client.get("/api/auth/realtime-token")).status_code for _ in range(121)]

    assert codes[:120] == [200] * 120
    assert codes[120] == 429


# --- what gets broadcast ------------------------------------------------------------

def _change(kind: str, op: str, by: str, id=None, **extra) -> dict:
    return {"kind": kind, "op": op, "id": id, "by": by, **extra}


async def test_student_create_update_and_delete_each_broadcast_once(world, client_as, events):
    owner = client_as(world.owner)
    cid = world.cohort.id

    created = await owner.post(_cohort_url(world, "/students"), json={"first_name": "Dani", "last_name": "Rojas"})
    sid = created.json()["id"]
    assert events == [(cid, "change", _change("student", "create", world.owner.id, sid, version=created.json()["version"]))]

    events.clear()
    updated = await owner.put(f"/api/students/{sid}", json={"tags": ["tdah"]})
    assert events == [(cid, "change", _change("student", "update", world.owner.id, sid,
                                              version=updated.json()["version"], fields=["tags"]))]

    events.clear()
    assert (await owner.delete(f"/api/students/{sid}")).status_code == 204
    assert events == [(cid, "change", _change("student", "delete", world.owner.id, sid))]


async def test_student_import_broadcasts_students_and_the_rules_it_created(world, client_as, events):
    body = {"students": [{
        "row_index": 1, "first_name": "Nueva", "last_name": "Alumna", "tags": [], "gender": None,
        "preference_keys": [world.s1.id], "preference_ranks": [1],
    }]}

    resp = await client_as(world.owner).post(_cohort_url(world, "/students/import/confirm"), json=body)

    assert resp.status_code == 201
    assert resp.json()["constraints_created"] == 1
    cid = world.cohort.id
    assert events == [
        (cid, "change", _change("student", "import", world.owner.id)),
        (cid, "change", _change("binary", "import", world.owner.id)),
    ]


async def test_binary_rule_create_update_and_delete_each_broadcast_once(world, client_as, events):
    owner = client_as(world.owner)
    cid = world.cohort.id

    created = await owner.post(_cohort_url(world, "/constraints/binary"),
                               json={"student_a_id": world.s2.id, "student_b_id": world.s3.id, "type": "separate"})
    rid = created.json()["id"]
    assert events == [(cid, "change", _change("binary", "create", world.owner.id, rid, version=created.json()["version"]))]

    events.clear()
    updated = await owner.put(f"/api/constraints/binary/{rid}", json={"weight": 2.0})
    assert events == [(cid, "change", _change("binary", "update", world.owner.id, rid,
                                              version=updated.json()["version"], fields=["weight"]))]

    events.clear()
    assert (await owner.delete(f"/api/constraints/binary/{rid}")).status_code == 204
    assert events == [(cid, "change", _change("binary", "delete", world.owner.id, rid))]


async def test_unary_rule_create_update_and_delete_each_broadcast_once(world, client_as, events):
    owner = client_as(world.owner)
    cid = world.cohort.id

    created = await owner.post(_cohort_url(world, "/constraints/unary"),
                               json={"student_id": world.s2.id, "type": "small_class"})
    uid = created.json()["id"]
    assert events == [(cid, "change", _change("unary", "create", world.owner.id, uid, version=created.json()["version"]))]

    events.clear()
    updated = await owner.put(f"/api/constraints/unary/{uid}", json={"weight": 2.0})
    assert events == [(cid, "change", _change("unary", "update", world.owner.id, uid,
                                              version=updated.json()["version"], fields=["weight"]))]

    events.clear()
    assert (await owner.delete(f"/api/constraints/unary/{uid}")).status_code == 204
    assert events == [(cid, "change", _change("unary", "delete", world.owner.id, uid))]


async def test_solution_share_toggle_and_delete_broadcast_once(world, client_as, events):
    owner = client_as(world.owner)
    cid, sid = world.cohort.id, world.solution.id

    assert (await owner.post(f"/api/solutions/{sid}/share")).status_code == 201
    assert events == [(cid, "change", _change("solution", "share", world.owner.id, sid, fields=["share_enabled"]))]

    events.clear()
    assert (await owner.delete(f"/api/solutions/{sid}/share")).status_code == 204
    assert events == [(cid, "change", _change("solution", "share", world.owner.id, sid, fields=["share_enabled"]))]

    events.clear()
    assert (await owner.delete(f"/api/solutions/{sid}")).status_code == 204
    assert events == [(cid, "change", _change("solution", "delete", world.owner.id, sid))]


async def test_solve_broadcasts_one_solution_event_for_the_new_run(world, client_as, events):
    resp = await client_as(world.owner).post(_cohort_url(world, "/solve"), json={"num_classes": 2})

    assert resp.status_code == 201
    assert events == [(world.cohort.id, "change", _change("solution", "create", world.owner.id))]


async def test_comment_create_edit_resolve_and_delete_each_broadcast_once(world, client_as, events):
    owner, commenter = client_as(world.owner), client_as(world.commenter)
    cid = world.cohort.id

    created = await commenter.post(_cohort_url(world, "/comments"), json={
        "target_type": "binary", "target_id": world.binary.id, "body": "texto privado",
    })
    comment_id = created.json()["id"]
    assert events == [(cid, "change", _change("comment", "create", world.commenter.id, comment_id))]

    events.clear()
    await commenter.patch(f"/api/comments/{comment_id}", json={"body": "texto editado"})
    assert events == [(cid, "change", _change("comment", "update", world.commenter.id, comment_id, fields=["body"]))]

    events.clear()
    await commenter.patch(f"/api/comments/{comment_id}", json={"mention_ids": [world.owner.id]})
    assert events == [(cid, "change", _change("comment", "update", world.commenter.id, comment_id, fields=["mentions"]))]

    events.clear()
    await commenter.patch(f"/api/comments/{comment_id}", json={"resolved": True})
    assert events == [(cid, "change", _change("comment", "resolve", world.commenter.id, comment_id, fields=["resolved"]))]

    events.clear()
    assert (await commenter.delete(f"/api/comments/{comment_id}")).status_code == 204
    assert events == [(cid, "change", _change("comment", "delete", world.commenter.id, comment_id))]


async def test_applying_a_suggestion_broadcasts_the_rule_and_the_comment(world, client_as, events):
    commenter, editor = client_as(world.commenter), client_as(world.editor)
    cid = world.cohort.id
    suggested = await commenter.post(_cohort_url(world, "/comments"), json={
        "target_type": "binary", "target_id": world.binary.id, "body": "Subir el peso",
        "suggestion": {"weight": 3.0},
    })
    comment_id = suggested.json()["id"]

    events.clear()
    resp = await editor.post(f"/api/comments/{comment_id}/suggestion/apply")

    assert resp.status_code == 200
    assert events == [
        (cid, "change", _change("binary", "update", world.editor.id, world.binary.id,
                                version=resp.json()["constraint"]["version"], fields=["weight"])),
        (cid, "change", _change("comment", "suggestion", world.editor.id, comment_id,
                                fields=["suggestion_status", "resolved"])),
    ]


async def test_dismissing_a_suggestion_broadcasts_the_comment(world, client_as, events):
    commenter, editor = client_as(world.commenter), client_as(world.editor)
    suggested = await commenter.post(_cohort_url(world, "/comments"), json={
        "target_type": "binary", "target_id": world.binary.id, "body": "Subir el peso",
        "suggestion": {"weight": 3.0},
    })
    comment_id = suggested.json()["id"]

    events.clear()
    assert (await editor.post(f"/api/comments/{comment_id}/suggestion/dismiss")).status_code == 200

    assert events == [(world.cohort.id, "change", _change("comment", "suggestion", world.editor.id, comment_id,
                                                          fields=["suggestion_status"]))]


async def test_member_changes_broadcast_under_the_members_kind(world, client_as, events):
    owner = client_as(world.owner)
    cid = world.cohort.id

    invite = await owner.post(_cohort_url(world, "/invites"), json={"email": "nuevo@test.cl", "role": "viewer"})
    invite_id = invite.json()["id"]
    assert events == [(cid, "change", _change("members", "invite", world.owner.id, invite_id))]

    events.clear()
    await owner.post(f"/api/invites/{invite_id}/renew")
    assert events == [(cid, "change", _change("members", "invite", world.owner.id, invite_id))]

    events.clear()
    await owner.delete(f"/api/invites/{invite_id}")
    assert events == [(cid, "change", _change("members", "invite", world.owner.id, invite_id))]

    events.clear()
    assert (await owner.patch(_cohort_url(world, f"/members/{world.editor.id}"), json={"role": "viewer"})).status_code == 200
    assert events == [(cid, "change", _change("members", "role", world.owner.id, world.editor.id, fields=["role"]))]

    events.clear()
    assert (await owner.delete(_cohort_url(world, f"/members/{world.viewer.id}"))).status_code == 204
    assert events == [(cid, "change", _change("members", "remove", world.owner.id, world.viewer.id))]

    events.clear()
    assert (await client_as(world.editor).delete(_cohort_url(world, "/members/me"))).status_code == 204
    assert events == [(cid, "change", _change("members", "leave", world.editor.id, world.editor.id))]


async def test_accepting_an_invite_broadcasts_a_join(world, client_as, events, make_teacher):
    newcomer = await make_teacher(email="nuevo@test.cl")
    created = await client_as(world.owner).post(_cohort_url(world, "/invites"),
                                                json={"email": "nuevo@test.cl", "role": "viewer"})
    token = created.json()["invite_url"].rsplit("/", 1)[1]

    events.clear()
    resp = await client_as(newcomer).post(f"/api/invites/by-token/{token}/accept")

    assert resp.status_code == 200
    assert events == [(world.cohort.id, "change", _change("members", "join", newcomer.id, newcomer.id))]


async def test_ownership_transfer_broadcasts_a_members_transfer(world, client_as, events):
    resp = await client_as(world.owner).post(_cohort_url(world, "/transfer"), json={"teacher_id": world.editor.id})

    assert resp.status_code == 204
    assert events == [(world.cohort.id, "change", _change("members", "transfer", world.owner.id, world.editor.id))]


async def test_cohort_rename_and_delete_broadcast_under_the_cohort_kind(world, client_as, events):
    owner = client_as(world.owner)
    cid = world.cohort.id

    assert (await owner.put(_cohort_url(world), json={"name": "3B renamed"})).status_code == 200
    assert events == [(cid, "change", _change("cohort", "update", world.owner.id, cid, fields=["name"]))]

    events.clear()
    assert (await owner.delete(_cohort_url(world))).status_code == 204
    assert events == [(cid, "change", _change("cohort", "delete", world.owner.id, cid))]


async def test_account_deletion_broadcasts_each_transfer_and_each_deleted_cohort(
    make_cohort, client_as, events, monkeypatch, make_teacher, add_member,
):
    """Owner with one shared cohort (editor inherits it) and one cohort nobody else has (deleted)."""
    owner = await make_teacher(email="leaving@test.cl")
    heir = await make_teacher(email="heir@test.cl")
    shared = await make_cohort(owner, name="Shared")
    await add_member(shared, heir, "editor")
    alone = await make_cohort(owner, name="Alone")

    async def _login(path, payload, params=None):
        return 200, {"access_token": "tok", "refresh_token": "ref", "user": {"id": "supabase-user"}}

    class _Admin(httpx.AsyncClient):
        async def delete(self, url, **kwargs):
            return httpx.Response(204)

    monkeypatch.setattr(account, "SUPABASE_SECRET_KEY", "service-secret")
    monkeypatch.setattr(account, "_supabase_post", _login)
    monkeypatch.setattr(account.httpx, "AsyncClient", _Admin)

    resp = await client_as(owner).post("/api/account/delete", json={"password": "pw"})

    assert resp.status_code == 204
    assert sorted(events, key=lambda e: e[0]) == sorted([
        (shared.id, "change", _change("members", "transfer", owner.id, heir.id)),
        (alone.id, "change", _change("cohort", "delete", owner.id, alone.id)),
    ], key=lambda e: e[0])


@pytest.mark.parametrize("case", ["viewer-creates-student", "stranger-updates-student",
                                  "stale-version-conflict", "unknown-student-in-rule"])
async def test_nothing_is_broadcast_when_the_request_is_refused(world, client_as, events, case):
    if case == "viewer-creates-student":
        resp = await client_as(world.viewer).post(_cohort_url(world, "/students"),
                                                  json={"first_name": "Dani", "last_name": "Rojas"})
        assert resp.status_code == 403
    elif case == "stranger-updates-student":
        resp = await client_as(world.stranger).put(f"/api/students/{world.s1.id}", json={"tags": ["x"]})
        assert resp.status_code == 404
    elif case == "stale-version-conflict":
        owner = client_as(world.owner)
        first = await owner.put(f"/api/students/{world.s1.id}", json={"tags": ["tdah"]})
        events.clear()
        resp = await owner.put(f"/api/students/{world.s1.id}", json={
            "tags": ["otra"], "version": first.json()["version"] - 1, "base": {"tags": ["nada"]},
        })
        assert resp.status_code == 409
    else:
        resp = await client_as(world.owner).post(_cohort_url(world, "/constraints/binary"), json={
            "student_a_id": "no-such-student", "student_b_id": world.s2.id, "type": "together",
        })
        assert resp.status_code == 422

    assert events == []


async def test_no_student_name_email_or_note_is_ever_broadcast(world, client_as, events):
    owner, commenter = client_as(world.owner), client_as(world.commenter)
    created = await owner.post(_cohort_url(world, "/students"), json={"first_name": "Zoé", "last_name": "Secreta"})
    await owner.post(_cohort_url(world, "/constraints/binary"), json={
        "student_a_id": created.json()["id"], "student_b_id": world.s2.id, "type": "separate",
        "notes": "nota privada muy sensible",
    })
    await commenter.post(_cohort_url(world, "/comments"), json={
        "target_type": "student", "target_id": created.json()["id"], "body": "texto privado del comentario",
        "mention_ids": [world.editor.id],
    })
    await owner.post(_cohort_url(world, "/invites"), json={"email": "secreto@test.cl", "role": "viewer"})
    assert len(events) == 4

    wire = json.dumps([payload for _, _, payload in events])
    for secret in ("Zoé", "Secreta", "nota privada", "texto privado", "secreto@test.cl",
                   world.owner.email, world.editor.email, world.commenter.email):
        assert secret not in wire


async def test_the_change_is_visible_to_other_sessions_when_it_is_broadcast(db, world, client_as, monkeypatch):
    """Broadcast runs after the commit: a fresh connection already sees the new row."""
    from app.services import realtime
    from app.models.student import Student

    seen: list[int] = []

    async def _check(cohort_id, event, payload):
        async with AsyncSession(db.bind) as other:
            seen.append(await other.scalar(
                select(func.count()).select_from(Student).where(Student.first_name == "Dani")
            ))

    monkeypatch.setattr(realtime, "broadcast", _check)
    resp = await client_as(world.owner).post(_cohort_url(world, "/students"),
                                             json={"first_name": "Dani", "last_name": "Rojas"})

    assert resp.status_code == 201
    assert seen == [1]


# --- the broadcast client ---------------------------------------------------------

@pytest.fixture
def supabase_http(monkeypatch):
    """Routes every httpx.AsyncClient to a MockTransport. `requests` records what was sent;
    `responses` queues the next replies (an Exception is raised instead of returned)."""
    requests: list[httpx.Request] = []
    responses: list = []

    def _handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if responses:
            outcome = responses.pop(0)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome
        return httpx.Response(202, json={})

    real = httpx.AsyncClient
    transport = httpx.MockTransport(_handler)
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: real(transport=transport, **kw))
    return SimpleNamespace(requests=requests, responses=responses)


async def test_broadcast_does_nothing_without_supabase_configuration(monkeypatch, supabase_http, caplog):
    from app.services import realtime

    monkeypatch.delenv("SUPABASE_URL", raising=False)
    monkeypatch.delenv("SUPABASE_SECRET_KEY", raising=False)
    caplog.set_level(logging.DEBUG)

    assert await realtime.broadcast("c1", "change", {"kind": "student"}) is None
    assert supabase_http.requests == []


async def test_broadcast_posts_one_private_batch_message_to_the_realtime_rest_api(monkeypatch, supabase_http):
    from app.services import realtime

    monkeypatch.setenv("SUPABASE_URL", SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_SECRET_KEY", SECRET)
    payload = {"kind": "student", "op": "create", "id": "s1", "version": 1, "by": "t1"}

    await realtime.broadcast("cohort-1", "change", payload)

    assert len(supabase_http.requests) == 1
    request = supabase_http.requests[0]
    assert request.method == "POST"
    assert str(request.url) == f"{SUPABASE_URL}/realtime/v1/api/broadcast"
    assert request.headers["apikey"] == SECRET
    assert request.headers["authorization"] == f"Bearer {SECRET}"
    assert json.loads(request.content) == {"messages": [{
        "topic": "cohort:cohort-1", "event": "change", "payload": payload, "private": True,
    }]}


async def test_broadcast_failures_are_logged_and_never_raised(monkeypatch, supabase_http, caplog):
    from app.services import realtime

    monkeypatch.setenv("SUPABASE_URL", SUPABASE_URL)
    monkeypatch.setenv("SUPABASE_SECRET_KEY", SECRET)
    caplog.set_level(logging.DEBUG)
    supabase_http.responses.extend([httpx.Response(500, text="boom"), httpx.ConnectError("down")])

    await realtime.broadcast("c1", "change", {"kind": "student"})
    await realtime.broadcast("c1", "change", {"kind": "student"})

    assert len(supabase_http.requests) == 2
    assert SECRET not in caplog.text


# --- CSP ------------------------------------------------------------------------------

@pytest.fixture
def plain_client():
    limiter.reset()
    from app.main import app
    with TestClient(app) as c:
        yield c
    limiter.reset()


def _connect_src(client) -> list[str]:
    csp = client.get("/api/health").headers["Content-Security-Policy"]
    directive = next(d for d in csp.split(";") if d.strip().startswith("connect-src"))
    return directive.split()[1:]


def test_csp_allows_only_the_supabase_realtime_host(plain_client, monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", SUPABASE_URL)

    sources = _connect_src(plain_client)

    assert sources == ["'self'", "wss://abc123.supabase.co"]


def test_csp_adds_nothing_when_supabase_is_not_configured(plain_client, monkeypatch):
    monkeypatch.delenv("SUPABASE_URL", raising=False)

    assert _connect_src(plain_client) == ["'self'"]


def test_csp_script_src_stays_strict(plain_client, monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", SUPABASE_URL)
    csp = plain_client.get("/api/health").headers["Content-Security-Policy"]

    assert "script-src 'self';" in csp
    assert "unsafe-inline" not in next(d for d in csp.split(";") if "script-src" in d)
