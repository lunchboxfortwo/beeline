#!/usr/bin/env bash
# Signed-in Android header capture against a local @beeline/server.
# usage: live-android.sh <out root> <adb host:port> <serial> <package> <url scheme> <name>=<apk> [<name>=<apk> ...]
# Each APK must be an instrumented build (kit/probe/instrument.py) made with
# EXPO_PUBLIC_BUZZY_MONOLITH_URL=http://127.0.0.1:9180, its own package and URL
# scheme, and cleartext traffic allowed; the device reaches the server through adb reverse.
# Creates a disposable beeline_latency_rig_* database, migrates and seeds it,
# starts the server, then installs each APK in turn (same package, replaced),
# signs in through beeline://review/ and captures Bone (light) and Obsidian (dark).
# The package is uninstalled at the end.
# Every step has a timeout. On exit, both servers stop and the database drops.
set -euo pipefail
out_root="$(mkdir -p "$1" && cd "$1" && pwd -P)"; hostport=$2 serial=$3 package=$4 url_scheme=$5; shift 5
adb=(/home/lunchbox/android-sdk/platform-tools/adb -H "${hostport%:*}" -P "${hostport#*:}" -s "$serial")
kit="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repo="$(cd "$kit/../../../../.." && pwd -P)"
db="beeline_latency_rig_phone_header_$$"
export LATENCY_RIG_DATABASE_URL="postgresql://localhost/${db}?host=%2Fvar%2Frun%2Fpostgresql"
export DATABASE_URL="$LATENCY_RIG_DATABASE_URL" MIGRATION_DATABASE_URL="$LATENCY_RIG_DATABASE_URL"
BEELINE_REVIEW_SECRET="phone-header-local-review-$(openssl rand -hex 8)"
export BEELINE_REVIEW_SECRET
export NODE_ENV=development HOST=127.0.0.1 PORT=9180 BEELINE_SERVER_MACHINES=1
export PUBLIC_ORIGIN="http://127.0.0.1:9180" BEELINE_WEB_APP_ORIGINS="http://127.0.0.1:9182"
export BEELINE_AUTH_TENANTS_JSON='[{"host":"127.0.0.1:9180","community":"latency-rig","roomCommunityIds":["latency-rig"],"origin":"http://127.0.0.1:9180"}]'
export BEELINE_AUTH_OIDC_ISSUER="$PUBLIC_ORIGIN/unused-oidc" BEELINE_AUTH_OIDC_CLIENT_ID=latency-rig
export BEELINE_AUTH_OIDC_AUTHORIZATION_ENDPOINT="$PUBLIC_ORIGIN/unused-authorize"
export BEELINE_AUTH_OIDC_TOKEN_ENDPOINT="$PUBLIC_ORIGIN/unused-token"
export BEELINE_AUTH_OIDC_JWKS_URI="$PUBLIC_ORIGIN/unused-jwks" BEELINE_AUTH_ALLOW_INSECURE_OIDC=true
logs="$out_root/logs"; mkdir -p "$logs"
server_pid=""
cleanup() {
  timeout 60 "${adb[@]}" uninstall "$package" >/dev/null 2>&1 || true
  timeout 60 "${adb[@]}" reverse --remove tcp:9180 >/dev/null 2>&1 || true
  [[ -z "$server_pid" ]] || kill "$server_pid" 2>/dev/null || true
  wait 2>/dev/null || true
  timeout 60 dropdb --if-exists -h /var/run/postgresql "$db" || echo "could not drop $db" >&2
}
trap cleanup EXIT INT TERM

timeout 30 createdb -h /var/run/postgresql "$db"
(cd "$repo" && timeout 300 npm run migrate -w @beeline/server) > "$logs/migrate.log" 2>&1
(cd "$repo" && timeout 120 node packages/scripts/latency-rig/seed-local.mjs) > "$logs/seed.log" 2>&1
(cd "$repo/apps/server" && exec timeout 1800 node --import tsx src/index.ts) > "$logs/server.log" 2>&1 &
server_pid=$!
for _ in $(seq 60); do curl -fsS -m 2 "$PUBLIC_ORIGIN/healthz" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS -m 2 "$PUBLIC_ORIGIN/healthz" >/dev/null

for pair in "$@"; do
  name="${pair%%=*}"; apk="${pair#*=}"
  timeout 300 "${adb[@]}" install -r "$apk" > "$logs/install-$name.log" 2>&1
  for scheme in ${SCHEMES:-light dark}; do
    timeout 600 python3 "$kit/capture-android-probe.py" "$hostport" "$serial" "$package" "$url_scheme" "$BEELINE_REVIEW_SECRET" "$scheme" \
      "$out_root/android-$name-$scheme" || echo "android-$name-$scheme: capture failed or left steps unverified" >&2
  done
done
