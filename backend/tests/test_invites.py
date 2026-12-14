"""Invite links (spec: "Invites" in the API contract).

Tokens are shown once, only their SHA-256 is stored, invites are single use, expire after
7 days, and are accepted only by the logged-in teacher whose email matches. Needs TEST_DATABASE_URL.
"""
import hashlib
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import select, text

from app.models.membership import CohortInvite, CohortMember


@pytest.fixture
async def world(db, make_teacher, make_cohort, add_member):
    owner = await make_teacher(email="owner@test.cl", school="Colegio Owner")
    editor = await make_teacher(email="editor@test.cl", school="Colegio Editor")
    viewer = await make_teacher(email="viewer@test.cl", school="Colegio Viewer")
    stranger = await make_teacher(email="stranger@test.cl", school="Colegio Extraño")
    invitee = await make_teacher(email="ana@ejemplo.cl", school="Colegio Ana")

    cohort = await make_cohort(owner, name="3B")
    await add_member(cohort, editor, "editor")
    await add_member(cohort, viewer, "viewer")
    return SimpleNamespace(
        owner=owner, editor=editor, viewer=viewer, stranger=stranger, invitee=invitee, cohort=cohort,
    )


def _token_from(invite_url: str) -> str:
    return invite_url.rsplit("/", 1)[-1]


async def _create(client, w, email="ana@ejemplo.cl", role="editor") -> dict:
    resp = await client.post(
        f"/api/cohorts/{w.cohort.id}/invites", json={"email": email, "role": role}
    )
    assert resp.status_code == 201, resp.text
    return resp.json()


# populate_existing reloads from the database without expire_all(), which would also expire
# the fixture objects (see test_members.py).
async def _invite_row(db, invite_id: str) -> CohortInvite:
    return await db.get(CohortInvite, invite_id, populate_existing=True)


async def _membership(db, cohort_id: str, teacher_id: str) -> CohortMember | None:
    return await db.get(CohortMember, (cohort_id, teacher_id), populate_existing=True)


# --- create ---------------------------------------------------------------------

async def test_create_returns_url_with_token_and_metadata(world, client_as):
    from app.routers.invites import SHARE_BASE_URL

    body = await _create(client_as(world.owner), world)

    assert set(body) == {"id", "email", "role", "created_at", "expires_at", "invite_url"}
    assert body["email"] == "ana@ejemplo.cl"
    assert body["role"] == "editor"
    token = _token_from(body["invite_url"])
    assert body["invite_url"] == f"{SHARE_BASE_URL}/invite/{token}"
    assert len(token) >= 43  # secrets.token_urlsafe(32)


async def test_database_stores_only_the_hash_of_the_token(world, client_as, db):
    body = await _create(client_as(world.owner), world)
    token = _token_from(body["invite_url"])

    row = await _invite_row(db, body["id"])
    assert row.token_hash == hashlib.sha256(token.encode()).hexdigest()

    # The raw token must not appear in any column of any invite row.
    dumped = (await db.execute(text("SELECT row_to_json(i)::text FROM cohort_invites i"))).scalars().all()
    assert dumped
    assert all(token not in text_value for text_value in dumped)


async def test_expiry_is_seven_days_out(world, client_as):
    body = await _create(client_as(world.owner), world)

    created = datetime.fromisoformat(body["created_at"])
    expires = datetime.fromisoformat(body["expires_at"])
    assert timedelta(days=6, hours=23) < expires - created <= timedelta(days=7, minutes=1)


async def test_email_is_lowercased_and_stripped(world, client_as, db):
    body = await _create(client_as(world.owner), world, email="  Ana@Ejemplo.CL ")

    assert body["email"] == "ana@ejemplo.cl"
    assert (await _invite_row(db, body["id"])).email == "ana@ejemplo.cl"


async def test_invalid_email_is_422(world, client_as):
    resp = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/invites", json={"email": "not-an-email", "role": "viewer"}
    )

    assert resp.status_code == 422


async def test_invite_role_must_be_editor_or_viewer(world, client_as):
    resp = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/invites", json={"email": "ana@ejemplo.cl", "role": "owner"}
    )

    assert resp.status_code == 422


@pytest.mark.parametrize("actor", ["editor", "viewer"])
async def test_non_owner_cannot_create_invites(world, client_as, actor):
    resp = await client_as(getattr(world, actor)).post(
        f"/api/cohorts/{world.cohort.id}/invites", json={"email": "ana@ejemplo.cl", "role": "viewer"}
    )

    assert resp.status_code == 403


async def test_stranger_cannot_create_invites(world, client_as):
    resp = await client_as(world.stranger).post(
        f"/api/cohorts/{world.cohort.id}/invites", json={"email": "ana@ejemplo.cl", "role": "viewer"}
    )

    assert resp.status_code == 404


async def test_inviting_an_existing_member_is_409(world, client_as):
    resp = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/invites", json={"email": "EDITOR@test.cl", "role": "viewer"}
    )

    assert resp.status_code == 409


async def test_inviting_the_owner_is_409(world, client_as):
    resp = await client_as(world.owner).post(
        f"/api/cohorts/{world.cohort.id}/invites", json={"email": "owner@test.cl", "role": "editor"}
    )

    assert resp.status_code == 409


async def test_reinviting_same_email_revokes_the_earlier_invite(world, client_as, db):
    owner = client_as(world.owner)
    first = await _create(owner, world, role="viewer")
    second = await _create(owner, world, role="editor")

    assert first["id"] != second["id"]
    old = await _invite_row(db, first["id"])
    assert old.revoked_at is not None

    listed = (await owner.get(f"/api/cohorts/{world.cohort.id}/invites")).json()
    assert [i["id"] for i in listed] == [second["id"]]

    old_token = _token_from(first["invite_url"])
    assert (await client_as(world.invitee).get(f"/api/invites/by-token/{old_token}")).json()["status"] == "revoked"


# --- listing ----------------------------------------------------------------------

async def test_owner_lists_pending_invites(world, client_as):
    owner = client_as(world.owner)
    created = await _create(owner, world)

    resp = await owner.get(f"/api/cohorts/{world.cohort.id}/invites")

    assert resp.status_code == 200
    assert resp.json() == [{
        "id": created["id"],
        "email": "ana@ejemplo.cl",
        "role": "editor",
        "created_at": created["created_at"],
        "expires_at": created["expires_at"],
    }]


async def test_list_hides_accepted_revoked_and_expired(world, client_as, db):
    owner = client_as(world.owner)
    accepted = await _create(owner, world, email="ana@ejemplo.cl")
    revoked = await _create(owner, world, email="beto@ejemplo.cl")
    expired = await _create(owner, world, email="carla@ejemplo.cl")
    pending = await _create(owner, world, email="dani@ejemplo.cl")

    for invite_id, values in [
        (accepted["id"], {"accepted_at": datetime.now(timezone.utc), "accepted_by": world.invitee.id}),
        (revoked["id"], {"revoked_at": datetime.now(timezone.utc)}),
        (expired["id"], {"expires_at": datetime.now(timezone.utc) - timedelta(minutes=1)}),
    ]:
        row = await _invite_row(db, invite_id)
        for key, value in values.items():
            setattr(row, key, value)
    await db.commit()

    listed = (await owner.get(f"/api/cohorts/{world.cohort.id}/invites")).json()
    assert [i["id"] for i in listed] == [pending["id"]]


@pytest.mark.parametrize("actor", ["editor", "viewer"])
async def test_non_owner_cannot_list_invites(world, client_as, actor):
    resp = await client_as(getattr(world, actor)).get(f"/api/cohorts/{world.cohort.id}/invites")

    assert resp.status_code == 403


# --- preview ------------------------------------------------------------------------

async def test_preview_matching_email(world, client_as):
    created = await _create(client_as(world.owner), world)
    token = _token_from(created["invite_url"])

    resp = await client_as(world.invitee).get(f"/api/invites/by-token/{token}")

    assert resp.status_code == 200
    body = resp.json()
    assert body["cohort_id"] == world.cohort.id
    assert body["cohort_name"] == "3B"
    assert body["inviter_email"] == "owner@test.cl"
    assert body["inviter_school"] == "Colegio Owner"
    assert body["role"] == "editor"
    assert body["email_matches"] is True
    assert body["email_hint"] == "a***@ejemplo.cl"
    assert body["status"] == "pending"


async def test_preview_for_other_account_shows_no_match(world, client_as):
    created = await _create(client_as(world.owner), world)
    token = _token_from(created["invite_url"])

    resp = await client_as(world.stranger).get(f"/api/invites/by-token/{token}")

    assert resp.status_code == 200
    assert resp.json()["email_matches"] is False
    assert resp.json()["email_hint"] == "a***@ejemplo.cl"


async def test_preview_email_match_is_case_insensitive(world, client_as, make_teacher):
    upper = await make_teacher(email="ANA@Ejemplo.CL")
    created = await _create(client_as(world.owner), world)

    resp = await client_as(upper).get(f"/api/invites/by-token/{_token_from(created['invite_url'])}")

    assert resp.json()["email_matches"] is True


async def test_preview_unknown_token_is_404(world, client_as):
    resp = await client_as(world.invitee).get("/api/invites/by-token/not-a-real-token")

    assert resp.status_code == 404


async def test_preview_requires_login(world, client_as):
    created = await _create(client_as(world.owner), world)
    anonymous = client_as(world.invitee)
    del anonymous.headers["X-Test-Teacher-Id"]

    resp = await anonymous.get(f"/api/invites/by-token/{_token_from(created['invite_url'])}")

    assert resp.status_code == 401


# --- accept -------------------------------------------------------------------------

async def test_accept_with_matching_email_creates_membership(world, client_as, db):
    created = await _create(client_as(world.owner), world, role="viewer")
    token = _token_from(created["invite_url"])

    resp = await client_as(world.invitee).post(f"/api/invites/by-token/{token}/accept")

    assert resp.status_code == 200
    assert resp.json() == {"cohort_id": world.cohort.id, "role": "viewer"}
    membership = await _membership(db, world.cohort.id, world.invitee.id)
    assert membership is not None and membership.role == "viewer"
    row = await _invite_row(db, created["id"])
    assert row.accepted_at is not None
    assert row.accepted_by == world.invitee.id


async def test_accepted_invite_leaves_the_pending_list(world, client_as):
    owner = client_as(world.owner)
    created = await _create(owner, world)

    await client_as(world.invitee).post(f"/api/invites/by-token/{_token_from(created['invite_url'])}/accept")

    assert (await owner.get(f"/api/cohorts/{world.cohort.id}/invites")).json() == []


async def test_accept_with_wrong_email_is_403_and_creates_no_membership(world, client_as, db):
    created = await _create(client_as(world.owner), world)
    token = _token_from(created["invite_url"])

    resp = await client_as(world.stranger).post(f"/api/invites/by-token/{token}/accept")

    assert resp.status_code == 403
    assert await _membership(db, world.cohort.id, world.stranger.id) is None
    row = await _invite_row(db, created["id"])
    assert row.accepted_at is None

    # The right account can still accept afterwards.
    assert (await client_as(world.invitee).post(f"/api/invites/by-token/{token}/accept")).status_code == 200


async def test_accept_email_match_is_case_insensitive(world, client_as, make_teacher, db):
    upper = await make_teacher(email="ANA@EJEMPLO.cl")
    created = await _create(client_as(world.owner), world)

    resp = await client_as(upper).post(f"/api/invites/by-token/{_token_from(created['invite_url'])}/accept")

    assert resp.status_code == 200
    assert await _membership(db, world.cohort.id, upper.id) is not None


async def test_accept_twice_is_410_the_second_time(world, client_as, db):
    created = await _create(client_as(world.owner), world)
    token = _token_from(created["invite_url"])
    invitee = client_as(world.invitee)

    assert (await invitee.post(f"/api/invites/by-token/{token}/accept")).status_code == 200
    resp = await invitee.post(f"/api/invites/by-token/{token}/accept")

    assert resp.status_code == 410


async def test_accept_expired_is_410(world, client_as, db):
    created = await _create(client_as(world.owner), world)
    row = await _invite_row(db, created["id"])
    row.expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
    await db.commit()

    token = _token_from(created["invite_url"])
    preview = await client_as(world.invitee).get(f"/api/invites/by-token/{token}")
    resp = await client_as(world.invitee).post(f"/api/invites/by-token/{token}/accept")

    assert preview.json()["status"] == "expired"
    assert resp.status_code == 410
    assert await _membership(db, world.cohort.id, world.invitee.id) is None


async def test_accept_revoked_is_410(world, client_as, db):
    owner = client_as(world.owner)
    created = await _create(owner, world)
    assert (await owner.delete(f"/api/invites/{created['id']}")).status_code == 204

    resp = await client_as(world.invitee).post(f"/api/invites/by-token/{_token_from(created['invite_url'])}/accept")

    assert resp.status_code == 410
    assert await _membership(db, world.cohort.id, world.invitee.id) is None


async def test_accept_when_already_member_keeps_existing_role(world, client_as, db, add_member):
    # Invite a viewer-to-be, then make them an editor directly before they accept.
    created = await _create(client_as(world.owner), world, email="ana@ejemplo.cl", role="viewer")
    await add_member(world.cohort, world.invitee, "editor")

    resp = await client_as(world.invitee).post(f"/api/invites/by-token/{_token_from(created['invite_url'])}/accept")

    assert resp.status_code == 200
    assert resp.json() == {"cohort_id": world.cohort.id, "role": "editor"}
    assert (await _membership(db, world.cohort.id, world.invitee.id)).role == "editor"
    assert (await _invite_row(db, created["id"])).accepted_at is not None


# --- renew ----------------------------------------------------------------------------

async def test_renew_invalidates_old_token_and_new_token_works(world, client_as, db):
    owner = client_as(world.owner)
    created = await _create(owner, world)
    old_token = _token_from(created["invite_url"])

    resp = await owner.post(f"/api/invites/{created['id']}/renew")

    assert resp.status_code == 201
    body = resp.json()
    assert body["id"] == created["id"]
    assert set(body) == {"id", "email", "role", "created_at", "expires_at", "invite_url"}
    new_token = _token_from(body["invite_url"])
    assert new_token != old_token

    assert (await client_as(world.invitee).get(f"/api/invites/by-token/{old_token}")).status_code == 404
    preview = await client_as(world.invitee).get(f"/api/invites/by-token/{new_token}")
    assert preview.status_code == 200 and preview.json()["status"] == "pending"

    row = await _invite_row(db, created["id"])
    assert row.token_hash == hashlib.sha256(new_token.encode()).hexdigest()
    expires = datetime.fromisoformat(body["expires_at"])
    assert expires > datetime.now(timezone.utc) + timedelta(days=6, hours=23)

    assert (await client_as(world.invitee).post(f"/api/invites/by-token/{new_token}/accept")).status_code == 200


async def test_renew_by_editor_is_403(world, client_as):
    created = await _create(client_as(world.owner), world)

    resp = await client_as(world.editor).post(f"/api/invites/{created['id']}/renew")

    assert resp.status_code == 403


async def test_renew_by_stranger_is_404(world, client_as):
    created = await _create(client_as(world.owner), world)

    resp = await client_as(world.stranger).post(f"/api/invites/{created['id']}/renew")

    assert resp.status_code == 404


async def test_renew_missing_or_revoked_invite_is_404(world, client_as):
    owner = client_as(world.owner)
    created = await _create(owner, world)
    await owner.delete(f"/api/invites/{created['id']}")

    assert (await owner.post(f"/api/invites/{created['id']}/renew")).status_code == 404
    assert (await owner.post("/api/invites/does-not-exist/renew")).status_code == 404


# --- revoke ---------------------------------------------------------------------------

async def test_owner_revokes_invite(world, client_as, db):
    owner = client_as(world.owner)
    created = await _create(owner, world)

    resp = await owner.delete(f"/api/invites/{created['id']}")

    assert resp.status_code == 204
    assert (await _invite_row(db, created["id"])).revoked_at is not None
    assert (await owner.get(f"/api/cohorts/{world.cohort.id}/invites")).json() == []


async def test_revoke_by_editor_is_403(world, client_as, db):
    created = await _create(client_as(world.owner), world)

    resp = await client_as(world.editor).delete(f"/api/invites/{created['id']}")

    assert resp.status_code == 403
    assert (await _invite_row(db, created["id"])).revoked_at is None


async def test_revoke_by_stranger_is_404(world, client_as):
    created = await _create(client_as(world.owner), world)

    resp = await client_as(world.stranger).delete(f"/api/invites/{created['id']}")

    assert resp.status_code == 404


async def test_revoke_missing_invite_is_404(world, client_as):
    resp = await client_as(world.owner).delete("/api/invites/does-not-exist")

    assert resp.status_code == 404


# --- rate limit -------------------------------------------------------------------------

async def test_invite_creation_is_rate_limited_per_teacher(world, client_as):
    owner = client_as(world.owner)
    for i in range(30):
        resp = await owner.post(
            f"/api/cohorts/{world.cohort.id}/invites",
            json={"email": f"guest{i}@ejemplo.cl", "role": "viewer"},
        )
        assert resp.status_code == 201, resp.text

    resp = await owner.post(
        f"/api/cohorts/{world.cohort.id}/invites", json={"email": "one-more@ejemplo.cl", "role": "viewer"}
    )

    assert resp.status_code == 429
