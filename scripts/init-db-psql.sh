#!/usr/bin/env bash
# Run the schema using psql. Requires psql on your PATH (install PostgreSQL client tools if needed).
set -e
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# Load .env from project root if present
if [ -f "$ROOT_DIR/.env" ]; then
  set -a
  # shellcheck source=/dev/null
  source <(grep -v '^#' "$ROOT_DIR/.env" | sed 's/^/export /')
  set +a
fi

export PGHOST="${PGHOST:-localhost}"
export PGPORT="${PGPORT:-5432}"
export PGUSER="${PGUSER:-rag}"
export PGPASSWORD="${PGPASSWORD:-rag_secret}"
export PGDATABASE="${PGDATABASE:-rag}"

psql -h "$PGHOST" -p "$PGPORT" -U "$PGUSER" -d "$PGDATABASE" -f "$SCRIPT_DIR/init-db.sql"

echo "Done. Tables created (or already existed)."
