from fastapi import Depends, HTTPException, Cookie, Request
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import func, select
from jose import jwt, JWTError
import httpx
import os
import time

from .db import get_db
from .models.teacher import Teacher
from .models.cohort import Cohort
from .models.solution import Solution

SUPABASE_URL = os.environ.get("SUPABASE_URL", "")
SUPABASE_ANON_KEY = os.environ.get("SUPABASE_ANON_KEY", "")

# Supabase's signing keys, refetched hourly and whenever a token fails to verify, so a key
# rotation doesn't log everyone out until the next restart.
JWKS_TTL_S = 3600
_jwks_cache: dict | None = None
_jwks_fetched_at = 0.0


async def _get_jwks(force: bool = False) -> dict:
    global _jwks_cache, _jwks_fetched_at
    if force or _jwks_cache is None or time.monotonic() - _jwks_fetched_at > JWKS_TTL_S:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.get(
                f"{SUPABASE_URL}/auth/v1/.well-known/jwks.json",
                headers={"apikey": SUPABASE_ANON_KEY},
            )
            resp.raise_for_status()
            _jwks_cache = resp.json()
            _jwks_fetched_at = time.monotonic()
    return _jwks_cache


def _decode(token: str, jwks: dict) -> dict:
    return jwt.decode(token, jwks, algorithms=["ES256"], audience="authenticated")


async def current_teacher(
    request: Request,
    access_token: str | None = Cookie(default=None),
    db: AsyncSession = Depends(get_db),
) -> Teacher:
    if not access_token:
        raise HTTPException(status_code=401)
    try:
        try:
            payload = _decode(access_token, await _get_jwks())
        except JWTError:
            # Maybe signed with a key we haven't fetched yet. At most one refetch a minute,
            # so junk tokens can't make every request call Supabase.
            if time.monotonic() - _jwks_fetched_at < 60:
                raise
            payload = _decode(access_token, await _get_jwks(force=True))
        email = payload.get("email")
    except (JWTError, httpx.HTTPError):
        raise HTTPException(status_code=401)
    if not isinstance(email, str) or not email:
        raise HTTPException(status_code=401)
    teacher = await db.scalar(select(Teacher).where(func.lower(Teacher.email) == email.lower()))
    if not teacher:
        raise HTTPException(status_code=401)
    request.state.teacher_id = teacher.id
    return teacher


async def get_cohort_or_403(
    cohort_id: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
) -> Cohort:
    cohort = await db.scalar(
        select(Cohort).where(
            Cohort.id == cohort_id,
            Cohort.teacher_id == teacher.id,
        )
    )
    if not cohort:
        raise HTTPException(status_code=403)
    return cohort


async def get_solution_or_403(
    solution_id: str,
    teacher: Teacher = Depends(current_teacher),
    db: AsyncSession = Depends(get_db),
) -> tuple[Solution, Cohort]:
    """404 if the solution doesn't exist, 403 if it belongs to another teacher."""
    sol = await db.get(Solution, solution_id)
    if not sol:
        raise HTTPException(status_code=404)
    cohort = await db.scalar(
        select(Cohort).where(Cohort.id == sol.cohort_id, Cohort.teacher_id == teacher.id)
    )
    if not cohort:
        raise HTTPException(status_code=403)
    return sol, cohort
