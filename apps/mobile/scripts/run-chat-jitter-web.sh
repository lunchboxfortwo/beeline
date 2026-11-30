#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: bash apps/mobile/scripts/run-chat-jitter-web.sh [--out DIR] [--reuse-web DIR] [--strict]

Run the local fixture on Mobile Web dark and light, then Desktop Web dark.
Without --out, make an output directory under TMPDIR. --reuse-web uses an
Expo export built for the same local backend origin. --strict fails after
all captures if any frame has an anomaly.

Ports: CHAT_JITTER_SERVER_PORT (9280), CHAT_JITTER_WEB_PORT (9282), and
CHAT_JITTER_PG_PORT (9284, used by the private PostgreSQL fallback).
Requires curl, PostgreSQL client tools, GNU timeout, lsof, project dependencies,
and Playwright Chromium or Chrome. Set CHROME to a custom Chromium binary.
HELP
}

out=''
web=''
strict=()
while (( $# )); do
  case "$1" in
    --out) out="${2:?--out requires a directory}"; shift 2 ;;
    --reuse-web) web="$(cd "${2:?--reuse-web requires an export directory}" && pwd -P)"; shift 2 ;;
    --strict) strict=(--strict); shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

[[ -n "$out" ]] || out="$(mktemp -d "${TMPDIR:-/tmp}/beeline-chat-jitter.XXXXXXXX")"
mkdir -p "$out/logs"
out="$(cd "$out" && pwd -P)"
logs="$out/logs"
if [[ -n "$web" && ! -f "$web/index.html" ]]; then
  echo "Expo export missing index.html in $web" >&2
  exit 2
fi
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
cd "$repo"

export PORT="${CHAT_JITTER_SERVER_PORT:-9280}"
export LATENCY_RIG_WEB_PORT="${CHAT_JITTER_WEB_PORT:-9282}"
private_port="${CHAT_JITTER_PG_PORT:-9284}"
for port in "$PORT" "$LATENCY_RIG_WEB_PORT" "$private_port"; do
  if ! [[ "$port" =~ ^[1-9][0-9]{0,4}$ ]] || (( port < 1024 || port > 65535 )); then
    echo "Invalid local port $port" >&2
    exit 2
  fi
done
if [[ "$PORT" == "$LATENCY_RIG_WEB_PORT" || "$PORT" == "$private_port" || "$LATENCY_RIG_WEB_PORT" == "$private_port" ]]; then
  echo 'Use distinct local ports' >&2
  exit 2
fi

export NODE_ENV=development HOST=127.0.0.1 BEELINE_SERVER_MACHINES=1
export PUBLIC_ORIGIN="http://127.0.0.1:$PORT"
export CHAT_JITTER_BACKEND="$PUBLIC_ORIGIN"
export CHAT_JITTER_WEB_ORIGIN="http://127.0.0.1:$LATENCY_RIG_WEB_PORT"
export BEELINE_WEB_APP_ORIGINS="$CHAT_JITTER_WEB_ORIGIN"
BEELINE_REVIEW_SECRET="chat-jitter-local-$(timeout 10 openssl rand -hex 18)"
export BEELINE_REVIEW_SECRET
export BEELINE_AUTH_TENANTS_JSON="[{\"host\":\"127.0.0.1:$PORT\",\"community\":\"latency-rig\",\"roomCommunityIds\":[\"latency-rig\"],\"origin\":\"$PUBLIC_ORIGIN\"}]"
export BEELINE_AUTH_OIDC_ISSUER="$PUBLIC_ORIGIN/unused-oidc" BEELINE_AUTH_OIDC_CLIENT_ID=latency-rig
export BEELINE_AUTH_OIDC_AUTHORIZATION_ENDPOINT="$PUBLIC_ORIGIN/unused-authorize"
export BEELINE_AUTH_OIDC_TOKEN_ENDPOINT="$PUBLIC_ORIGIN/unused-token"
export BEELINE_AUTH_OIDC_JWKS_URI="$PUBLIC_ORIGIN/unused-jwks" BEELINE_AUTH_ALLOW_INSECURE_OIDC=true

db="beeline_latency_rig_chat_jitter_$$"
pg_dir=''
active_pid=''
server_pid=''
web_pid=''
owns_db=false
pg_args=(-h /var/run/postgresql -p 5432 -U "$(id -un)" -w)
# PostgreSQL tools must use the loopback fixture explicitly.
unset PGHOST PGHOSTADDR PGPORT PGUSER PGDATABASE PGSERVICE PGPASSWORD PGOPTIONS PGSSLMODE
export PGCONNECT_TIMEOUT=3

# Called by the EXIT trap.
# shellcheck disable=SC2317
stop_job() {
  local pid="$1"
  [[ -n "$pid" ]] || return 0
  # GNU timeout puts the command and its children in the job's process group.
  kill -TERM -- "-$pid" 2>/dev/null || true
  for _ in {1..30}; do
    kill -0 -- "-$pid" 2>/dev/null || break
    sleep .1
  done
  kill -KILL -- "-$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}

# shellcheck disable=SC2317
cleanup() {
  local status=$?
  trap '' INT TERM
  stop_job "$active_pid"
  stop_job "$web_pid"
  stop_job "$server_pid"
  if "$owns_db" && ! timeout -k 2 20 dropdb "${pg_args[@]}" --if-exists "$db"; then
    echo "Could not drop $db" >&2
    status=1
  fi
  if [[ -n "$pg_dir" ]]; then
    if [[ ! -e "$pg_dir/data/postmaster.pid" ]] ||
      timeout -k 2 16 "$pg_bin/pg_ctl" -D "$pg_dir/data" -m immediate -t 12 stop; then
      rm -rf -- "$pg_dir"
    else
      echo "Could not stop private PostgreSQL at $pg_dir" >&2
      status=1
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_step() {
  local deadline="$1" status=0
  shift
  timeout -k 5 "$deadline" "$@" &
  active_pid=$!
  wait "$active_pid" || status=$?
  active_pid=''
  return "$status"
}

wait_for_server() {
  local pid="$1" port="$2" url="$3"
  for _ in {1..45}; do
    kill -0 "$pid" 2>/dev/null || return 1
    local listener
    listener="$(timeout 3 lsof -t -nP -a -iTCP:"$port" -sTCP:LISTEN || true)"
    # The listener must be the process launched by our own timeout.
    if [[ "$listener" =~ ^[0-9]+$ && "$(ps -o ppid= -p "$listener" | tr -d ' ')" == "$pid" ]] &&
      curl -fsS --max-time 2 "$url" > /dev/null; then return 0; fi
    sleep .5
  done
  return 1
}

echo "Chat jitter output in $out"
if [[ "$(timeout 5 psql "${pg_args[@]}" -XAt -d postgres -c \
  'SELECT rolcreatedb OR rolsuper FROM pg_roles WHERE rolname = current_user' 2>/dev/null || true)" == t ]]; then
  export LATENCY_RIG_DATABASE_URL="postgresql://localhost/$db?host=%2Fvar%2Frun%2Fpostgresql"
else
  # The shared local PostgreSQL role may be read-only. Use a private instance
  # with a random password for loopback TCP and a socket inside a private dir.
  pg_bin="$(pg_config --bindir)"
  pg_dir="$(mktemp -d /tmp/beeline-chat-jitter-pg.XXXXXXXX)"
  run_step 45 "$pg_bin/initdb" -D "$pg_dir/data" -U chat_jitter --auth-local=trust --auth-host=scram-sha-256 > "$logs/postgres-init.log" 2>&1
  run_step 25 "$pg_bin/pg_ctl" -D "$pg_dir/data" -l "$logs/postgres.log" -t 20 \
    -o "-h 127.0.0.1 -p $private_port -k $pg_dir" start
  PGPASSWORD="$(timeout 10 openssl rand -hex 24)"
  echo "ALTER ROLE chat_jitter PASSWORD '$PGPASSWORD';" |
    timeout 10 psql -X -q -v ON_ERROR_STOP=1 -h "$pg_dir" -p "$private_port" -U chat_jitter -d postgres
  export PGPASSWORD
  pg_args=(-h 127.0.0.1 -p "$private_port" -U chat_jitter -w)
  export LATENCY_RIG_DATABASE_URL="postgresql://chat_jitter:$PGPASSWORD@127.0.0.1:$private_port/$db"
fi
export DATABASE_URL="$LATENCY_RIG_DATABASE_URL" MIGRATION_DATABASE_URL="$LATENCY_RIG_DATABASE_URL"
if [[ "$(timeout 10 psql "${pg_args[@]}" -XAt -d postgres -c "SELECT 1 FROM pg_database WHERE datname = '$db'")" == 1 ]]; then
  echo "Database already exists: $db" >&2
  exit 1
fi
owns_db=true
run_step 20 createdb "${pg_args[@]}" --maintenance-db=postgres "$db"

echo 'Building, migrating and seeding the local fixture'
run_step 360 npm exec -- turbo run build --filter=@beeline/server... --concurrency=2 > "$logs/build.log" 2>&1
run_step 240 npm run migrate -w @beeline/server > "$logs/migrate.log" 2>&1
run_step 120 node packages/scripts/latency-rig/seed-local.mjs > "$logs/seed.log" 2>&1

# Use a separate seeded Room with a thread in each capture, so sends and
# unread markers from an earlier capture cannot change the next baseline.
timeout -k 2 20 psql "${pg_args[@]}" -X -v ON_ERROR_STOP=1 -d "$db" > "$logs/jitter-seed.log" 2>&1 <<'SQL'
BEGIN;
INSERT INTO identity_external_links(provider,subject,identity_id,issuer,audience,provider_login)
SELECT 'github','local-chat-jitter-sender',id,'https://github.com','beeline','chat-jitter-sender'
FROM identities WHERE handle='web-rig-peer';

INSERT INTO messages(id,room_id,author_id,text,created_at)
SELECT md5('chat-jitter-history-' || r.id || n), r.id, r.created_by,
  'Jitter history row ' || n || E'\n\n' ||
    repeat(E'This fixture paragraph gives the reader a stable row to anchor.\n\n', 5),
  now() - interval '10 minutes' + n * interval '1 second'
FROM rooms r CROSS JOIN generate_series(1,36) n
WHERE r.name IN ('web-open-corner', 'web-close-corner', 'web-approve-merge');
COMMIT;
SQL

if [[ -z "$web" ]]; then
  web="$out/web"
  echo 'Exporting the web bundle'
  cd apps/mobile
  EXPO_NO_DOTENV=1 EXPO_PUBLIC_BUZZY_MONOLITH_URL="$PUBLIC_ORIGIN" \
    run_step 900 ./node_modules/.bin/expo export --clear --platform web --max-workers 2 --output-dir "$web" > "$logs/export.log" 2>&1
  cd "$repo"
fi

timeout -k 5 1800 node apps/server/dist/index.js > "$logs/server.log" 2>&1 &
server_pid=$!
timeout -k 5 1800 node packages/scripts/latency-rig/web-serve.mjs "$web" > "$logs/web.log" 2>&1 &
web_pid=$!
if ! wait_for_server "$server_pid" "$PORT" "$PUBLIC_ORIGIN/healthz" ||
   ! wait_for_server "$web_pid" "$LATENCY_RIG_WEB_PORT" "$CHAT_JITTER_WEB_ORIGIN"; then
  echo "Fixture failed to start. See $logs." >&2
  exit 1
fi

if [[ -z "${CHROME:-}" ]] && command -v google-chrome >/dev/null; then
  CHROME="$(command -v google-chrome)"
  export CHROME
fi
status=0
for capture in mobile-dark mobile-light desktop-dark; do
  if ! run_step 240 node apps/mobile/scripts/measure-chat-jitter-web.mjs \
    --mode "${capture%-*}" --scheme "${capture#*-}" --out "$out/$capture" "${strict[@]}"; then
    echo "Capture $capture failed or reported strict-mode anomalies" >&2
    status=1
  fi
done
exit "$status"
