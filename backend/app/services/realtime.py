"""Live updates: one "change" event on the cohort's private Realtime channel per committed change.

Routers call emit() with BackgroundTasks, after the commit. The event is sent once the response
is out, so a slow or failing Supabase call never delays or fails the request.

Payloads carry ids, versions, changed field names and the actor's teacher id, never student
names, emails, notes or comment text. Clients load the data through the API, which checks roles.
"""
import logging
import os

import httpx
from fastapi import BackgroundTasks

logger = logging.getLogger(__name__)

EVENT = "change"
BROADCAST_TIMEOUT_S = 3.0
_unconfigured_logged = False


async def broadcast(cohort_id: str, event: str, payload: dict) -> None:
    """Send one message to the cohort's private topic. Never raises: failures are logged."""
    global _unconfigured_logged
    url = os.environ.get("SUPABASE_URL", "").rstrip("/")
    key = os.environ.get("SUPABASE_SECRET_KEY", "")
    if not url or not key:
        if not _unconfigured_logged:
            logger.debug("Realtime broadcast skipped: SUPABASE_URL or SUPABASE_SECRET_KEY is not set")
            _unconfigured_logged = True
        return

    body = {"messages": [{"topic": f"cohort:{cohort_id}", "event": event, "payload": payload, "private": True}]}
    try:
        async with httpx.AsyncClient(timeout=BROADCAST_TIMEOUT_S) as client:
            resp = await client.post(
                f"{url}/realtime/v1/api/broadcast",
                json=body,
                headers={"apikey": key, "Authorization": f"Bearer {key}"},
            )
        if resp.status_code >= 300:
            logger.warning("Realtime broadcast failed: HTTP %s", resp.status_code)
    except Exception as exc:  # never let a broadcast fail the request that caused it
        logger.warning("Realtime broadcast failed: %s", type(exc).__name__)


def emit(
    background: BackgroundTasks,
    cohort_id: str,
    kind: str,
    op: str,
    *,
    by: str,
    id: str | None = None,
    version: int | None = None,
    fields: list[str] | None = None,
) -> None:
    """Queue one change event. Call it only after the change is committed."""
    payload: dict = {"kind": kind, "op": op, "id": id}
    if version is not None:
        payload["version"] = version
    if fields:
        payload["fields"] = list(fields)
    payload["by"] = by
    background.add_task(broadcast, cohort_id, EVENT, payload)
