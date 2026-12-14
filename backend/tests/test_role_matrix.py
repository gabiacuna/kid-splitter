"""Role matrix for cohort access (spec: "Roles" table, "Share links").

Every (endpoint, actor) pair gets its own test with a fresh world: allowed mutations
(DELETE student, DELETE solution...) would otherwise change what the next actor sees.
DELETE /cohorts/{id} is kept out of the matrix and tested on its own below.
Needs TEST_DATABASE_URL.
"""
import re
from types import SimpleNamespace

import pytest
from sqlalchemy import select

ROLES = ["stranger", "viewer", "commenter", "editor", "owner"]
RANK = {"viewer": 1, "commenter": 2, "editor": 3, "owner": 4}
CSV = "Nombre,Apellido\nCarla,Muñoz\n".encode()

# (name, method, path template, min role, request kwargs from the world, or None)
ENDPOINTS = [
    # viewer and up
    ("cohort.get", "GET", "/api/cohorts/{cohort_id}", "viewer", None),
    ("students.list", "GET", "/api/cohorts/{cohort_id}/students", "viewer", None),
    ("constraints.list", "GET", "/api/cohorts/{cohort_id}/constraints", "viewer", None),
    ("constraints.validate", "GET", "/api/cohorts/{cohort_id}/constraints/validate", "viewer", None),
    ("solutions.list", "GET", "/api/cohorts/{cohort_id}/solutions", "viewer", None),
    ("solution.get", "GET", "/api/solutions/{solution_id}", "viewer", None),
    ("comments.list", "GET", "/api/cohorts/{cohort_id}/comments", "viewer", None),
    ("comments.summary", "GET", "/api/cohorts/{cohort_id}/comments/summary", "viewer", None),
    ("comments.read", "POST", "/api/cohorts/{cohort_id}/comments/read", "viewer", None),
    # commenter and up
    ("comment.create", "POST", "/api/cohorts/{cohort_id}/comments", "commenter",
     lambda w: {"json": {"target_type": "cohort", "body": "Hola, equipo"}}),
    # editor and up
    ("students.create", "POST", "/api/cohorts/{cohort_id}/students", "editor",
     lambda w: {"json": {"first_name": "Caro", "last_name": "Lee"}}),
    ("students.import", "POST", "/api/cohorts/{cohort_id}/students/import", "editor",
     lambda w: {"files": {"file": ("alumnos.csv", CSV, "text/csv")}}),
    ("students.rematch", "POST", "/api/cohorts/{cohort_id}/students/import/rematch", "editor",
     lambda w: {"json": {"name": "Ana Pérez", "self_row_index": 1,
                         "rows": [{"row_index": 1, "first_name": "Ana", "last_name": "Pérez", "importable": True}]}}),
    ("students.confirm", "POST", "/api/cohorts/{cohort_id}/students/import/confirm", "editor",
     lambda w: {"json": {"students": []}}),
    ("student.update", "PUT", "/api/students/{student_id}", "editor",
     lambda w: {"json": {"tags": ["esl"]}}),
    ("student.delete", "DELETE", "/api/students/{student_id}", "editor", None),
    ("constraint.binary.create", "POST", "/api/cohorts/{cohort_id}/constraints/binary", "editor",
     lambda w: {"json": {"student_a_id": w.s1.id, "student_b_id": w.s2.id, "type": "separate"}}),
    ("constraint.unary.create", "POST", "/api/cohorts/{cohort_id}/constraints/unary", "editor",
     lambda w: {"json": {"student_id": w.s2.id, "type": "small_class"}}),
    ("constraint.binary.update", "PUT", "/api/constraints/binary/{binary_id}", "editor",
     lambda w: {"json": {"weight": 2.0}}),
    ("constraint.unary.update", "PUT", "/api/constraints/unary/{unary_id}", "editor",
     lambda w: {"json": {"weight": 2.0}}),
    ("constraint.binary.delete", "DELETE", "/api/constraints/binary/{binary_id}", "editor", None),
    ("constraint.unary.delete", "DELETE", "/api/constraints/unary/{unary_id}", "editor", None),
    # 2 students and num_classes=2 is rejected (422) before the solver runs.
    ("cohort.solve", "POST", "/api/cohorts/{cohort_id}/solve", "editor",
     lambda w: {"json": {"num_classes": 2}}),
    ("solution.delete", "DELETE", "/api/solutions/{solution_id}", "editor", None),
    ("solution.export", "GET", "/api/solutions/{solution_id}/export.xlsx", "editor", None),
    # owner only
    ("cohort.update", "PUT", "/api/cohorts/{cohort_id}", "owner",
     lambda w: {"json": {"name": "3B renamed"}}),
    ("solution.share", "POST", "/api/solutions/{solution_id}/share", "owner", None),
    ("solution.unshare", "DELETE", "/api/solutions/{solution_id}/share", "owner", None),
    ("cohort.share_links", "GET", "/api/cohorts/{cohort_id}/share-links", "owner", None),
]

MATRIX = [
    pytest.param(endpoint, actor, id=f"{endpoint[0]}-{actor}")
    for endpoint in ENDPOINTS
    for actor in ROLES
]


@pytest.fixture
async def world(db, make_teacher, make_cohort, add_member):
    """Cohort C: owner, editor, commenter, viewer as members, two students, a binary and a unary
    constraint, one solution. A stranger owns a cohort of their own."""
    from app.models.constraint import BinaryConstraint, UnaryConstraint
    from app.models.solution import ClassAssignment, Solution
    from app.models.student import Student

    owner = await make_teacher(school="Colegio Owner")
    editor = await make_teacher(school="Colegio Editor")
    commenter = await make_teacher(school="Colegio Comenta")
    viewer = await make_teacher(school="Colegio Viewer")
    stranger = await make_teacher(school="Colegio Extraño")

    cohort = await make_cohort(owner, name="3B")
    await add_member(cohort, editor, "editor")
    await add_member(cohort, commenter, "commenter")
    await add_member(cohort, viewer, "viewer")
    stranger_cohort = await make_cohort(stranger, name="Stranger 1A")

    s1 = Student(cohort_id=cohort.id, first_name="Ana", last_name="Pérez", tags=[], import_source="manual")
    s2 = Student(cohort_id=cohort.id, first_name="Beto", last_name="Soto", tags=[], import_source="manual")
    db.add_all([s1, s2])
    await db.commit()

    binary = BinaryConstraint(
        cohort_id=cohort.id, student_a_id=s1.id, student_b_id=s2.id,
        type="together", is_hard=False, weight=1.0,
    )
    unary = UnaryConstraint(
        cohort_id=cohort.id, student_id=s1.id, type="small_class", is_hard=False, weight=1.0,
    )
    solution = Solution(
        cohort_id=cohort.id, label="A", score=100.0, hard_violations=0, soft_violations=0,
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
        s1=s1, s2=s2, binary=binary, unary=unary, solution=solution,
        ids={
            "cohort_id": cohort.id,
            "student_id": s1.id,
            "binary_id": binary.id,
            "unary_id": unary.id,
            "solution_id": solution.id,
        },
    )


def test_matrix_endpoints_are_registered():
    from app.main import app

    # app.routes holds included routers as wrappers, so read the flattened paths from OpenAPI.
    # Parameter names are ignored: the constraint routes are {constraint_id}, the matrix says {binary_id}.
    def shape(path: str) -> str:
        return re.sub(r"\{\w+\}", "{}", path)

    spec = app.openapi()
    registered = {(method.upper(), shape(path)) for path, ops in spec["paths"].items() for method in ops}
    missing = [
        f"{method} {path}" for _, method, path, _, _ in ENDPOINTS
        if (method, shape(path)) not in registered
    ]
    assert missing == []


@pytest.mark.parametrize("endpoint, actor", MATRIX)
async def test_role_matrix(world, client_as, endpoint, actor):
    _, method, template, min_role, kwargs_fn = endpoint
    path = template.format(**world.ids)
    kwargs = kwargs_fn(world) if kwargs_fn else {}

    resp = await client_as(getattr(world, actor)).request(method, path, **kwargs)

    if actor == "stranger":
        assert resp.status_code == 404, resp.text
    elif RANK[actor] < RANK[min_role]:
        assert resp.status_code == 403, resp.text
    else:
        assert resp.status_code not in (403, 404), resp.text


@pytest.mark.parametrize(
    "actor, expected_status",
    [("stranger", 404), ("viewer", 403), ("commenter", 403), ("editor", 403), ("owner", 204)],
)
async def test_delete_cohort_is_owner_only(world, client_as, db, actor, expected_status):
    from app.models.cohort import Cohort

    resp = await client_as(getattr(world, actor)).delete(f"/api/cohorts/{world.cohort.id}")

    assert resp.status_code == expected_status, resp.text
    still_there = await db.scalar(select(Cohort.id).where(Cohort.id == world.cohort.id))
    assert (still_there is None) == (expected_status == 204)


@pytest.mark.parametrize(
    "actor, expected_role",
    [("owner", "owner"), ("editor", "editor"), ("commenter", "commenter"), ("viewer", "viewer")],
)
async def test_list_cohorts_shows_my_role_and_owner(world, client_as, actor, expected_role):
    resp = await client_as(getattr(world, actor)).get("/api/cohorts")

    assert resp.status_code == 200, resp.text
    by_id = {c["id"]: c for c in resp.json()["cohorts"]}
    assert set(by_id) == {world.cohort.id}
    cohort = by_id[world.cohort.id]
    assert cohort["my_role"] == expected_role
    assert cohort["owner"] == {"email": world.owner.email, "school_name": world.owner.school_name,
                               "display_name": world.owner.display_name}


async def test_list_cohorts_for_stranger_shows_only_own_cohort(world, client_as):
    resp = await client_as(world.stranger).get("/api/cohorts")

    assert resp.status_code == 200, resp.text
    cohorts = resp.json()["cohorts"]
    assert [c["id"] for c in cohorts] == [world.stranger_cohort.id]
    assert cohorts[0]["my_role"] == "owner"


async def test_create_cohort_inserts_exactly_one_owner_row(world, client_as, db):
    from app.models.membership import CohortMember

    resp = await client_as(world.stranger).post("/api/cohorts", json={"name": "4A", "num_classes": 2})

    assert resp.status_code == 201, resp.text
    rows = (await db.execute(
        select(CohortMember.teacher_id, CohortMember.role).where(CohortMember.cohort_id == resp.json()["id"])
    )).all()
    assert [(t, r) for t, r in rows] == [(world.stranger.id, "owner")]


async def test_create_cohort_response_carries_owner_role(world, client_as):
    resp = await client_as(world.stranger).post("/api/cohorts", json={"name": "4A", "num_classes": 2})

    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert body["my_role"] == "owner"
    assert body["owner"] == {"email": world.stranger.email, "school_name": world.stranger.school_name,
                             "display_name": world.stranger.display_name}


async def test_share_links_list_only_shared_solutions_for_owner(world, client_as, db):
    from app.models.solution import Solution

    world.solution.share_token = "tok-abc"
    world.solution.share_enabled = True
    unshared = Solution(
        cohort_id=world.cohort.id, label="B", share_enabled=False,
        solver_metadata={"wall_time_s": 0.1, "objective_value": 0, "status": "OPTIMAL"},
    )
    db.add(unshared)
    await db.commit()

    resp = await client_as(world.owner).get(f"/api/cohorts/{world.cohort.id}/share-links")

    assert resp.status_code == 200, resp.text
    links = resp.json()
    assert len(links) == 1
    assert links[0]["solution_id"] == world.solution.id
    assert links[0]["label"] == "A"
    assert links[0]["share_url"].endswith("/share/tok-abc")


@pytest.mark.parametrize("actor", ["viewer", "editor", "owner"])
async def test_solution_detail_never_exposes_share_token(world, client_as, db, actor):
    world.solution.share_token = "tok-secret-123"
    world.solution.share_enabled = True
    await db.commit()

    resp = await client_as(getattr(world, actor)).get(f"/api/solutions/{world.solution.id}")

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["share_enabled"] is True
    assert "share_token" not in body
    assert "share_url" not in body
    assert "tok-secret-123" not in resp.text
