import os
from pathlib import Path
from urllib.parse import urlparse
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from slowapi import _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from .db import get_db
from .limiter import limiter
from .routers import account, auth, cohorts, students, constraints, solve, share, members, invites, comments

FRONTEND_URL = os.environ.get("FRONTEND_URL", "http://localhost:5173")
IS_PRODUCTION = os.environ.get("ENV") == "production"


def content_security_policy() -> str:
    """The SPA loads only its own bundle plus Google Fonts (index.html, index.css). React sets
    inline style attributes, hence 'unsafe-inline' for styles only, never for scripts.
    connect-src adds the Supabase project's Realtime socket host, and nothing else, when
    SUPABASE_URL is set. Read per response so the value follows the environment."""
    connect = ["'self'"]
    supabase_host = urlparse(os.environ.get("SUPABASE_URL", "")).netloc
    if supabase_host:
        connect.append(f"wss://{supabase_host}")
    return "; ".join([
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' data: https://fonts.gstatic.com",
        "img-src 'self' data: blob:",
        f"connect-src {' '.join(connect)}",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ])


SECURITY_HEADERS = {
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    # Share links carry their token in the path: never send it to other sites.
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Cross-Origin-Opener-Policy": "same-origin",
}
if IS_PRODUCTION:
    SECURITY_HEADERS["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"


def _resolve_static_dir() -> Path | None:
    env_dir = os.environ.get("STATIC_DIR")
    if env_dir:
        candidate = Path(env_dir)
        return candidate if candidate.is_dir() and (candidate / "index.html").is_file() else None
    root = Path(__file__).resolve().parents[2]
    for candidate in (root / "static", root / "frontend" / "dist"):
        if candidate.is_dir() and (candidate / "index.html").is_file():
            return candidate
    return None


app = FastAPI(title="Kid Splitter API")
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)



@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    for name, value in SECURITY_HEADERS.items():
        response.headers.setdefault(name, value)
    response.headers.setdefault("Content-Security-Policy", content_security_policy())
    if request.url.path.startswith(("/share/", "/api/share/")):
        # Class lists of children: keep shared pages out of search engines.
        response.headers["X-Robots-Tag"] = "noindex, nofollow"
    if request.url.path.startswith("/api/"):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=[FRONTEND_URL],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)

api_router = APIRouter(prefix="/api")
api_router.include_router(auth.router)
api_router.include_router(account.router)
api_router.include_router(cohorts.router)
api_router.include_router(students.router)
api_router.include_router(constraints.router)
api_router.include_router(solve.router)
api_router.include_router(share.router)
api_router.include_router(members.router)
api_router.include_router(invites.router)
api_router.include_router(comments.router)


@api_router.get("/health")
async def health():
    return {"status": "ok"}


@api_router.get("/health/ready")
async def health_ready(db: AsyncSession = Depends(get_db)):
    await db.execute(text("SELECT 1"))
    return {"status": "ok"}


app.include_router(api_router)

STATIC_DIR = _resolve_static_dir()
if STATIC_DIR is not None:
    static_root = STATIC_DIR.resolve()
    if (static_root / "assets").is_dir():
        app.mount("/assets", StaticFiles(directory=static_root / "assets"), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str):
        if full_path == "api" or full_path.startswith("api/"):
            raise HTTPException(status_code=404, detail="Not Found")
        if full_path:
            candidate = (static_root / full_path).resolve()
            if candidate.is_file() and static_root in candidate.parents:
                return FileResponse(candidate)
        return FileResponse(static_root / "index.html")
