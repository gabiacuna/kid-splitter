"""Optimistic concurrency for the rows two teachers can edit at once (students, constraints).

A PUT may carry:
- `version`: the row version the client last saw (absent for old clients: no check at all)
- `base`: for each field the request changes, the value the client last saw

Rules, applied under a row lock (SELECT ... FOR UPDATE):
- no version, or version == the row's version: apply
- stale version: a changed field conflicts when the row's current value differs from base[field]
  (a field missing from base counts as null). Tags compare as sets. No conflict: apply, so
  both teachers' changes survive.
  Any conflict: 409 with the current row, nothing written.
- the client forces its write by resending with the current version.

The 409 body is {"detail": "conflict", "conflicting_fields": [...], "current": <Out>}.
"""
from typing import Any

from fastapi import HTTPException
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..models.cohort import Cohort

# Request fields that control the check; they are never data to write.
META_FIELDS = frozenset({"version", "base"})


def changed_fields(body: BaseModel, nullable: frozenset[str] = frozenset()) -> dict[str, Any]:
    """The fields the request writes: explicitly sent, and not null unless null is a real write."""
    changes: dict[str, Any] = {}
    for name in body.model_fields_set - META_FIELDS:
        value = getattr(body, name)
        if value is None and name not in nullable:
            continue
        changes[name] = value
    return changes


def _normalise(value: Any) -> Any:
    """So that 1 and 1.0 compare equal after a JSON round trip. Lists (tags) compare as sets:
    order doesn't matter."""
    if value is None or isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, (list, tuple, set, frozenset)):
        return frozenset(_normalise(v) for v in value)
    return str(value)


def conflicting_fields(row: Any, version: int | None, changes: dict[str, Any], base: dict[str, Any] | None) -> list[str]:
    if version is None or version == row.version:
        return []
    base = base or {}
    # A field missing from base counts as null: it conflicts only if the row now holds a value.
    return sorted(
        field for field in changes
        if _normalise(getattr(row, field)) != _normalise(base.get(field))
    )


async def lock_and_reload(db: AsyncSession, model: Any, row_id: str) -> Any | None:
    """Lock the row, then read it again. The lock select has no joins: FOR UPDATE can't lock the
    nullable side of the outer join that loads updated_by."""
    locked = await db.scalar(select(model.id).where(model.id == row_id).with_for_update())
    if locked is None:
        return None
    return await db.get(model, row_id, populate_existing=True)


async def lock_cohort(db: AsyncSession, cohort_id: str) -> None:
    """Serialise rule writes in one cohort, so two requests can't both pass the duplicate check."""
    await db.execute(select(Cohort.id).where(Cohort.id == cohort_id).with_for_update())


def conflict_response(current: BaseModel, fields: list[str]) -> JSONResponse:
    return JSONResponse(
        status_code=409,
        content=jsonable_encoder({"detail": "conflict", "conflicting_fields": fields, "current": current}),
    )


async def lock_for_write(
    db: AsyncSession,
    model: Any,
    row_id: str,
    body: BaseModel,
    changes: dict[str, Any],
    out_schema: type[BaseModel],
) -> tuple[Any, JSONResponse | None]:
    """Returns (row, None) when the write may proceed, or (None, 409 response) after rolling back.

    Raises 404 if the row was deleted since the access check.
    """
    row = await lock_and_reload(db, model, row_id)
    if row is None:
        raise HTTPException(status_code=404)
    conflicts = conflicting_fields(row, body.version, changes, body.base)
    if conflicts:
        current = out_schema.model_validate(row)  # serialise before rollback expires the row
        await db.rollback()
        return None, conflict_response(current, conflicts)
    return row, None
