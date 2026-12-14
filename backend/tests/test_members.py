"""Member management, leaving and ownership transfer (spec: "Members", "Roles").

Owner manages members; editors and viewers get 403 on management; strangers get 404;
the owner row can't be changed or removed (409), only transferred. Needs TEST_DATABASE_URL.
"""
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from app.models.cohort import Cohort
from app.models.membership import CohortMember


@pytest.fixture
async def world(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher(email="owner@test.cl", school="Colegio Owner")
    editor = await make_teacher(email="editor@test.cl", school="Colegio Editor")
    viewer = await make_teacher(email="viewer@test.cl", school="Colegio Viewer")
    stranger = await make_teacher(email="stranger@test.cl", school="Colegio Extraño")

    cohort = await make_cohort(owner, name="3B")
    await add_member(cohort, editor, "editor")
    await add_member(cohort, viewer, "viewer")
    return SimpleNamespace(owner=owner, editor=editor, viewer=viewer, stranger=stranger, cohort=cohort)


# Reads go to the database. Column selects and populate_existing avoid expire_all(), which would
# also expire the fixture objects and turn their next attribute access into an async lazy load.
async def _roles(db, cohort_id: str) -> dict[str, str]:
    rows = (await db.execute(
        select(CohortMember.teacher_id, CohortMember.role).where(CohortMember.cohort_id == cohort_id)
    )).all()
    return {teacher_id: role for teacher_id, role in rows}


async def _cohort_teacher_id(db, cohort_id: str) -> str:
    return (await db.get(Cohort, cohort_id, populate_existing=True)).teacher_id


def _members_url(w) -> str:
    return f"/api/cohorts/{w.cohort.id}/members"


# --- listing ----------------------------------------------------------------

async def test_owner_lists_members_owner_first_with_email_and_school(world, client_as):
    resp = await client_as(world.owner).get(_members_url(world))

    assert resp.status_code == 200
    body = resp.json()
    assert [m["role"] for m in body] == ["owner", "editor", "viewer"]
    assert body[0] == {
        "teacher_id": world.owner.id,
        "email": "owner@test.cl",
        "display_name": None,
        "school_name": "Colegio Owner",
        "role": "owner",
        "joined_at": body[0]["joined_at"],
    }
    assert body[0]["joined_at"] is not None
    assert {m["email"] for m in body} == {"owner@test.cl", "editor@test.cl", "viewer@test.cl"}


@pytest.mark.parametrize("actor", ["editor", "viewer"])
async def test_any_member_can_see_the_member_list(world, client_as, actor):
    resp = await client_as(getattr(world, actor)).get(_members_url(world))

    assert resp.status_code == 200
    assert len(resp.json()) == 3


async def test_stranger_cannot_see_member_list(world, client_as):
    resp = await client_as(world.stranger).get(_members_url(world))

    assert resp.status_code == 404


# --- changing roles -----------------------------------------------------------

async def test_owner_changes_editor_to_viewer(world, client_as, db):
    resp = await client_as(world.owner).patch(
        f"{_members_url(world)}/{world.editor.id}", json={"role": "viewer"}
    )

    assert resp.status_code == 200
    assert resp.json()["role"] == "viewer"
    assert resp.json()["teacher_id"] == world.editor.id
    assert (await _roles(db, world.cohort.id))[world.editor.id] == "viewer"


async def test_owner_changes_viewer_to_editor(world, client_as, db):
    resp = await client_as(world.owner).patch(
        f"{_members_url(world)}/{world.viewer.id}", json={"role": "editor"}
    )

    assert resp.status_code == 200
    assert (await _roles(db, world.cohort.id))[world.viewer.id] == "editor"


@pytest.mark.parametrize("actor", ["editor", "viewer"])
async def test_non_owner_cannot_change_roles(world, client_as, db, actor):
    resp = await client_as(getattr(world, actor)).patch(
        f"{_members_url(world)}/{world.viewer.id}", json={"role": "editor"}
    )

    assert resp.status_code == 403
    assert (await _roles(db, world.cohort.id))[world.viewer.id] == "viewer"


async def test_stranger_cannot_change_roles(world, client_as):
    resp = await client_as(world.stranger).patch(
        f"{_members_url(world)}/{world.viewer.id}", json={"role": "editor"}
    )

    assert resp.status_code == 404


async def test_cannot_change_the_owner_role(world, client_as, db):
    resp = await client_as(world.owner).patch(
        f"{_members_url(world)}/{world.owner.id}", json={"role": "viewer"}
    )

    assert resp.status_code == 409
    assert (await _roles(db, world.cohort.id))[world.owner.id] == "owner"


async def test_patch_to_owner_role_is_rejected(world, client_as, db):
    resp = await client_as(world.owner).patch(
        f"{_members_url(world)}/{world.editor.id}", json={"role": "owner"}
    )

    assert resp.status_code == 422
    assert (await _roles(db, world.cohort.id))[world.editor.id] == "editor"


async def test_patch_non_member_is_404(world, client_as, make_teacher):
    outsider = await make_teacher(email="outsider@test.cl")

    resp = await client_as(world.owner).patch(
        f"{_members_url(world)}/{outsider.id}", json={"role": "editor"}
    )

    assert resp.status_code == 404


# --- removing members -----------------------------------------------------------

async def test_owner_removes_editor(world, client_as, db):
    resp = await client_as(world.owner).delete(f"{_members_url(world)}/{world.editor.id}")

    assert resp.status_code == 204
    assert world.editor.id not in await _roles(db, world.cohort.id)


@pytest.mark.parametrize("actor", ["editor", "viewer"])
async def test_non_owner_cannot_remove_members(world, client_as, db, actor):
    resp = await client_as(getattr(world, actor)).delete(f"{_members_url(world)}/{world.viewer.id}")

    assert resp.status_code == 403
    assert world.viewer.id in await _roles(db, world.cohort.id)


async def test_stranger_cannot_remove_members(world, client_as):
    resp = await client_as(world.stranger).delete(f"{_members_url(world)}/{world.viewer.id}")

    assert resp.status_code == 404


async def test_cannot_remove_the_owner_by_id(world, client_as, db):
    resp = await client_as(world.owner).delete(f"{_members_url(world)}/{world.owner.id}")

    assert resp.status_code == 409
    assert (await _roles(db, world.cohort.id))[world.owner.id] == "owner"


async def test_remove_non_member_is_404(world, client_as, make_teacher):
    outsider = await make_teacher(email="outsider@test.cl")

    resp = await client_as(world.owner).delete(f"{_members_url(world)}/{outsider.id}")

    assert resp.status_code == 404


# --- leaving -------------------------------------------------------------------

@pytest.mark.parametrize("actor", ["editor", "viewer"])
async def test_editor_and_viewer_can_leave(world, client_as, db, actor):
    leaving = getattr(world, actor)

    resp = await client_as(leaving).delete(f"{_members_url(world)}/me")

    assert resp.status_code == 204
    assert leaving.id not in await _roles(db, world.cohort.id)
    # Leaving doesn't touch the cohort itself.
    assert (await client_as(world.owner).get(_members_url(world))).json()[0]["role"] == "owner"


async def test_owner_cannot_leave(world, client_as, db):
    resp = await client_as(world.owner).delete(f"{_members_url(world)}/me")

    assert resp.status_code == 409
    assert (await _roles(db, world.cohort.id))[world.owner.id] == "owner"


async def test_stranger_leave_is_404(world, client_as):
    resp = await client_as(world.stranger).delete(f"{_members_url(world)}/me")

    assert resp.status_code == 404


async def test_leave_route_is_not_treated_as_a_teacher_id(world, client_as, db):
    # "me" must hit the leave route, not DELETE /members/{teacher_id} with teacher_id "me".
    resp = await client_as(world.viewer).delete(f"{_members_url(world)}/me")

    assert resp.status_code == 204
    assert world.viewer.id not in await _roles(db, world.cohort.id)


# --- transfer --------------------------------------------------------------------

async def test_transfer_swaps_roles_and_updates_cohort_teacher(world, client_as, db):
    resp = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/transfer", json={"teacher_id": world.editor.id}
    )

    assert resp.status_code == 204
    roles = await _roles(db, world.cohort.id)
    assert roles[world.editor.id] == "owner"
    assert roles[world.owner.id] == "editor"
    assert roles[world.viewer.id] == "viewer"
    assert sum(1 for r in roles.values() if r == "owner") == 1
    assert await _cohort_teacher_id(db, world.cohort.id) == world.editor.id


async def test_transfer_to_viewer_is_allowed(world, client_as, db):
    resp = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/transfer", json={"teacher_id": world.viewer.id}
    )

    assert resp.status_code == 204
    assert (await _roles(db, world.cohort.id))[world.viewer.id] == "owner"
    assert await _cohort_teacher_id(db, world.cohort.id) == world.viewer.id


async def test_old_owner_loses_owner_powers_after_transfer(world, client_as):
    await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/transfer", json={"teacher_id": world.editor.id}
    )

    resp = await client_as(world.owner).delete(f"{_members_url(world)}/{world.viewer.id}")

    assert resp.status_code == 403


async def test_transfer_to_non_member_is_404(world, client_as, make_teacher, db):
    outsider = await make_teacher(email="outsider@test.cl")

    resp = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/transfer", json={"teacher_id": outsider.id}
    )

    assert resp.status_code == 404
    assert (await _roles(db, world.cohort.id))[world.owner.id] == "owner"
    assert await _cohort_teacher_id(db, world.cohort.id) == world.owner.id


async def test_transfer_to_self_is_409(world, client_as, db):
    resp = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/transfer", json={"teacher_id": world.owner.id}
    )

    assert resp.status_code == 409
    assert (await _roles(db, world.cohort.id))[world.owner.id] == "owner"


@pytest.mark.parametrize("actor", ["editor", "viewer"])
async def test_non_owner_cannot_transfer(world, client_as, db, actor):
    resp = await client_as(getattr(world, actor)).post(
        f"/api/cohorts/{world.cohort.id}/transfer", json={"teacher_id": world.viewer.id}
    )

    assert resp.status_code == 403
    assert (await _roles(db, world.cohort.id))[world.owner.id] == "owner"


async def test_stranger_cannot_transfer(world, client_as):
    resp = await client_as(world.stranger).post(
        f"/api/cohorts/{world.cohort.id}/transfer", json={"teacher_id": world.stranger.id}
    )

    assert resp.status_code == 404
