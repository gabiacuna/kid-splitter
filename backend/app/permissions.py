"""Cohort roles and the one place that checks them.

Roles are ordered viewer < commenter < editor < owner. A teacher with no CohortMember row for a cohort
gets 404 (the cohort is invisible to them); a member below the required role gets 403.
Resources addressed by their own id (student, constraint, solution) are looked up first and
inherit their cohort's check, so the same 404/403 rules apply to them.
"""
import enum
from dataclasses import dataclass
from typing import Any

from fastapi import Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from .db import get_db
from .dependencies import current_teacher
from .models.cohort import Cohort
from .models.membership import CohortMember
from .models.solution import Solution
from .models.teacher import Teacher


class Role(enum.IntEnum):
    viewer = 1
    commenter = 2
    editor = 3
    owner = 4

    @classmethod
    def parse(cls, value: str) -> "Role":
        try:
            return cls[value]
        except KeyError:
            raise ValueError(f"unknown cohort role: {value!r}") from None


@dataclass(frozen=True)
class CohortAccess:
    cohort: Cohort
    role: Role


async def require_cohort_role(
    db: AsyncSession,
    cohort_id: str,
    teacher: Teacher,
    min_role: Role,
) -> tuple[Cohort, Role]:
    """404 if the cohort is missing or the teacher isn't a member, 403 if their role is too low."""
    row = (await db.execute(
        select(Cohort, CohortMember.role)
        .join(CohortMember, CohortMember.cohort_id == Cohort.id)
        .where(Cohort.id == cohort_id, CohortMember.teacher_id == teacher.id)
    )).first()
    if row is None:
        raise HTTPException(status_code=404)
    cohort, role_value = row
    role = Role.parse(role_value)
    if role < min_role:
        raise HTTPException(status_code=403)
    return cohort, role


async def require_access_to(
    db: AsyncSession,
    model: Any,
    row_id: str,
    teacher: Teacher,
    min_role: Role,
) -> tuple[Any, Cohort, Role]:
    """For a row addressed by its own id (anything with a cohort_id column).

    404 if the row doesn't exist or the teacher isn't in its cohort, 403 if the role is too low.
    """
    row = await db.get(model, row_id)
    if row is None:
        raise HTTPException(status_code=404)
    cohort, role = await require_cohort_role(db, row.cohort_id, teacher, min_role)
    return row, cohort, role


def cohort_role(min_role: Role):
    """Dependency for routes with {cohort_id} in the path."""
    async def _dependency(
        cohort_id: str,
        teacher: Teacher = Depends(current_teacher),
        db: AsyncSession = Depends(get_db),
    ) -> CohortAccess:
        cohort, role = await require_cohort_role(db, cohort_id, teacher, min_role)
        return CohortAccess(cohort=cohort, role=role)

    return _dependency


def solution_role(min_role: Role):
    """Dependency for routes with {solution_id} in the path. Returns (Solution, Cohort, Role)."""
    async def _dependency(
        solution_id: str,
        teacher: Teacher = Depends(current_teacher),
        db: AsyncSession = Depends(get_db),
    ) -> tuple[Solution, Cohort, Role]:
        solution, cohort, role = await require_access_to(db, Solution, solution_id, teacher, min_role)
        return solution, cohort, role

    return _dependency
