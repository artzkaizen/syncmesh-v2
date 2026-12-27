#!/usr/bin/env bash
# Builds the database from nothing, in order. Destroys any existing "clinic" database.
#
#   PGHOST=localhost PGPORT=5432 PGUSER=postgres \
#   AUTH_DATABASE_URL=postgres://clinic_auth:change-me@localhost:5432/clinic \
#   BETTER_AUTH_SECRET=… BETTER_AUTH_URL=http://localhost:5173 \
#   scripts/setup-db.sh
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AUTH_DATABASE_URL:?set AUTH_DATABASE_URL (clinic_auth)}"
superuser="${PGUSER:-postgres}"
run() { local user=$1; shift; PGPASSWORD="${PGPASSWORD_FOR_ROLES:-change-me}" psql -U "$user" -v ON_ERROR_STOP=1 -q "$@"; }

psql -U "$superuser" -d postgres -v ON_ERROR_STOP=1 -q \
  -c "DROP DATABASE IF EXISTS clinic" -c "CREATE DATABASE clinic" \
  -c "DROP ROLE IF EXISTS clinic_owner" -c "DROP ROLE IF EXISTS clinic_auth" -c "DROP ROLE IF EXISTS clinic_app"
psql -U "$superuser" -d clinic -v ON_ERROR_STOP=1 -q -f db/000_roles.sql   # 1. roles, btree_gist
bun scripts/migrate.ts                                                      # 2. Better Auth's tables
run clinic_auth -d clinic -f db/002_auth_grants.sql                         # 3. app may read membership
run clinic_owner -d clinic -f db/001_app.sql                                # 4. app tables, RLS, triggers
echo "database ready"
