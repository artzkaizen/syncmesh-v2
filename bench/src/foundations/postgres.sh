#!/bin/sh
# Private cluster. Only the multi-role served-read tests use TCP, on password-protected loopback.
set -eu
export LC_ALL=C
cd "$(dirname "$0")"
dir=$(mktemp -d /tmp/syncmesh-pg.XXXXXX)
cleanup() {
  pg_ctl -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT
if [ "${1:-}" = served ]; then
  # The login tests change the URL username, so they require a hostname.
  PGPASSWORD=$(openssl rand -hex 24)
  export PGPASSWORD
  printf '%s\n' "$PGPASSWORD" > "$dir/password"
  initdb -D "$dir/data" --locale=C -E UTF8 --auth-local=trust --auth-host=scram-sha-256 --pwfile="$dir/password" -U postgres >/dev/null
  port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
  pg_ctl -D "$dir/data" -o "-h 127.0.0.1 -p $port -k $dir -c wal_level=logical" -l "$dir/log" -w start >/dev/null
  export SYNCMESH_PG_REPLICATION_URL="postgres://postgres@127.0.0.1:$port/postgres"
  cd ../../../packages/procedures
  bun --conditions=@syncmesh/source test src/__tests__/served-*.test.ts
  exit
fi
initdb -D "$dir/data" --locale=C -E UTF8 -A trust -U postgres >/dev/null
if [ "${1:-}" = contracts ]; then
  printf '%s\n' 'wal_level = logical' >> "$dir/data/postgresql.conf"
fi
pg_ctl -D "$dir/data" -o "-h '' -k $dir" -l "$dir/log" -w start >/dev/null
export PGHOST="$dir" PGUSER=postgres
if [ "${1:-}" = schemas ]; then
  for mode in attached inline; do
    export PGDATABASE="schemas_$mode"
    createdb "$PGDATABASE"
    bun --conditions=@syncmesh/source schemas.ts "$mode"
  done
  exit
fi
if [ "${1:-}" = contracts ]; then
  export SYNCMESH_PG_URL=postgres:///postgres SYNCMESH_PG_REPLICATION_URL=postgres:///postgres
  cd ../../../adapters/postgres
  bun --conditions=@syncmesh/source test
  exit
fi
for TRIAL in $(seq 1 "${TRIALS:-1}"); do
 export TRIAL
for count in ${*:-100 1000 10000}; do
  for mode in stock selective; do
    export PGDATABASE="trial_${count}_${mode}"
    if [ "$TRIAL" != 1 ]; then dropdb "$PGDATABASE"; fi
    createdb "$PGDATABASE"
    bun --conditions=@syncmesh/source scale.ts "$count" "$mode"
  done
done
done
pg_ctl -D "$dir/data" -m immediate -w restart -l "$dir/log" >/dev/null
for count in ${*:-100 1000 10000}; do
  for mode in stock selective; do
    export PGDATABASE="trial_${count}_${mode}"
    bun --conditions=@syncmesh/source scale.ts "$count" "$mode" restart
  done
done
export PGDATABASE=external_acl
createdb "$PGDATABASE"
bun --conditions=@syncmesh/source external.ts
pg_ctl -D "$dir/data" -m immediate -w restart -l "$dir/log" >/dev/null
bun --conditions=@syncmesh/source external.ts restart
