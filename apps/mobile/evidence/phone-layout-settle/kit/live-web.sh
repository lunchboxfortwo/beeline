#!/usr/bin/env bash
# Signed-in Mobile Web settle capture against a local @beeline/server.
# usage: live-web.sh <checkout> <name> <out root>
#   <checkout>  repository checkout to build the web app from (main or branch)
#   <name>      label for the capture folders, for example main or branch
# Creates a disposable beeline_latency_rig_* database, migrates and seeds it,
# starts the server and a static web server on loopback, signs in through the
# local /review/ link, and captures Bone (light) and Obsidian (dark).
# Every step has a timeout. On exit, both servers stop and the database drops.
set -euo pipefail
checkout="$(cd "$1" && pwd -P)"; name="$2"; out_root="$(mkdir -p "$3" && cd "$3" && pwd -P)"
kit="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repo="$(cd "$kit/../../../../.." && pwd -P)"
db="beeline_latency_rig_phone_settle_$$"
export LATENCY_RIG_DATABASE_URL="postgresql://localhost/${db}?host=%2Fvar%2Frun%2Fpostgresql"
export DATABASE_URL="$LATENCY_RIG_DATABASE_URL" MIGRATION_DATABASE_URL="$LATENCY_RIG_DATABASE_URL"
BEELINE_REVIEW_SECRET="phone-settle-local-review-$(openssl rand -hex 8)"
export BEELINE_REVIEW_SECRET
export NODE_ENV=development HOST=127.0.0.1 PORT=9180 BEELINE_SERVER_MACHINES=1
export PUBLIC_ORIGIN="http://127.0.0.1:9180" BEELINE_WEB_APP_ORIGINS="http://127.0.0.1:9182"
export BEELINE_AUTH_TENANTS_JSON='[{"host":"127.0.0.1:9180","community":"latency-rig","roomCommunityIds":["latency-rig"],"origin":"http://127.0.0.1:9180"}]'
export BEELINE_AUTH_OIDC_ISSUER="$PUBLIC_ORIGIN/unused-oidc" BEELINE_AUTH_OIDC_CLIENT_ID=latency-rig
export BEELINE_AUTH_OIDC_AUTHORIZATION_ENDPOINT="$PUBLIC_ORIGIN/unused-authorize"
export BEELINE_AUTH_OIDC_TOKEN_ENDPOINT="$PUBLIC_ORIGIN/unused-token"
export BEELINE_AUTH_OIDC_JWKS_URI="$PUBLIC_ORIGIN/unused-jwks" BEELINE_AUTH_ALLOW_INSECURE_OIDC=true
web="$out_root/web-$name"; logs="$out_root/logs-$name"; mkdir -p "$logs"
server_pid=""; static_pid=""
cleanup() {
  [[ -z "$static_pid" ]] || kill "$static_pid" 2>/dev/null || true
  [[ -z "$server_pid" ]] || kill "$server_pid" 2>/dev/null || true
  wait 2>/dev/null || true
  timeout 60 dropdb --if-exists -h /var/run/postgresql "$db" || echo "could not drop $db" >&2
}
trap cleanup EXIT INT TERM

timeout 30 createdb -h /var/run/postgresql "$db"
(cd "$repo" && timeout 300 npm run migrate -w @beeline/server) > "$logs/migrate.log" 2>&1
(cd "$repo" && timeout 120 node packages/scripts/latency-rig/seed-local.mjs) > "$logs/seed.log" 2>&1
(cd "$checkout/apps/mobile" && EXPO_PUBLIC_BUZZY_MONOLITH_URL="$PUBLIC_ORIGIN" \
  timeout 900 npx expo export --platform web --max-workers 2 --output-dir "$web") > "$logs/export.log" 2>&1

(cd "$repo/apps/server" && exec timeout 1800 node --import tsx src/index.ts) > "$logs/server.log" 2>&1 &
server_pid=$!
timeout 1800 node "$repo/apps/mobile/evidence/corner-list-live/proof-kit/serve-web.mjs" "$web" > "$logs/static.log" 2>&1 &
static_pid=$!
for _ in $(seq 60); do curl -fsS -m 2 "$PUBLIC_ORIGIN/healthz" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS -m 2 "$PUBLIC_ORIGIN/healthz" >/dev/null

for scheme in light dark; do
  timeout 240 node "$kit/capture-live-web.mjs" "$repo/node_modules/playwright/index.mjs" \
    "${CHROME:-/usr/bin/google-chrome}" http://127.0.0.1:9182 "$BEELINE_REVIEW_SECRET" "$scheme" \
    "$out_root/live-web-$name-$scheme"
done
