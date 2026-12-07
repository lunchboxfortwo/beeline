#!/usr/bin/env bash
set -euo pipefail

collector="$(dirname "${BASH_SOURCE[0]}")/collect.sh"
scratch="$(mktemp -d)"
trap 'rm -r -- "$scratch"' EXIT
mkdir "$scratch/credentials"
printf 'test token\n' > "$scratch/credentials/fly-api-token"
cat > "$scratch/flyctl" <<'FLYCTL'
#!/usr/bin/env bash
if [[ $1 == machines ]]; then
  printf '%s\n' "${TEST_FLY_MACHINES:-[{\"id\": \"m1\", \"state\": \"started\"}]}"
  exit 0
fi
if [[ -n ${TEST_FLY_LINE:-} ]]; then
  printf '%s\n' "$TEST_FLY_LINE"
fi
if [[ ${TEST_FLY_IGNORE_TERM:-} == 1 ]]; then
  trap '' TERM
fi
if [[ -n ${TEST_FLY_ERROR:-} ]]; then
  printf '%s\n' "$TEST_FLY_ERROR" >&2
fi
# A live stream runs until the collector's window ends it.
sleep "${TEST_FLY_WAIT:-60}"
exit "${TEST_FLY_EXIT:-0}"
FLYCTL
chmod +x "$scratch/flyctl"

export CREDENTIALS_DIRECTORY="$scratch/credentials"
export LOG_COLLECT_FLYCTL="$scratch/flyctl"
export LOG_COLLECT_KILL_AFTER_SECONDS=0.1
export LOG_COLLECT_PAUSE_SECONDS=0.1

app=test-app
old="$(date -u -d '20 minutes ago' +%FT%TZ)"
fresh="$(date -u +%FT%TZ)"

seed_log() {
  local root="$1" timestamp="$2"
  mkdir -p "$root/$app"
  printf '%s seed line\nuntimestamped detail\n' "$timestamp" > "$root/$app/${timestamp:0:10}.log"
}

expect_exit() {
  local expected="$1" time_limit="$2" window="$3" root="$4" status=0
  LOG_COLLECT_WINDOW_SECONDS="$window" timeout "$time_limit" bash "$collector" "$app" "$root" \
    2> "$scratch/collector.err" || status=$?
  if [[ $status != "$expected" ]]; then
    printf 'Expected collector exit %s, got %s\n' "$expected" "$status" >&2
    cat "$scratch/collector.err" >&2
    exit 1
  fi
}

seed_log "$scratch/stale" "$old"
TEST_FLY_LINE="$old seed line" expect_exit 1 3 0.2 "$scratch/stale"
grep -Fq "Raw logs for $app are stale:" "$scratch/collector.err"
grep -Fq "last timestamp: $old" "$scratch/collector.err"
test "$(wc -l < "$scratch/stale/$app/${old:0:10}.log")" -eq 2

seed_log "$scratch/fresh" "$fresh"
expect_exit 124 1 0.2 "$scratch/fresh"
test ! -s "$scratch/collector.err"

seed_log "$scratch/recover" "$old"
TEST_FLY_LINE="$fresh recovered" expect_exit 124 1 0.2 "$scratch/recover"
test "$(grep -Fxc "$fresh recovered" "$scratch/recover/$app/${fresh:0:10}.log")" -eq 1

near_deadline="$(date -u -d '897 seconds ago' +%FT%TZ)"
seed_log "$scratch/silent" "$near_deadline"
# Rotate before the freshness deadline while Fly ignores SIGTERM. The
# freshness failure must beat both the kill grace and the reconnect pause.
TEST_FLY_WAIT=15 TEST_FLY_IGNORE_TERM=1 \
  LOG_COLLECT_KILL_AFTER_SECONDS=30 LOG_COLLECT_PAUSE_SECONDS=5 \
  expect_exit 1 9 1 "$scratch/silent"
grep -Fq "last timestamp: $near_deadline" "$scratch/collector.err"

# A stale app with no started machine is idle, not stalled: keep running.
seed_log "$scratch/idle" "$old"
TEST_FLY_MACHINES='[{"id": "m1", "state": "stopped"}]' expect_exit 124 3 0.2 "$scratch/idle"
test ! -s "$scratch/collector.err"
test ! -e "$scratch/idle/$app/collector.err"
# The stale report also lands in the app's collector.err for the log walk.
grep -Fq "Raw logs for $app are stale:" "$scratch/stale/$app/collector.err"

# A stream that ends or fails exits non-zero so systemd restarts the collector.
expect_stream_failure() {
  local expected="$1" root="$2" message="$3"
  seed_log "$root" "$fresh"
  expect_exit "$expected" 5 10 "$root"
  grep -Fq "$message" "$scratch/collector.err"
  grep -Fq "$message" "$root/$app/collector.err"
}
TEST_FLY_WAIT=0 expect_stream_failure 1 "$scratch/ended" "Fly log stream for $app ended"
TEST_FLY_WAIT=0 TEST_FLY_EXIT=2 \
  expect_stream_failure 1 "$scratch/failed" "Fly log stream for $app exited with status 2"
# Authentication failures keep exit 77 so systemd leaves the collector stopped.
TEST_FLY_WAIT=0 TEST_FLY_EXIT=1 TEST_FLY_ERROR='Error: your flyctl session has expired' \
  expect_stream_failure 77 "$scratch/auth" "Fly authentication failed for $app"

printf 'Collector freshness tests passed.\n'
