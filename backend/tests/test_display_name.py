"""Teacher display names: the name tag shown next to a teacher everywhere a person appears.

Covers the migration (009), validation, register/login/me/PUT /account (Supabase is mocked),
and display_name on every person object the API returns. Needs TEST_DATABASE_URL.
"""
import os
import subprocess
from io import BytesIO
from pathlib import Path

import httpx
import pytest
from openpyxl import load_workbook
from pydantic import ValidationError
from sqlalchemy import select, text

from app.routers import account, auth

BACKEND_DIR = Path(__file__).resolve().parents[1]
REAL_ASYNC_CLIENT = httpx.AsyncClient


async def _stored_display_name(db, teacher_id: str) -> str | None:
    """Column selects always go to the database, so the result is never stale."""
    from app.models.teacher import Teacher
    return await db.scalar(select(Teacher.display_name).where(Teacher.id == teacher_id))


# --- migration ---------------------------------------------------------------

async def test_head_has_nullable_display_name_column(db):
    row = (await db.execute(text(
        "SELECT data_type, is_nullable FROM information_schema.columns "
        "WHERE table_name = 'teachers' AND column_name = 'display_name'"
    ))).one()
    assert row == ("character varying", "YES")
    assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "009"


def _alembic(url: str, *args: str) -> None:
    subprocess.run(
        ["uv", "run", "alembic", *args],
        cwd=BACKEND_DIR,
        env={**os.environ, "DATABASE_URL": url},
        check=True,
    )


async def test_migration_009_downgrades_and_upgrades_again(db, migrated_db_url):
    await db.rollback()  # no open transaction may hold a lock on teachers while alembic runs
    _alembic(migrated_db_url, "downgrade", "008")
    try:
        gone = await db.scalar(text(
            "SELECT count(*) FROM information_schema.columns "
            "WHERE table_name = 'teachers' AND column_name = 'display_name'"
        ))
        await db.rollback()
        assert gone == 0
    finally:
        _alembic(migrated_db_url, "upgrade", "head")
    assert await db.scalar(text("SELECT version_num FROM alembic_version")) == "009"


# --- validation ----------------------------------------------------------------

def _register(**overrides):
    from app.schemas.auth import RegisterRequest
    data = {"email": "a@b.cl", "password": "a-long-password", "school_name": "S", "display_name": "Ana"}
    return RegisterRequest(**{**data, **overrides})


@pytest.mark.parametrize("name, expected", [
    ("Ana", "Ana"),
    ("  Ana  ", "Ana"),
    ("Ana María Gómez", "Ana María Gómez"),
    ("Zoë", "Zoë"),
    ("x" * 40, "x" * 40),
])
def test_display_name_is_stripped_and_accepted(name, expected):
    assert _register(display_name=name).display_name == expected


@pytest.mark.parametrize("name", [
    "",
    "   ",
    "x" * 41,
    "Ana\nGómez",
    "Ana\tG",
    "Ana\x00",
    "Ana‮evil",   # right-to-left override
    "Ana B",      # line separator
])
def test_display_name_rejects_empty_long_and_control_characters(name):
    with pytest.raises(ValidationError):
        _register(display_name=name)


def test_register_requires_display_name():
    from app.schemas.auth import RegisterRequest
    with pytest.raises(ValidationError):
        RegisterRequest(email="a@b.cl", password="a-long-password", school_name="S")


def test_update_account_accepts_either_or_both_fields():
    from app.schemas.account import UpdateAccountRequest
    assert UpdateAccountRequest(display_name=" Ana ").display_name == "Ana"
    assert UpdateAccountRequest(school_name="Colegio").school_name == "Colegio"
    both = UpdateAccountRequest(school_name="Colegio", display_name="Ana")
    assert (both.school_name, both.display_name) == ("Colegio", "Ana")
    with pytest.raises(ValidationError):
        UpdateAccountRequest()
    with pytest.raises(ValidationError):
        UpdateAccountRequest(display_name="   ")
    with pytest.raises(ValidationError):
        UpdateAccountRequest(display_name="x" * 41)


# --- register ------------------------------------------------------------------

@pytest.fixture
async def anon(client_as):
    """A client with no teacher header, for the routes that sign in or sign up. client_as
    installs the database overrides these routes need."""
    from app.main import app
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        yield c


@pytest.fixture
def supabase_calls(monkeypatch):
    """Records every call to Supabase's auth API. Answers sign-up with a usable session."""
    calls: list[tuple[str, dict]] = []

    async def fake_post(path, payload, params=None):
        calls.append((path, payload))
        return 200, {"access_token": "a", "refresh_token": "r", "user": {"id": "supabase-user"}}

    monkeypatch.setattr(auth, "_supabase_post", fake_post)
    return calls


async def test_register_stores_display_name_in_supabase_metadata_and_profile(anon, db, supabase_calls):
    from app.models.teacher import Teacher

    r = await anon.post("/api/auth/register", json={
        "email": "ana@test.cl", "password": "a-long-password", "school_name": "Colegio", "display_name": "  Ana ",
    })

    assert r.status_code == 201, r.text
    assert r.json()["teacher"]["display_name"] == "Ana"
    (path, payload), = supabase_calls
    assert path == "/auth/v1/signup"
    assert payload["data"] == {"school_name": "Colegio", "display_name": "Ana"}
    teacher_id = (await db.execute(select(Teacher.id).where(Teacher.email == "ana@test.cl"))).scalar_one()
    assert await _stored_display_name(db, teacher_id) == "Ana"


async def test_register_without_display_name_is_refused_before_supabase(anon, supabase_calls):
    r = await anon.post("/api/auth/register", json={
        "email": "ana@test.cl", "password": "a-long-password", "school_name": "Colegio",
    })

    assert r.status_code == 422
    assert supabase_calls == []


async def test_register_with_invalid_display_name_is_refused_before_supabase(anon, supabase_calls):
    r = await anon.post("/api/auth/register", json={
        "email": "ana@test.cl", "password": "a-long-password", "school_name": "Colegio", "display_name": "A\nB",
    })

    assert r.status_code == 422
    assert supabase_calls == []


# --- login ---------------------------------------------------------------------

def _fake_login(monkeypatch, user_metadata: dict):
    async def fake_post(path, payload, params=None):
        assert path.startswith("/auth/v1/token")
        return 200, {"access_token": "a", "refresh_token": "r",
                     "user": {"id": "supabase-user", "user_metadata": user_metadata}}

    monkeypatch.setattr(auth, "_supabase_post", fake_post)


async def test_login_recreates_missing_profile_with_display_name_from_metadata(anon, db, monkeypatch):
    from app.models.teacher import Teacher

    _fake_login(monkeypatch, {"school_name": "Colegio", "display_name": "Ana"})

    r = await anon.post("/api/auth/login", json={"email": "ana@test.cl", "password": "pw-12345678"})

    assert r.status_code == 200, r.text
    assert r.json()["teacher"]["display_name"] == "Ana"
    teacher_id = (await db.execute(select(Teacher.id).where(Teacher.email == "ana@test.cl"))).scalar_one()
    assert await _stored_display_name(db, teacher_id) == "Ana"


async def test_login_without_display_name_in_metadata_creates_profile_with_null(anon, db, monkeypatch):
    from app.models.teacher import Teacher

    _fake_login(monkeypatch, {"school_name": "Colegio"})

    r = await anon.post("/api/auth/login", json={"email": "old@test.cl", "password": "pw-12345678"})

    assert r.status_code == 200, r.text
    assert r.json()["teacher"]["display_name"] is None
    teacher_id = (await db.execute(select(Teacher.id).where(Teacher.email == "old@test.cl"))).scalar_one()
    assert await _stored_display_name(db, teacher_id) is None


async def test_login_keeps_an_existing_profiles_display_name(anon, make_teacher, monkeypatch):
    teacher = await make_teacher(email="ana@test.cl", display_name="Ana")
    _fake_login(monkeypatch, {"school_name": "Colegio", "display_name": "Otra"})

    r = await anon.post("/api/auth/login", json={"email": "ana@test.cl", "password": "pw-12345678"})

    assert r.status_code == 200, r.text
    assert r.json()["teacher"] == {"id": teacher.id, "email": "ana@test.cl", "school_name": "Colegio Test",
                                   "display_name": "Ana"}


# --- me ------------------------------------------------------------------------

async def test_me_returns_display_name_and_null_for_old_accounts(client_as, make_teacher):
    named = await make_teacher(display_name="Ana")
    old = await make_teacher()

    assert (await client_as(named).get("/api/auth/me")).json()["display_name"] == "Ana"
    assert (await client_as(old).get("/api/auth/me")).json()["display_name"] is None


# --- PUT /account --------------------------------------------------------------

class _SupabaseUser(REAL_ASYNC_CLIENT):
    """Records PUT /auth/v1/user (the metadata update); everything else goes to the real client."""
    puts: list[dict] = []
    status: int = 200

    async def put(self, url, **kwargs):
        if url.endswith("/auth/v1/user"):
            _SupabaseUser.puts.append(kwargs.get("json"))
            return httpx.Response(_SupabaseUser.status, json={})
        return await super().put(url, **kwargs)


@pytest.fixture
def supabase_metadata(monkeypatch):
    monkeypatch.setattr(account.httpx, "AsyncClient", _SupabaseUser)
    _SupabaseUser.puts = []
    _SupabaseUser.status = 200
    return _SupabaseUser


async def test_put_account_updates_display_name_and_metadata(client_as, make_teacher, db, supabase_metadata):
    teacher = await make_teacher(school="Colegio", display_name="Ana")

    r = await client_as(teacher).put("/api/account", json={"display_name": "  Ani  "})

    assert r.status_code == 200, r.text
    assert r.json()["display_name"] == "Ani"
    assert r.json()["school_name"] == "Colegio"
    assert supabase_metadata.puts == [{"data": {"display_name": "Ani"}}]
    assert await _stored_display_name(db, teacher.id) == "Ani"


async def test_put_account_with_both_fields_updates_metadata_once(client_as, make_teacher, db, supabase_metadata):
    """The profile page and the name prompt always send both fields in one body."""
    teacher = await make_teacher(school="Colegio", display_name="Ana")

    r = await client_as(teacher).put("/api/account", json={"display_name": "Ani", "school_name": "Nuevo"})

    assert r.status_code == 200, r.text
    assert r.json()["display_name"] == "Ani" and r.json()["school_name"] == "Nuevo"
    assert supabase_metadata.puts == [{"data": {"school_name": "Nuevo", "display_name": "Ani"}}]
    assert await _stored_display_name(db, teacher.id) == "Ani"


async def test_put_account_with_both_fields_refuses_if_either_is_invalid(client_as, make_teacher, db, supabase_metadata):
    teacher = await make_teacher(school="Colegio", display_name="Ana")

    r = await client_as(teacher).put("/api/account", json={"display_name": "Ani\nB", "school_name": "Nuevo"})
    assert r.status_code == 422
    r = await client_as(teacher).put("/api/account", json={"display_name": "Ani", "school_name": "   "})
    assert r.status_code == 422
    assert supabase_metadata.puts == []
    assert await _stored_display_name(db, teacher.id) == "Ana"


async def test_put_account_with_only_school_name_keeps_display_name(client_as, make_teacher, db, supabase_metadata):
    teacher = await make_teacher(school="Colegio", display_name="Ana")

    r = await client_as(teacher).put("/api/account", json={"school_name": "Nuevo"})

    assert r.status_code == 200, r.text
    assert supabase_metadata.puts == [{"data": {"school_name": "Nuevo"}}]
    assert r.json()["display_name"] == "Ana"
    assert await _stored_display_name(db, teacher.id) == "Ana"


async def test_put_account_sets_display_name_on_an_old_account(client_as, make_teacher, db, supabase_metadata):
    teacher = await make_teacher(school="Colegio")

    r = await client_as(teacher).put("/api/account", json={"display_name": "Ana"})

    assert r.status_code == 200, r.text
    assert await _stored_display_name(db, teacher.id) == "Ana"


async def test_put_account_writes_supabase_before_the_profile(client_as, make_teacher, db, supabase_metadata):
    teacher = await make_teacher(display_name="Ana")
    supabase_metadata.status = 500

    r = await client_as(teacher).put("/api/account", json={"display_name": "Ani"})

    assert r.status_code == 502
    assert await _stored_display_name(db, teacher.id) == "Ana"


@pytest.mark.parametrize("body", [{}, {"display_name": ""}, {"display_name": "Ana\tB"}, {"display_name": "x" * 41}])
async def test_put_account_refuses_invalid_names_without_calling_supabase(
    client_as, make_teacher, db, supabase_metadata, body,
):
    teacher = await make_teacher(display_name="Ana")

    r = await client_as(teacher).put("/api/account", json=body)

    assert r.status_code == 422
    assert supabase_metadata.puts == []
    assert await _stored_display_name(db, teacher.id) == "Ana"


# --- person objects ------------------------------------------------------------

async def test_members_list_carries_display_name(client_as, make_teacher, make_cohort, add_member):
    owner = await make_teacher(email="owner@test.cl", display_name="Ana")
    editor = await make_teacher(email="editor@test.cl")
    cohort = await make_cohort(owner)
    await add_member(cohort, editor, "editor")

    body = (await client_as(editor).get(f"/api/cohorts/{cohort.id}/members")).json()

    by_id = {m["teacher_id"]: m for m in body}
    assert by_id[owner.id]["display_name"] == "Ana"
    assert by_id[editor.id]["display_name"] is None
    assert set(by_id[owner.id]) == {"teacher_id", "email", "display_name", "school_name", "role", "joined_at"}


async def test_cohort_owner_carries_display_name_on_every_cohort_response(client_as, make_teacher, make_cohort, add_member):
    owner = await make_teacher(email="owner@test.cl", display_name="Ana")
    viewer = await make_teacher(email="viewer@test.cl")
    cohort = await make_cohort(owner)
    await add_member(cohort, viewer, "viewer")

    single = (await client_as(viewer).get(f"/api/cohorts/{cohort.id}")).json()
    listed = (await client_as(viewer).get("/api/cohorts")).json()["cohorts"][0]
    created = (await client_as(owner).post("/api/cohorts", json={"name": "4A", "num_classes": 2})).json()

    assert single["owner"]["display_name"] == "Ana"
    assert listed["owner"] == {"email": "owner@test.cl", "school_name": "Colegio Test", "display_name": "Ana"}
    assert created["owner"]["display_name"] == "Ana"


async def test_updated_by_carries_display_name_on_students_and_constraints(
    client_as, make_teacher, make_cohort, add_member,
):
    owner = await make_teacher(email="owner@test.cl")
    editor = await make_teacher(email="editor@test.cl", display_name="Ed")
    cohort = await make_cohort(owner)
    await add_member(cohort, editor, "editor")
    client = client_as(editor)

    first = (await client.post(f"/api/cohorts/{cohort.id}/students",
                               json={"first_name": "Ana", "last_name": "Toro"})).json()
    second = (await client.post(f"/api/cohorts/{cohort.id}/students",
                                json={"first_name": "Bruno", "last_name": "Diaz"})).json()
    assert first["updated_by"]["display_name"] == "Ed"
    assert first["updated_by"]["teacher_id"] == editor.id

    rule = await client.post(f"/api/cohorts/{cohort.id}/constraints/binary",
                             json={"student_a_id": first["id"], "student_b_id": second["id"], "type": "separate"})
    assert rule.status_code == 201, rule.text
    assert rule.json()["updated_by"]["display_name"] == "Ed"


async def test_comment_author_mentions_and_resolver_carry_display_name(
    client_as, make_teacher, make_cohort, add_member,
):
    owner = await make_teacher(email="owner@test.cl", display_name="Ana")
    commenter = await make_teacher(email="commenter@test.cl", display_name="Bea")
    editor = await make_teacher(email="editor@test.cl", display_name="Ed")
    cohort = await make_cohort(owner)
    await add_member(cohort, commenter, "commenter")
    await add_member(cohort, editor, "editor")

    created = await client_as(commenter).post(f"/api/cohorts/{cohort.id}/comments", json={
        "target_type": "cohort", "body": "hola", "mention_ids": [editor.id],
    })
    assert created.status_code == 201, created.text
    comment = created.json()
    assert comment["author"] == {"teacher_id": commenter.id, "email": "commenter@test.cl", "display_name": "Bea"}
    assert comment["mentions"] == [{"teacher_id": editor.id, "email": "editor@test.cl", "display_name": "Ed"}]
    assert comment["resolved_by"] is None

    resolved = await client_as(editor).patch(f"/api/comments/{comment['id']}", json={"resolved": True})
    assert resolved.status_code == 200, resolved.text
    assert resolved.json()["resolved_by"]["display_name"] == "Ed"

    thread = (await client_as(owner).get(f"/api/cohorts/{cohort.id}/comments")).json()[0]
    assert thread["author"]["display_name"] == "Bea"
    assert thread["resolved_by"]["display_name"] == "Ed"


async def test_comment_author_without_display_name_is_null(client_as, make_teacher, make_cohort, add_member):
    owner = await make_teacher(email="owner@test.cl")
    commenter = await make_teacher(email="commenter@test.cl")
    cohort = await make_cohort(owner)
    await add_member(cohort, commenter, "commenter")

    comment = (await client_as(commenter).post(f"/api/cohorts/{cohort.id}/comments", json={
        "target_type": "cohort", "body": "hola",
    })).json()

    assert comment["author"]["display_name"] is None


async def test_invite_preview_carries_inviter_display_name(client_as, make_teacher, make_cohort):
    owner = await make_teacher(email="owner@test.cl", display_name="Ana")
    invitee = await make_teacher(email="invitee@test.cl")
    cohort = await make_cohort(owner)

    created = await client_as(owner).post(f"/api/cohorts/{cohort.id}/invites",
                                          json={"email": "invitee@test.cl", "role": "viewer"})
    assert created.status_code == 201, created.text
    token = created.json()["invite_url"].rsplit("/", 1)[-1]

    preview = (await client_as(invitee).get(f"/api/invites/by-token/{token}")).json()

    assert preview["inviter_display_name"] == "Ana"
    assert preview["inviter_email"] == "owner@test.cl"


async def test_account_summary_transfer_carries_display_name(client_as, make_teacher, make_cohort, add_member):
    owner = await make_teacher(email="owner@test.cl")
    editor = await make_teacher(email="ed@test.cl", display_name="Ed")
    cohort = await make_cohort(owner, name="Transferred")
    await add_member(cohort, editor, "editor")

    body = (await client_as(owner).get("/api/account/summary")).json()

    assert body["cohort_plan"] == [{
        "cohort_id": cohort.id, "name": "Transferred", "outcome": "transfer",
        "transfer_to_email": "ed@test.cl", "transfer_to_display_name": "Ed",
    }]


async def test_shared_with_me_sheet_has_owner_name(client_as, make_teacher, make_cohort, add_member):
    owner = await make_teacher(email="owner@test.cl", display_name="Ana Dueña")
    me = await make_teacher(email="me@test.cl")
    cohort = await make_cohort(owner, name="Shared Cohort")
    await add_member(cohort, me, "editor")

    r = await client_as(me).get("/api/account/export.xlsx")

    assert r.status_code == 200, r.text
    rows = [[c.value for c in row] for row in load_workbook(BytesIO(r.content))["Shared with me"].iter_rows()]
    assert rows[0] == ["Cohort", "Year", "Owner name", "Owner email", "My role", "Joined"]
    assert rows[1][:4] == ["Shared Cohort", None, "Ana Dueña", "owner@test.cl"]
