"""Security hardening: rate-limit keys, headers, sign-up, login lockout, logout.
Supabase is mocked; nothing here opens a database connection.
Run: uv run pytest tests/test_security.py
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from starlette.requests import Request

from app.limiter import client_ip, limiter
from app.main import app
from app.routers import auth
from app.schemas.auth import LoginRequest, RegisterRequest
from app.schemas.constraint import BinaryConstraintCreate
from app.services import login_throttle


def _request(xff: str | None, peer: str = "10.0.0.1") -> Request:
    headers = [(b"x-forwarded-for", xff.encode())] if xff is not None else []
    return Request({"type": "http", "headers": headers, "client": (peer, 1234)})


def test_client_ip_uses_the_entry_cloud_run_appended():
    assert client_ip(_request("203.0.113.9")) == "203.0.113.9"
    # Anything left of the last entry came from the client and is ignored.
    assert client_ip(_request("1.2.3.4, 5.6.7.8, 203.0.113.9")) == "203.0.113.9"
    assert client_ip(_request(None)) == "10.0.0.1"
    assert client_ip(_request(" , ")) == "10.0.0.1"


@pytest.fixture
def client():
    limiter.reset()
    login_throttle.reset_all()
    with TestClient(app) as c:
        yield c
    limiter.reset()
    login_throttle.reset_all()


def test_forged_forwarded_for_does_not_escape_the_rate_limit(client, monkeypatch):
    async def fake_post(path, payload, params=None):
        return 200, {}

    monkeypatch.setattr(auth, "_supabase_post", fake_post)
    codes = [
        client.post(
            "/api/auth/forgot-password",
            json={"email": "t@example.com"},
            headers={"X-Forwarded-For": f"198.51.100.{i}, 203.0.113.9"},
        ).status_code
        for i in range(6)
    ]
    assert codes[:5] == [200] * 5 and codes[5] == 429


def test_security_headers(client):
    r = client.get("/api/health")
    assert r.headers["X-Frame-Options"] == "DENY"
    assert r.headers["X-Content-Type-Options"] == "nosniff"
    assert r.headers["Referrer-Policy"] == "no-referrer"
    assert "frame-ancestors 'none'" in r.headers["Content-Security-Policy"]
    assert r.headers["Cache-Control"] == "no-store"
    assert "X-Robots-Tag" not in r.headers
    assert client.get("/share/some-token").headers["X-Robots-Tag"] == "noindex, nofollow"


def test_register_needing_confirmation_creates_no_profile(client, monkeypatch):
    async def fake_post(path, payload, params=None):
        assert path == "/auth/v1/signup"
        return 200, {"id": "u1", "identities": [{"id": "i1"}]}  # no session: email sent

    class NoDb:
        def __getattr__(self, name):
            raise AssertionError("register must not touch the database before confirmation")

    async def no_db():
        yield NoDb()

    monkeypatch.setattr(auth, "_supabase_post", fake_post)
    app.dependency_overrides[auth.get_db] = no_db
    try:
        r = client.post("/api/auth/register", json={
            "email": "New@Example.com", "password": "a-long-password", "school_name": "School",
            "display_name": "Ana",
        })
    finally:
        app.dependency_overrides.clear()
    assert r.status_code == 201
    assert r.json() == {"needs_confirmation": True, "teacher": None}
    assert "access_token" not in r.cookies


def test_login_locks_an_email_after_repeated_failures(client, monkeypatch):
    calls = []

    async def fake_post(path, payload, params=None):
        calls.append(payload["email"])
        return 400, {"error": "invalid_grant", "error_description": "Invalid login credentials"}

    monkeypatch.setattr(auth, "_supabase_post", fake_post)
    for i in range(login_throttle.MAX_FAILURES):
        r = client.post("/api/auth/login", json={"email": "victim@example.com", "password": f"guess-{i}"},
                        headers={"X-Forwarded-For": f"203.0.113.{i}"})
        assert r.status_code == 401
    # Locked, from any address and any capitalisation, without asking Supabase again.
    r = client.post("/api/auth/login", json={"email": "Victim@Example.com", "password": "guess"},
                    headers={"X-Forwarded-For": "198.51.100.1"})
    assert r.status_code == 429
    assert len(calls) == login_throttle.MAX_FAILURES
    # Other teachers are unaffected.
    r = client.post("/api/auth/login", json={"email": "other@example.com", "password": "guess"})
    assert r.status_code == 401


class _FakeAsyncClient:
    seen: list = []

    def __init__(self, *a, **kw): ...
    async def __aenter__(self): return self
    async def __aexit__(self, *a): return False

    async def post(self, url, params=None, headers=None, json=None):
        _FakeAsyncClient.seen.append((url, params, headers))
        return httpx.Response(204)


def test_logout_revokes_the_session_and_works_when_expired(client, monkeypatch):
    monkeypatch.setattr(auth.httpx, "AsyncClient", _FakeAsyncClient)
    _FakeAsyncClient.seen = []

    r = client.post("/api/auth/logout")  # no cookie at all
    assert r.status_code == 200 and _FakeAsyncClient.seen == []

    client.cookies.set("access_token", "tok")
    r = client.post("/api/auth/logout")
    assert r.status_code == 200
    url, params, headers = _FakeAsyncClient.seen[0]
    assert url.endswith("/auth/v1/logout") and params == {"scope": "local"}
    assert headers["Authorization"] == "Bearer tok"
    assert 'access_token=""' in r.headers.get("set-cookie", "")


def test_emails_are_lowercased_and_inputs_bounded():
    assert LoginRequest(email="Teacher@School.ORG", password="x").email == "teacher@school.org"
    assert RegisterRequest(email="A@B.cl", password="a-long-password", school_name="S", display_name="A").email == "a@b.cl"
    with pytest.raises(ValidationError):
        LoginRequest(email="a@b.cl", password="x" * 257)
    with pytest.raises(ValidationError):
        BinaryConstraintCreate(student_a_id="a", student_b_id="b", type="separate", notes="x" * 1001)
