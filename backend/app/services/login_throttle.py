"""Per-email lockout after repeated failed logins.

The IP limit on /auth/login alone doesn't stop guessing one teacher's password from many
addresses, and Supabase can't tell callers apart: every login reaches it from this
server's address. Counted in memory, so each instance counts on its own.
"""
import time
from collections import deque

MAX_FAILURES = 10
WINDOW_S = 15 * 60

_failures: dict[str, deque[float]] = {}


def _recent(email: str, now: float) -> deque[float]:
    q = _failures.get(email)
    if q is None:
        return deque()
    while q and now - q[0] > WINDOW_S:
        q.popleft()
    if not q:
        del _failures[email]
    return q


def is_locked(email: str) -> bool:
    return len(_recent(email.lower(), time.monotonic())) >= MAX_FAILURES


def record_failure(email: str) -> None:
    key, now = email.lower(), time.monotonic()
    _recent(key, now)
    _failures.setdefault(key, deque()).append(now)


def clear(email: str) -> None:
    _failures.pop(email.lower(), None)


def reset_all() -> None:
    _failures.clear()
