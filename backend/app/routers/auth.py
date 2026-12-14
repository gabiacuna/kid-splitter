import os
import httpx
from fastapi import APIRouter, Cookie, Depends, HTTPException, Request, Response
from jose import JWTError, jwt
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import func, select

from ..db import get_db
from ..dependencies import current_teacher
from ..limiter import client_ip, limiter
from ..models.teacher import Teacher
from ..schemas.auth import (
    RegisterRequest, LoginRequest, ResendRequest, AuthResponse, RegisterResponse, TeacherOut,
    ForgotPasswordRequest, RealtimeTokenOut, ResetPasswordRequest, clean_display_name,
)
from ..services import login_throttle
from ..services.supabase_auth import (
    Session, login_outcome, recover_outcome, resend_outcome, reset_password_outcome, signup_outcome,
)

router = APIRouter(prefix="/auth", tags=["auth"])

SUPABASE_URL = os.environ.get("SUPABASE_URL", "")
SUPABASE_ANON_KEY = os.environ.get("SUPABASE_ANON_KEY", "")
# Where the password-reset email links to. Must be listed in Supabase → Authentication →
# URL Configuration → Redirect URLs, or Supabase falls back to the Site URL.
FRONTEND_URL = os.environ.get("FRONTEND_URL", "http://localhost:5173")

_COOKIE_OPTS = dict(httponly=True, samesite="lax", secure=os.environ.get("ENV") == "production")


async def _supabase_post(path: str, payload: dict, params: dict | None = None) -> tuple[int, dict]:
    async with httpx.AsyncClient() as client:
        resp = await client.post(
            f"{SUPABASE_URL}{path}",
            json=payload,
            params=params,
            headers={"apikey": SUPABASE_ANON_KEY, "Content-Type": "application/json"},
        )
    try:
        body = resp.json()
    except ValueError:
        body = {}
    return resp.status_code, body if isinstance(body, dict) else {}


def _set_auth_cookies(response: Response, session: Session) -> None:
    response.set_cookie("access_token", session.access_token, max_age=3600, **_COOKIE_OPTS)
    response.set_cookie("refresh_token", session.refresh_token, max_age=604800, **_COOKIE_OPTS)


def _metadata_display_name(metadata: dict) -> str | None:
    """The display name stored in Supabase metadata, if it is a valid one. Anything else
    (missing, blank, or from before display names) gives None."""
    value = metadata.get("display_name")
    if not isinstance(value, str):
        return None
    try:
        return clean_display_name(value)
    except ValueError:
        return None


async def get_or_create_teacher(
    db: AsyncSession, email: str, school_name: str, display_name: str | None = None,
) -> Teacher:
    """The local profile for a Supabase account, created on first use. Matched without
    case so profiles saved before emails were lowercased still resolve."""
    teacher = await db.scalar(select(Teacher).where(func.lower(Teacher.email) == email.lower()))
    if not teacher:
        teacher = Teacher(email=email.lower(), school_name=school_name, display_name=display_name)
        db.add(teacher)
        await db.commit()
        await db.refresh(teacher)
    return teacher


@router.post("/register", response_model=RegisterResponse, status_code=201)
@limiter.limit("10/hour")
async def register(request: Request, body: RegisterRequest, response: Response, db: AsyncSession = Depends(get_db)):
    # No local check or profile before Supabase answers. Creating the profile for an
    # unconfirmed sign-up let anyone claim a teacher's email before they did, and a local
    # "already exists" told anyone which emails have accounts. Supabase decides; the
    # profile is created now only if the account is usable now, else at first login.
    status, data = await _supabase_post(
        "/auth/v1/signup",
        {"email": body.email, "password": body.password,
         "data": {"school_name": body.school_name, "display_name": body.display_name}},
    )
    session = signup_outcome(status, data)
    if not session:
        return RegisterResponse(needs_confirmation=True)

    teacher = await get_or_create_teacher(db, body.email, body.school_name, body.display_name)
    _set_auth_cookies(response, session)
    return RegisterResponse(teacher=TeacherOut.model_validate(teacher), needs_confirmation=False)


@router.post("/login", response_model=AuthResponse)
@limiter.limit("20/minute")
async def login(request: Request, body: LoginRequest, response: Response, db: AsyncSession = Depends(get_db)):
    if login_throttle.is_locked(body.email):
        raise HTTPException(status_code=429, detail="Too many attempts — try again later")
    status, data = await _supabase_post(
        "/auth/v1/token?grant_type=password", {"email": body.email, "password": body.password},
    )
    try:
        session, user = login_outcome(status, data)
    except HTTPException as e:
        if e.status_code == 401:
            login_throttle.record_failure(body.email)
        raise
    login_throttle.clear(body.email)

    # The profile may not exist yet (first login after confirming the email, or the local
    # DB was recreated): Supabase vouched for this person, so create it from the school
    # name and display name stored at sign-up.
    metadata = user.get("user_metadata") or {}
    school = metadata.get("school_name") or ""
    teacher = await get_or_create_teacher(db, body.email, school, _metadata_display_name(metadata))

    _set_auth_cookies(response, session)
    return AuthResponse(teacher=TeacherOut.model_validate(teacher))


@router.post("/resend-confirmation")
@limiter.limit("5/hour")
async def resend_confirmation(request: Request, body: ResendRequest):
    """Re-send the sign-up confirmation email. Same answer for unknown or already-confirmed
    emails (no account probing); Supabase also rate-limits per address."""
    status, data = await _supabase_post("/auth/v1/resend", {"type": "signup", "email": body.email})
    resend_outcome(status, data)
    return {"detail": "If this email has an unconfirmed account, a new confirmation link is on its way."}


@router.post("/forgot-password")
@limiter.limit("5/hour")
async def forgot_password(request: Request, body: ForgotPasswordRequest):
    """Send a password-reset email. The answer is the same whether or not the email has an
    account (no probing); Supabase also rate-limits per address."""
    status, data = await _supabase_post(
        "/auth/v1/recover", {"email": body.email},
        params={"redirect_to": f"{FRONTEND_URL.rstrip('/')}/reset-password"},
    )
    recover_outcome(status, data)
    return {"detail": "If this email has an account, a reset link is on its way."}


@router.post("/reset-password", status_code=204)
@limiter.limit("10/hour")
async def reset_password(request: Request, body: ResetPasswordRequest):
    """Set a new password with the access token from the recovery link (in the URL fragment
    of /reset-password). No session is created: the teacher signs in with the new password."""
    async with httpx.AsyncClient() as client:
        resp = await client.put(
            f"{SUPABASE_URL}/auth/v1/user",
            json={"password": body.new_password},
            headers={"apikey": SUPABASE_ANON_KEY, "Authorization": f"Bearer {body.access_token}"},
        )
    try:
        data = resp.json()
    except ValueError:
        data = {}
    reset_password_outcome(resp.status_code, data if isinstance(data, dict) else {})


@router.post("/refresh")
async def refresh(response: Response, refresh_token: str | None = Cookie(default=None)):
    if not refresh_token:
        raise HTTPException(status_code=401)
    async with httpx.AsyncClient() as client:
        resp = await client.post(
            f"{SUPABASE_URL}/auth/v1/token?grant_type=refresh_token",
            json={"refresh_token": refresh_token},
            headers={"apikey": SUPABASE_ANON_KEY, "Content-Type": "application/json"},
        )
    if resp.status_code != 200:
        raise HTTPException(status_code=401)
    data = resp.json()
    _set_auth_cookies(response, Session(data["access_token"], data["refresh_token"]))
    return {"detail": "Refreshed"}


@router.post("/logout")
async def logout(response: Response, access_token: str | None = Cookie(default=None)):
    """Clear the cookies and end the session at Supabase, so a copied refresh token stops
    working too. Works with an expired access token; the revoke is best effort."""
    if access_token:
        try:
            async with httpx.AsyncClient(timeout=5) as client:
                await client.post(
                    f"{SUPABASE_URL}/auth/v1/logout",
                    params={"scope": "local"},
                    headers={"apikey": SUPABASE_ANON_KEY, "Authorization": f"Bearer {access_token}"},
                )
        except httpx.HTTPError:
            pass
    response.set_cookie("access_token", "", max_age=0, **_COOKIE_OPTS)
    response.set_cookie("refresh_token", "", max_age=0, **_COOKIE_OPTS)
    return {"detail": "Logged out"}


@router.get("/me", response_model=TeacherOut)
async def me(teacher: Teacher = Depends(current_teacher)):
    return TeacherOut.model_validate(teacher)


def _teacher_key(request: Request) -> str:
    return getattr(request.state, "teacher_id", client_ip(request))


@router.get("/realtime-token", response_model=RealtimeTokenOut)
@limiter.limit("120/hour", key_func=_teacher_key)
async def realtime_token(
    request: Request,
    response: Response,
    access_token: str | None = Cookie(default=None),
    teacher: Teacher = Depends(current_teacher),
):
    """The session's Supabase access token, for the browser's Realtime connection only.

    The cookie stays httpOnly; this hands out a copy of the same token. Never cache or log it.
    """
    if not access_token:
        raise HTTPException(status_code=401)
    try:
        exp = jwt.get_unverified_claims(access_token).get("exp")
    except JWTError:
        raise HTTPException(status_code=401)
    if not isinstance(exp, int):
        raise HTTPException(status_code=401)
    response.headers["Cache-Control"] = "no-store"
    return RealtimeTokenOut(
        access_token=access_token,
        expires_at=exp,
        supabase_url=os.environ.get("SUPABASE_URL", "").rstrip("/"),
        publishable_key=os.environ.get("SUPABASE_PUBLISHABLE_KEY") or SUPABASE_ANON_KEY,
    )
