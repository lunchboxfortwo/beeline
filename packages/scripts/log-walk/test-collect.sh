#!/usr/bin/env bash
set -euo pipefail

collector="$(dirname "${BASH_SOURCE[0]}")/collect.sh"
scratch="$(mktemp -d)"
trap 'rm -r -- "$scratch"' EXIT
mkdir "$scratch/credentials"
printf 'test token\n' > "$scratch/credentials/fly-api-token"
cat > "$scratch/flyctl" <<'FLYCTL'
#!/usr/bin/env bash
if [[ $1 == machine && $2 == list ]]; then
  if [[ -f ${TEST_FLY_RETIRE_LOG:-} ]]; then
    mv -- "$TEST_FLY_RETIRE_LOG" "$TEST_FLY_RETIRE_LOG.retired"
  fi
  if [[ -n ${TEST_FLY_MACHINES:-} ]]; then
    printf '%s\n' "$TEST_FLY_MACHINES"
    exit 0
  fi
  if [[ -n ${TEST_FLY_MACHINE_STATE_FILE:-} ]]; then
    state=$(<"$TEST_FLY_MACHINE_STATE_FILE")
  else
    state=${TEST_FLY_MACHINE_STATE:-started}
  fi
  printf '[{"state":"%s"}]\n' "$state"
  exit 0
fi
if [[ -n ${TEST_FLY_LINE:-} ]]; then
  printf '%s\n' "$TEST_FLY_LINE"
fi
if [[ -n ${TEST_FLY_ERROR:-} ]]; then
  printf '%s\n' "$TEST_FLY_ERROR" >&2
fi
if [[ -n ${TEST_FLY_EXIT:-} ]]; then
  exit "$TEST_FLY_EXIT"
fi
if [[ ${TEST_FLY_IGNORE_TERM:-} == 1 ]]; then
  trap '' TERM
fi
exec sleep "${TEST_FLY_WAIT:-15}"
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
    2> "$scratch/stderr" || status=$?
  if [[ $status != "$expected" ]]; then
    printf 'Expected collector exit %s, got %s\n' "$expected" "$status" >&2
    cat "$scratch/stderr" >&2
    exit 1
  fi
}

for status in 124 137 0 42; do
  root="$scratch/exit-$status"
  TEST_FLY_EXIT="$status" TEST_FLY_LINE="$fresh before disconnect" expect_exit 1 3 1 "$root"
  grep -Fq "Fly log stream for $app ended with status $status" "$root/$app/collector.err"
  grep -Fq "Fly log stream for $app ended with status $status" "$scratch/stderr"
  grep -Fxq "$fresh before disconnect" "$root/$app/${fresh:0:10}.log"
done

TEST_FLY_EXIT=1 TEST_FLY_ERROR='HTTP 403 Forbidden: private error detail' expect_exit 77 3 1 "$scratch/auth"
grep -Fq "Fly authentication failed for $app" "$scratch/auth/$app/collector.err"
grep -Fq "Fly authentication failed for $app" "$scratch/stderr"
if grep -Fq 'private error detail' "$scratch/auth/$app/collector.err" "$scratch/stderr"; then
  printf 'Fly stderr leaked into collector diagnostics.\n' >&2
  exit 1
fi

seed_log "$scratch/stale" "$old"
TEST_FLY_LINE="$old seed line" expect_exit 1 3 0.2 "$scratch/stale"
grep -Fq "Raw logs for $app are stale:" "$scratch/stale/$app/collector.err"
grep -Fq "last timestamp: $old" "$scratch/stale/$app/collector.err"
test "$(wc -l < "$scratch/stale/$app/${old:0:10}.log")" -eq 2

older="$(date -u -d '2 days ago' +%FT%TZ)"
for retained in none older; do
  root="$scratch/retention-$retained"
  if [[ $retained == older ]]; then
    seed_log "$root" "$older"
  fi
  seed_log "$root" "$old"
  retired_log="$root/$app/${old:0:10}.log"
  # Retire the newest file during the running-machine inventory check.
  TEST_FLY_RETIRE_LOG="$retired_log" expect_exit 1 3 0.2 "$root"
  test -f "$retired_log.retired"
  grep -Fq "while Fly Machines are running" "$root/$app/collector.err"
  grep -Fq "last timestamp: $old" "$root/$app/collector.err"
done

seed_log "$scratch/fresh" "$fresh"
expect_exit 124 1 0.2 "$scratch/fresh"
test ! -s "$scratch/stderr"
test ! -s "$scratch/fresh/$app/collector.err"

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
grep -Fq "last timestamp: $near_deadline" "$scratch/silent/$app/collector.err"

seed_log "$scratch/idle" "$old"
TEST_FLY_MACHINE_STATE=stopped LOG_COLLECT_MACHINE_POLL_SECONDS=1 \
  expect_exit 124 2 0.2 "$scratch/idle"
test ! -s "$scratch/idle/$app/collector.err"

seed_log "$scratch/unknown" "$old"
TEST_FLY_MACHINES='{"state":"stopped"}' expect_exit 124 1 0.2 "$scratch/unknown"
grep -Fq 'could not check whether Fly Machines are running' "$scratch/unknown/$app/collector.err"

state_file="$scratch/machine-state"
printf 'stopped\n' > "$state_file"
seed_log "$scratch/waking" "$old"
(sleep 2; printf 'started\n' > "$state_file") &
wake_pid=$!
TEST_FLY_MACHINE_STATE_FILE="$state_file" LOG_COLLECT_MAX_AGE_SECONDS=2 LOG_COLLECT_MACHINE_POLL_SECONDS=1 \
  expect_exit 1 9 0.2 "$scratch/waking"
wait "$wake_pid"
grep -Fq "while Fly Machines are running" "$scratch/waking/$app/collector.err"

printf 'Collector stream and freshness tests passed.\n'
