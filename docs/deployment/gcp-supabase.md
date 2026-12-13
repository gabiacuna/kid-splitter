# Deployment: GCP Cloud Run + Supabase ($0/month after credits)

**Scope:** backend + frontend + infra · **Status:** implemented

## Goal & Constraints

Deploy Kid Splitter to production using existing GCP credits now, while guaranteeing **$0/month recurring cost once GCP credits expire**.

- **Why not Cloud SQL?** Cloud SQL has no Always Free tier (~$10–$15/month minimum 24/7).
- **Why not an `e2-micro` Always-Free VM with local Postgres?** `e2-micro` only has 1 GB RAM total; running the OS + Postgres + Python + Google OR-Tools CP-SAT solver in 1 GB risks OOM kills during multi-variant solves.
- **Chosen architecture:**
  1. **GCP Cloud Run** (single container serving both the built React SPA and FastAPI + OR-Tools, `min-instances=0`, in an Always-Free Tier region such as `us-central1` or `us-east1`).
  2. **Supabase Free Tier** (managed PostgreSQL + Supabase Auth, $0/month).
  3. **GCP Cloud Scheduler** (1 free cron job pinging `/api/health/ready` every 3 days so the Supabase free project never auto-pauses after 7 days of inactivity).

---

## Architecture Overview

```text
Browser
  │
  ├── GET /cohorts, /share/:token, /assets/* ──► FastAPI SPA static handler (frontend/dist)
  │
  └── /api/auth/*, /api/cohorts/*, ...       ──► FastAPI API routers (httpOnly SameSite=Lax cookies)
                                                    │
                                                    ├── asyncpg (Transaction Pooler :6543) ──► Supabase Postgres
                                                    └── httpx (/auth/v1/*)                 ──► Supabase Auth
```

### Why single-container same-origin (`/api` prefix)?

1. **Cookies work natively:** Auth uses `httpOnly` cookies (`access_token`, `refresh_token`) with `SameSite=Lax` and `Secure=True` (`ENV=production`). Serving the SPA and API from the same Cloud Run origin avoids third-party cookie blocking (`SameSite=None`), CORS preflights, and needing a custom domain on day one.
2. **Avoids route collisions:** Both React Router and FastAPI define `/cohorts`, `/cohorts/:id`, `/solutions/:id`, and `/share/:token`. If FastAPI mounted API routes at `/`, refreshing `/cohorts` or opening a `/share/:token` link in a browser would hit the FastAPI JSON endpoint instead of returning `index.html`. Mounting all API routes under `/api` eliminates every collision.

---

## Required Code Changes

### 1. Prefix API routes with `/api` (`backend/app/main.py`)

- Mount all existing routers (`auth`, `account`, `cohorts`, `students`, `constraints`, `solve`, `share`) under an `/api` parent router (or `prefix="/api"`).
- Health endpoints:
  - `GET /api/health` is a **cheap liveness check with no DB access**. Use it for Cloud Run startup and liveness probes.
  - `GET /api/health/ready` runs `SELECT 1` against Postgres (`await db.execute(text("SELECT 1"))`) and is the readiness check. Cloud Scheduler's keep-alive ping uses it so Supabase sees real database activity.
- When `frontend/dist` exists on disk (inside the production Docker image):
  - Mount `/assets` via `StaticFiles(directory=".../dist/assets")`.
  - Add a catch-all `GET /{full_path:path}` route (registered *after* `/api` routers) that serves static files from `dist/` if they exist (e.g. `logo.svg`, `favicon.ico`) and otherwise falls back to `dist/index.html` for React Router SPA navigation.

### 2. Frontend API base URL (`frontend/src/lib/api.ts` & `frontend/vite.config.ts`)

- Done: `frontend/src/lib/api.ts` uses `baseURL: import.meta.env.VITE_API_URL || '/api'`.
- Done: `frontend/vite.config.ts` proxies `/api` to `http://localhost:8000` in dev.
- Done: `frontend/e2e/` URLs include `/api`.

### 3. Supabase Pooler compatibility (`backend/app/db.py`)

- Cloud Run scales containers dynamically, so production `DATABASE_URL` should use Supabase's **Supavisor Transaction Pooler** (port `6543`) with `?pgbouncer=true` or `connect_args={"statement_cache_size": 0}` on `create_async_engine` (since `asyncpg` prepared statements must be disabled in transaction-pooling mode).
- Run migrations over the **direct connection (port `5432`)**, never the transaction pooler. See `RUN_MIGRATIONS` below.

### 4. Multi-stage `Dockerfile` (repo root) & `.dockerignore`

- **Stage 1 (`node:22-alpine`)**:
  - Copy `frontend/package.json` and `frontend/package-lock.json`, run `npm ci`.
  - Copy `frontend/` and run `npm run build` → outputs `/app/frontend/dist`.
- **Stage 2 (`python:3.14-slim`)**:
  - Install `uv` pinned to `ghcr.io/astral-sh/uv:0.12.21` (the version reported by `uv --version`; bump deliberately).
  - Copy `backend/pyproject.toml` and `backend/uv.lock`, run `uv sync --frozen --no-dev`.
  - Copy `backend/app`, `backend/alembic`, `backend/alembic.ini`, and `--from=frontend-build /app/frontend/dist ./static`.
  - Start command (`CMD`): optionally run `uv run alembic upgrade head` when `RUN_MIGRATIONS=true`, then `exec uv run uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8080} --proxy-headers --forwarded-allow-ips=*`.
    - `--proxy-headers --forwarded-allow-ips=*` give the app the original `https` scheme.
    - Rate limits do **not** use `request.client.host`: with `*`, uvicorn fills it from the *first* `X-Forwarded-For` entry, which the client can forge. `app.limiter.client_ip` uses the last entry instead, the one Cloud Run's front end appended. If a load balancer is ever put in front of Cloud Run, set `TRUSTED_PROXY_HOPS=2`.

### Running migrations (`RUN_MIGRATIONS`)

Migrations are **opt-in** and off by default. `backend/alembic/env.py` reads `DATABASE_URL`.

- `RUN_MIGRATIONS=true` makes the container run `alembic upgrade head` before uvicorn starts. If the migration fails, the container exits non-zero and the server does not start.
- Set `DATABASE_URL` to the **direct / session connection on port `5432`** when `RUN_MIGRATIONS=true`, not the transaction pooler on `6543`.
- Leave `RUN_MIGRATIONS` unset in normal operation. Running migrations on every instance start is redundant once the schema is current. Running them from a laptop (see checklist below) is an equally valid alternative.

---

## Repository Notes

- `.claude/`, `.agents/` and `skills-lock.json` are **intentionally gitignored**. They hold local agent skills and configuration, so clones and CI builds do not include them.

---

## GCP & Supabase Deployment Checklist

### 1. Supabase Configuration
- Apply migrations against Supabase Postgres (direct connection, port `5432`):
  ```bash
  DATABASE_URL="postgresql+asyncpg://postgres.<ref>:<pw>@aws-0-<region>.pooler.supabase.com:5432/postgres" \
    uv run alembic upgrade head
  ```
  Alternatively, deploy with `RUN_MIGRATIONS=true` and the port-5432 `DATABASE_URL` for that run.
- Migration `004` turns on Row Level Security (with no policies) and revokes the `anon`/`authenticated` roles' access on every app table, so Supabase's public Data API (REST/GraphQL) can't read or change them. The backend connects as the tables' owner, which RLS doesn't restrict. Afterwards, **Advisors → Security** in the dashboard should show no "RLS disabled" errors for these tables.
- In **Supabase Dashboard → Authentication → URL Configuration**:
  - Set **Site URL** to `https://kid-splitter.com`.
  - Under **Redirect URLs**, add `<FRONTEND_URL>/reset-password` (the production URL, and `http://localhost:5173/reset-password` for local dev). Without it the password-reset email links to the Site URL instead of the reset page.

### 2. Cloud Run Service Settings (Always-Free Tier eligible)
- **Region**: `us-central1` (Iowa) or `us-east1` (South Carolina) — Tier 1 regions required for the Cloud Run Always Free quota.
- **Ingress**: all traffic (a domain mapping needs it). The app takes the client IP from the last `X-Forwarded-For` entry (see `app/limiter.py`).
- **Scaling**: `min-instances = 0`, `max-instances = 3` (caps spend and protects DB connections).
- **Resources**: `1` or `2` vCPU, `1 GiB` memory, CPU allocated only during request processing (`--cpu-throttling`).
- **Health probes**: use `/api/health` for startup and liveness probes. It does not touch the database, so a Supabase hiccup does not restart the container.
- **Environment variables / Secret Manager**:
  - `ENV=production` (enables `Secure` flag on auth cookies)
  - `SUPABASE_URL=https://<project-ref>.supabase.co`
  - `SUPABASE_ANON_KEY=<publishable-anon-key>`
  - `SUPABASE_SECRET_KEY=<service-role-or-secret-key>` (stored in GCP Secret Manager)
  - `DATABASE_URL=postgresql+asyncpg://postgres.<ref>:<pw>@aws-0-<region>.pooler.supabase.com:6543/postgres` (stored in GCP Secret Manager; use port `5432` when `RUN_MIGRATIONS=true`)
  - `RUN_MIGRATIONS=false` (optional; set to `true` only for a deploy that should apply migrations at startup)
  - `FRONTEND_URL=https://kid-splitter.com`
  - `SHARE_BASE_URL=https://kid-splitter.com`
  - `deploy.sh` sets both from `APP_URL` (default `https://kid-splitter.com`).

### Custom domain (`kid-splitter.com`)

The domain is registered at Cloudflare Registrar, so Cloudflare also hosts its DNS. Cloud Run serves it through a **domain mapping** (free, Google-managed TLS certificate). This avoids a Global Load Balancer, which would cost about $18/month.

1. Verify ownership once, as the Google account that runs `gcloud`: `gcloud domains verify kid-splitter.com`. Search Console asks for a `TXT` record. Add it in Cloudflare → DNS.
2. Create the mapping:
   ```bash
   gcloud beta run domain-mappings create --service kid-splitter --domain kid-splitter.com \
     --region us-central1 --project kid-splitter-prod
   gcloud beta run domain-mappings describe --domain kid-splitter.com \
     --region us-central1 --project kid-splitter-prod   # lists the A/AAAA records to add
   ```
3. Add every `A` and `AAAA` record from `resourceRecords` in Cloudflare with the name `@`, and set **Proxy status: DNS only** (grey cloud). If the records are proxied, Google can't issue or renew the certificate.
4. `www`: add a proxied `A` record `www → 192.0.2.1`, plus a Cloudflare **Redirect Rule** that sends `www.kid-splitter.com/*` to `https://kid-splitter.com/${1}` (301).
5. Wait until `describe` shows `CertificateProvisioned: True` (15 minutes to 24 hours). After that, deploy with the new `APP_URL`.

The `run.app` URL keeps working. Cloud Scheduler can keep pinging it.

### Auth emails (custom SMTP + templates)

Supabase's built-in mailer sends only a few emails per hour and uses Supabase's own templates. With custom SMTP, the project sends through [Resend](https://resend.com) (free: 100 emails/day, 3,000/month, shared by every project that uses the account) from `no-reply@kid-splitter.com`, with the templates in `docs/email-templates/`. Set it up on the dev project first, then repeat steps 3–5 for prod.

1. **Verify the domain in Resend** (once, for both projects). In Resend → **Domains → Add domain**, enter `kid-splitter.com` and add the records it lists in Cloudflare → DNS, all **DNS only**:
   - `MX` and `TXT` (SPF) on `send.kid-splitter.com`. They are on the `send` subdomain, so they don't clash with the root SPF record that Cloudflare Email Routing adds.
   - `TXT` (DKIM) on `resend._domainkey`.
   - Recommended: `TXT` on `_dmarc` with `v=DMARC1; p=none;`. Tighten it once mail is arriving.

   Wait until Resend shows the domain as **Verified**.
2. **Create an API key per project** in Resend → **API Keys**: permission **Sending access**, limited to `kid-splitter.com`, named e.g. `supabase-dev`. Each key is the SMTP password for one Supabase project.
3. **Push the SMTP settings and templates** (needs a personal access token from supabase.com/dashboard/account/tokens):
   ```bash
   SUPABASE_ACCESS_TOKEN=<token> PROJECT_REF=<project-ref> \
   SMTP_HOST=smtp.resend.com SMTP_PORT=465 SMTP_USER=resend SMTP_PASS=<resend-api-key> \
   SMTP_SENDER_EMAIL=no-reply@kid-splitter.com SMTP_SENDER_NAME="kid splitter" \
     python3 scripts/supabase-email-config.py
   ```
   Add `--dry-run` to print the payload without sending it. After a template change, run the script again with only `SUPABASE_ACCESS_TOKEN` and `PROJECT_REF`: it then updates the templates and leaves SMTP unchanged. To set everything by hand instead, use **Authentication → Emails → SMTP Settings**, then paste each template (everything after its header comment) and its subject into **Emails → Templates**.
4. **Rate limit**: with custom SMTP, Supabase allows 30 auth emails per hour by default (**Authentication → Rate Limits**, or `EMAIL_RATE_LIMIT` in the script). That fits under Resend's 100/day.
5. **Test**: sign up with a fresh address and request a password reset. Check that both emails arrive (and not in spam), that they come from `no-reply@kid-splitter.com`, and that both links work. Resend → **Emails** shows each send and its delivery status.

### 3. Cloud Scheduler Keep-Alive (Prevents Supabase 7-day pause)
- Create a single Cloud Scheduler HTTP job (Always Free tier includes 3 jobs/month):
  - **Schedule**: `0 9 */3 * *` (every 3 days at 09:00 UTC)
  - **Target**: `GET https://kid-splitter-<hash>-uc.a.run.app/api/health/ready`
- Verification: `GET /api/health/ready` runs `SELECT 1` on Supabase Postgres and returns `{"status": "ok"}`. `GET /api/health` returns `{"status": "ok"}` without touching the database.

---

## CI/CD: deploy on merge to `main`

`.github/workflows/ci.yml` runs the checks on every PR to `main` and push to `main`/`develop`. On a push to `main`, once the checks pass, its `deploy` job runs `./deploy.sh` in the GitHub environment `production`. It authenticates with Workload Identity Federation, so there is no service-account key to store.

One-time setup, from a machine with `gcloud` and `gh` logged in (project owner and repo admin):

```bash
./scripts/setup-cicd.sh
```

It enables the required APIs, creates the `github-deployer` service account with the roles `deploy.sh` needs, creates a Workload Identity pool and provider limited to this repository, then creates the `production` environment and sets `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_SERVICE_ACCOUNT` and `GCP_PROJECT_ID` on it. Re-running it is safe. Override defaults with `PROJECT_ID`, `REPO`, `POOL`, `PROVIDER`, `SA_NAME`.

### Dev service: deploy on push to `develop`

A push to `develop` runs the `deploy-dev` job in the GitHub environment `development`. It runs the same `deploy.sh` with `SERVICE_NAME=kid-splitter-dev`, so it deploys a separate Cloud Run service in the same project. It reads its secrets with a `DEV_` prefix (`DEV_DATABASE_URL`, `DEV_SUPABASE_URL`, `DEV_SUPABASE_ANON_KEY`, `DEV_SUPABASE_SECRET_KEY`), so point those at a separate Supabase project and dev never touches production data. `APP_URL` defaults to the service's `run.app` URL.

One-time setup:

```bash
ENV_NAME=development ./scripts/setup-cicd.sh   # creates the environment, limited to the develop branch
printf '%s' '<value>' | gcloud secrets create DEV_DATABASE_URL --data-file=- --project kid-splitter-prod   # and the other three
```

Optional variables on the `development` environment: `APP_URL` (e.g. a custom dev domain) and `SECRET_PREFIX` (default `DEV_`; set it to an empty string only if you really want dev to share production's secrets).

### Migrations in the pipeline

Both deploy jobs run `scripts/migrate.sh` (`alembic upgrade head`) before `deploy.sh`; a failed migration stops the deploy. The app's `DATABASE_URL` secret uses the transaction pooler (port `6543`), which cannot run migrations, so the script reads a separate secret with the **session-pooler** connection (port `5432`, same host and user as `DATABASE_URL`):

| Service | Secret |
|---|---|
| Production | `MIGRATION_DATABASE_URL` |
| Dev | `DEV_MIGRATION_DATABASE_URL` |

```bash
printf '%s' 'postgresql+asyncpg://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres' \
  | gcloud secrets create MIGRATION_DATABASE_URL --data-file=- --project kid-splitter-prod   # and DEV_MIGRATION_DATABASE_URL
```

Create both before the first deploy after this change, or the deploy fails with that instruction. Migrations must stay backwards compatible with the previous release, because the old revision keeps serving until the new one is ready. You can still run `alembic upgrade head` by hand, or deploy with `RUN_MIGRATIONS=true`.
