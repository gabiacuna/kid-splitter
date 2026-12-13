#!/usr/bin/env bash
# Apply `alembic upgrade head` before a deploy. Run it from the repo root, after `uv sync`
# in backend/ and after authenticating to Google Cloud.
#
# The app's DATABASE_URL secret uses Supabase's transaction pooler (port 6543), which can't run
# migrations. This reads a separate secret, ${SECRET_PREFIX}MIGRATION_DATABASE_URL, that holds the
# DIRECT connection (port 5432), e.g.
#   postgresql+asyncpg://postgres:<password>@db.<ref>.supabase.co:5432/postgres
# SECRET_PREFIX is DEV_ for the dev service, empty for production.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-kid-splitter-prod}"
SECRET="${SECRET_PREFIX:-}MIGRATION_DATABASE_URL"

if ! url="$(gcloud secrets versions access latest --secret "$SECRET" --project "$PROJECT_ID" 2>/dev/null)"; then
  echo "Secret ${SECRET} is missing or unreadable. Create it with the direct connection (port 5432):" >&2
  echo "  printf '%s' 'postgresql+asyncpg://postgres:<password>@db.<ref>.supabase.co:5432/postgres' | gcloud secrets create ${SECRET} --data-file=- --project ${PROJECT_ID}" >&2
  exit 1
fi

if [[ "$url" == *":6543/"* ]]; then
  echo "${SECRET} uses port 6543 (transaction pooler). Migrations need the direct connection on port 5432." >&2
  exit 1
fi

echo "::add-mask::${url}"
echo "Applying migrations with ${SECRET}..."
cd backend
DATABASE_URL="$url" uv run alembic upgrade head
