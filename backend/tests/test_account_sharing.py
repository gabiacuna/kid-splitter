"""Account summary, deletion transfer and export with shared cohorts.
Supabase is mocked. Needs TEST_DATABASE_URL.
"""
from io import BytesIO

import httpx
import pytest
from openpyxl import load_workbook
from sqlalchemy import func, select

from app.routers import account

REAL_ASYNC_CLIENT = httpx.AsyncClient


class _SupabaseAdmin(REAL_ASYNC_CLIENT):
    """Records the admin delete of the login; every other request goes to the real client."""
    deleted: list[str] = []

    async def delete(self, url, **kwargs):
        if "/auth/v1/admin/users/" in url:
            _SupabaseAdmin.deleted.append(url)
            return httpx.Response(204)
        return await super().delete(url, **kwargs)


async def _fake_post(path, payload, params=None):
    assert path.startswith("/auth/v1/token")
    return 200, {"access_token": "tok", "refresh_token": "ref", "user": {"id": "supabase-user"}}


@pytest.fixture
def supabase(monkeypatch):
    monkeypatch.setattr(account, "SUPABASE_SECRET_KEY", "service-secret")
    monkeypatch.setattr(account, "_supabase_post", _fake_post)
    monkeypatch.setattr(account.httpx, "AsyncClient", _SupabaseAdmin)
    _SupabaseAdmin.deleted = []
    return _SupabaseAdmin


async def _student(db, cohort, first, last="Test"):
    from app.models.student import Student
    db.add(Student(cohort_id=cohort.id, first_name=first, last_name=last, tags=[]))
    await db.commit()


async def _solution(db, cohort, shared=False):
    from app.models.solution import Solution
    db.add(Solution(cohort_id=cohort.id, label="soft_priority", share_enabled=shared,
                    share_token=f"tok-{cohort.id}-{shared}" if shared else None))
    await db.commit()


async def _rows(db, query):
    """Column selects always go to the database, so the result is never stale."""
    result = (await db.execute(query)).all()
    return [r[0] if len(r) == 1 else tuple(r) for r in result]


async def test_summary_counts_only_cohorts_that_will_be_deleted(
    db, make_teacher, make_cohort, add_member, client_as,
):
    from app.models.membership import CohortMember

    owner = await make_teacher()
    editor = await make_teacher(email="ed@test.cl")
    viewer = await make_teacher(email="vi@test.cl")
    other = await make_teacher(email="other@test.cl")

    keep = await make_cohort(owner, name="Transferred")   # has an editor: transfers
    await add_member(keep, editor, "editor")
    await add_member(keep, viewer, "viewer")
    await _student(db, keep, "Ana")
    await _solution(db, keep, shared=True)

    gone = await make_cohort(owner, name="Deleted")       # viewer only: deleted
    await add_member(gone, viewer, "viewer")
    await _student(db, gone, "Bruno")
    await _student(db, gone, "Carla")
    await _solution(db, gone)
    await _solution(db, gone, shared=True)

    theirs = await make_cohort(other, name="Theirs")      # owner is me as viewer
    await add_member(theirs, owner, "viewer")

    r = await client_as(owner).get("/api/account/summary")
    assert r.status_code == 200
    body = r.json()
    assert body["cohorts"] == 1
    assert body["students"] == 2
    assert body["solutions"] == 2
    assert body["share_links"] == 1
    assert body["shared_memberships"] == 1
    # Both cohorts are created within the same instant, so compare without relying on order.
    assert sorted(body["cohort_plan"], key=lambda p: p["name"], reverse=True) == [
        {"cohort_id": keep.id, "name": "Transferred", "outcome": "transfer", "transfer_to_email": "ed@test.cl",
         "transfer_to_display_name": None},
        {"cohort_id": gone.id, "name": "Deleted", "outcome": "delete", "transfer_to_email": None,
         "transfer_to_display_name": None},
    ]


async def test_summary_transfers_to_oldest_editor(db, make_teacher, make_cohort, add_member, client_as):
    owner = await make_teacher()
    first = await make_teacher(email="first@test.cl")
    second = await make_teacher(email="second@test.cl")
    cohort = await make_cohort(owner, name="3B")
    await add_member(cohort, second, "editor")  # added first, so the oldest editor
    await add_member(cohort, first, "editor")

    body = (await client_as(owner).get("/api/account/summary")).json()
    # second was added first, so second is the oldest editor
    assert body["cohort_plan"][0]["transfer_to_email"] == "second@test.cl"
    assert body["cohorts"] == 0 and body["students"] == 0


async def test_delete_transfers_shared_cohorts_and_deletes_the_rest(
    db, make_teacher, make_cohort, add_member, client_as, supabase,
):
    from app.models.cohort import Cohort
    from app.models.membership import CohortMember
    from app.models.teacher import Teacher

    owner = await make_teacher(email="owner@test.cl")
    editor = await make_teacher(email="editor@test.cl")
    viewer = await make_teacher(email="viewer@test.cl")
    keep = await make_cohort(owner, name="Transferred")
    await add_member(keep, editor, "editor")
    await add_member(keep, viewer, "viewer")
    gone = await make_cohort(owner, name="Deleted")
    await add_member(gone, viewer, "viewer")
    await _student(db, gone, "Dani")

    r = await client_as(owner).post("/api/account/delete", json={"password": "pw"})
    assert r.status_code == 204
    assert len(supabase.deleted) == 1

    kept = await _rows(db, select(Cohort.teacher_id).where(Cohort.id == keep.id))
    assert kept == [editor.id]
    members = dict(await _rows(db, select(CohortMember.teacher_id, CohortMember.role).where(CohortMember.cohort_id == keep.id)))
    assert members == {editor.id: "owner", viewer.id: "viewer"}

    assert await _rows(db, select(Cohort.id).where(Cohort.id == gone.id)) == []
    assert await _rows(db, select(Teacher.id).where(Teacher.id == owner.id)) == []


async def test_export_requires_editor_for_each_requested_cohort(
    db, make_teacher, make_cohort, add_member, client_as,
):
    me = await make_teacher(email="me@test.cl")
    owner = await make_teacher(email="owner@test.cl")
    editable = await make_cohort(owner, name="Editable")
    await add_member(editable, me, "editor")
    viewable = await make_cohort(owner, name="Viewable")
    await add_member(viewable, me, "viewer")
    secret = await make_cohort(owner, name="Secret")
    await _student(db, editable, "Ana", "Toro")
    await _student(db, viewable, "Pedro", "Viewer")
    await _student(db, secret, "Hidden", "Kid")
    client = client_as(me)

    url = "/api/account/export.xlsx"
    assert (await client.get(url, params=[("cohort_id", editable.id), ("cohort_id", viewable.id)])).status_code == 403
    assert (await client.get(url, params=[("cohort_id", editable.id), ("cohort_id", secret.id)])).status_code == 404
    assert (await client.get(url, params=[("cohort_id", viewable.id)])).status_code == 403

    ok = await client.get(url, params=[("cohort_id", editable.id)])
    assert ok.status_code == 200
    wb = load_workbook(BytesIO(ok.content))
    assert "Editable" in wb.sheetnames
    values = [c.value for row in wb["Editable"].iter_rows() for c in row]
    assert "Ana" in values and "Toro" in values


async def test_export_without_ids_uses_owned_cohorts_and_shared_sheet_has_no_students(
    db, make_teacher, make_cohort, add_member, client_as,
):
    me = await make_teacher(email="me@test.cl")
    owner = await make_teacher(email="owner@test.cl")
    mine = await make_cohort(me, name="Mine")
    await _student(db, mine, "Sofia", "Arce")
    shared = await make_cohort(owner, name="Shared Cohort")
    await add_member(shared, me, "editor")
    await _student(db, shared, "Ana", "Toro")

    r = await client_as(me).get("/api/account/export.xlsx")
    assert r.status_code == 200
    wb = load_workbook(BytesIO(r.content))
    assert wb.sheetnames[0] == "Summary"
    assert "Mine" in wb.sheetnames
    assert "Shared Cohort" not in wb.sheetnames

    assert "Shared with me" in wb.sheetnames
    shared_values = [c.value for row in wb["Shared with me"].iter_rows() for c in row]
    assert "Shared Cohort" in shared_values and "owner@test.cl" in shared_values and "editor" in shared_values
    assert "Ana" not in shared_values and "Toro" not in shared_values
