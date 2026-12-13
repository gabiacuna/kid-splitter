"""Shared slowapi limiter. Every router and app.state uses this one instance.

Limits are kept in memory, so each Cloud Run instance (max 3) counts on its own.
"""
import os

from slowapi import Limiter
from starlette.requests import Request

# How many proxies in front of the app append to X-Forwarded-For. Cloud Run's front end
# appends the address it saw, so the real client is the LAST entry. Anything to its left
# was sent by the client and can be forged. Set to 2 if a load balancer is added in front.
TRUSTED_PROXY_HOPS = int(os.environ.get("TRUSTED_PROXY_HOPS", "1"))


def client_ip(request: Request) -> str:
    """The caller's IP for rate limiting.

    Don't use request.client.host: uvicorn's --forwarded-allow-ips=* fills it from the
    FIRST X-Forwarded-For entry, which the client controls, so a forged header would give
    every request a fresh rate-limit bucket.
    """
    xff = request.headers.get("x-forwarded-for")
    if xff:
        hops = [h.strip() for h in xff.split(",") if h.strip()]
        if hops:
            return hops[-min(TRUSTED_PROXY_HOPS, len(hops))]
    return request.client.host if request.client else "unknown"


limiter = Limiter(key_func=client_ip)
