#!/usr/bin/env bash
set -euo pipefail

collector="$(dirname "${BASH_SOURCE[0]}")/collect.sh"
scratch="$(mktemp -d)"
broker_pid=''
cleanup() {
  if [[ -n $broker_pid ]]; then
    kill "$broker_pid" 2>/dev/null || true
    wait "$broker_pid" 2>/dev/null || true
  fi
  rm -r -- "$scratch"
}
trap cleanup EXIT

mkdir -p "$scratch/host/.trusty-squire" "$scratch/session"
export LOG_COLLECT_SQUIRE_SOCKET="$scratch/host/.trusty-squire/mcp.sock"
export LOG_COLLECT_PAUSE_SECONDS=0.1
export LOG_COLLECT_BACKFILL_PAUSE_SECONDS=0.1
export LOG_COLLECT_STARTUP_GRACE_SECONDS=0.2
export LOG_COLLECT_MACHINE_POLL_SECONDS=0.2
export LOG_COLLECT_AUTH_GRACE_SECONDS=0.25
app=test-app
outage="$(date -u -d '2 hours ago' +%FT%TZ)"
old="$(date -u -d '20 minutes ago' +%FT%TZ)"
fresh="$(date -u +%FT%TZ)"

expect_exit() {
  local expected="$1" limit="$2" root="$3" status=0
  shift 3
  timeout "$limit" bash "$collector" "$app" "$root" "$@" 2>"$scratch/stderr" || status=$?
  if [[ $status != "$expected" ]]; then
    printf 'Expected collector exit %s, got %s\n' "$expected" "$status" >&2
    cat "$scratch/stderr" >&2
    exit 1
  fi
}

expect_error() {
  grep -Fq "$2" "$1/$app/collector.err"
  grep -Fq "$2" "$scratch/stderr"
  if grep -Fq 'private response detail' "$1/$app/collector.err" "$scratch/stderr"; then
    printf 'The collector printed private broker response details.\n' >&2
    exit 1
  fi
}

seed_log() {
  local root="$1" stamp="$2"
  mkdir -p "$root/$app"
  printf '%s seed line\nuntimestamped detail\n' "$stamp" >"$root/$app/${stamp:0:10}.log"
}

expect_exit 124 0.7 "$scratch/down"
expect_error "$scratch/down" 'Trusty Squire broker is unavailable or timed out. Retrying in 30 seconds.'

python3 - "$scratch" "$outage" "$old" "$fresh" <<'PY' &
import calendar
import json
import os
import socketserver
from pathlib import Path
import sys
import time

root, outage, old, fresh = Path(sys.argv[1]), *sys.argv[2:]

def nanos(stamp):
    return calendar.timegm(time.strptime(stamp, "%Y-%m-%dT%H:%M:%SZ")) * 10**9

def entry(stamp, fraction, msg):
    return {"attributes": {
        "timestamp": f"{stamp[:-1]}.{fraction}Z", "region": "iad",
        "instance": "test", "level": "info", "message": f" {msg}",
        "meta": {"event": {"provider": "app"}},
    }}

class Broker(socketserver.StreamRequestHandler):
    def handle(self):
        # The timed observation can stop a collector mid-request.
        try:
            self.exchange()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def reply(self, request, result):
        self.wfile.write((json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}) + "\n").encode())

    def exchange(self):
        assert self.rfile.readline() == b"beeline-log-collector\n"
        init = json.loads(self.rfile.readline() or b"null")
        if init is None:
            return
        assert init["method"] == "initialize"
        self.reply(init, {"protocolVersion": "2024-11-05"})
        initialized = self.rfile.readline()
        request = self.rfile.readline()
        if not request:
            return
        assert json.loads(initialized)["method"] == "notifications/initialized"
        request = json.loads(request)
        assert request["method"] == "tools/call"
        assert request["params"]["name"] == "use_credential"
        args = request["params"]["arguments"]
        assert args["reference"].startswith("vault://")
        http = args["http"]
        mode = (root / "mode").read_text().strip()
        status = 200
        headers = {}
        url = http["url"]
        app = url.split("/")[-2]
        assert app in {"test-app", "beeline-server", "beeline-free-agents", "beeline-voice-livekit"}
        if url == f"https://api.machines.dev/v1/apps/{app}/machines":
            assert http["headers"]["Authorization"] == "Bearer ${SECRET}"
            state = (root / "machine-state").read_text().strip()
            health = (root / "machine-health").read_text().strip()
            if state == "retire":
                target = Path((root / "retire-target").read_text().strip())
                target.rename(target.with_suffix(".retired"))
                state = "started"
            body = [{"state": state}] if state else []
            if body and health:
                body[0]["checks"] = [{"name": "health", "status": health}]
            if state == "invalid":
                body = {"state": "stopped"}
            if mode == "inventory-refused":
                status = 403
                body = {"error": "private response detail"}
        else:
            assert url == f"https://api.fly.io/api/v1/apps/{app}/logs"
            assert http["headers"]["Authorization"] == "${SECRET}"
            cursor = http["query"].get("next_token", "")
            with (root / "calls").open("a") as calls:
                print(cursor or "initial", file=calls)
            call_count = len((root / "calls").read_text().splitlines())
            if mode == "refused" or (mode == "refused-once" and call_count == 1):
                self.reply(request, {"isError": True, "content": [
                    {"type": "text", "text": "host_not_allowed: private response detail"}
                ]})
                return
            if mode == "timeout-twice" and call_count <= 2:
                self.rfile.read(1)  # Withhold the response until the collector times out.
                return
            if mode in ("catch-up", "repeat-stale") and call_count == 1:
                time.sleep(0.3)  # The first page arrives after the startup freshness grace.
            records = []
            if mode in ("401", "403", "429", "502"):
                status = int(mode)
                if status == 429:
                    headers["Retry-After"] = "120"
            elif mode == "replay":
                first = str(nanos(fresh) + 1)
                second = str(nanos(fresh) + 2)
                records.append(entry(fresh, "000000001", "same message"))
                if cursor:
                    records.append(entry(fresh, "000000002", "same message"))
                cursor = second if cursor else first
            elif mode == "backfill":
                if cursor == str(nanos(old)):
                    records = [entry(old, "000000001", "historical")]
                    cursor = str(nanos(old) + 1)
                elif cursor == str(nanos(old) + 1):
                    records = [entry(old, "000000001", "historical"),
                               entry(old, "000000002", "historical")]
                    cursor = str(nanos(old) + 2)
                elif cursor == str(nanos(old) + 2):
                    records = [entry(fresh, "000000001", "same message"),
                               entry(fresh, "000000002", "same message")]
                    cursor = str(nanos(fresh) + 2)
            elif mode == "catch-up":
                if cursor == str(nanos(outage)):
                    records = [entry(outage, "000000001", "oldest backlog record")]
                    cursor = str(nanos(outage) + 1)
                elif cursor == str(nanos(outage) + 1):
                    records = [entry(outage, "000000002", "next backlog record in the same second")]
                    cursor = str(nanos(outage) + 2)
                elif cursor == str(nanos(outage) + 2):
                    records = [entry(old, "000000001", "last backlog record")]
                    cursor = str(nanos(old) + 1)
                elif cursor == str(nanos(old) + 1):
                    records = [entry(fresh, "000000001", "live tail")]
                    cursor = str(nanos(fresh) + 1)
            elif mode == "repeat-stale":
                records = [entry(old, "000000001", "repeated stale record")]
                cursor = str(nanos(old) + 1)
            elif mode in ("recover", "refused-once", "timeout-twice") and not cursor:
                records = [entry(fresh, "000000001", "recovered")]
                cursor = str(nanos(fresh) + 1)
            body = {"data": records, "meta": {"next_token": cursor}}
            if status != 200:
                body = {"error": "private response detail"}
        response = {"response": {"status": status, "body": json.dumps(body),
                                 "headers": headers, "truncated": False}}
        if mode == "replay":
            self.reply(request, {"content": [{"type": "text", "text": json.dumps(response)}]})
        else:
            self.reply(request, {"structuredContent": response})

with socketserver.UnixStreamServer(os.environ["LOG_COLLECT_SQUIRE_SOCKET"], Broker) as server:
    server.serve_forever()
PY
broker_pid=$!
for ((try = 0; try < 30; try++)); do
  if [[ -S "$LOG_COLLECT_SQUIRE_SOCKET" ]]; then
    break
  fi
  sleep 0.05
done
test -S "$LOG_COLLECT_SQUIRE_SOCKET"
printf 'started\n' >"$scratch/machine-state"
: >"$scratch/machine-health"
day="${fresh:0:10}.log"

# Reproduction 14-15 Dec: a single refusal must leave the collector running.
printf 'refused-once\n' >"$scratch/mode"
: >"$scratch/calls"
expect_exit 124 1 "$scratch/refused-once"
expect_error "$scratch/refused-once" 'Trusty Squire refused the vaulted Fly request. Retrying in 0.25 seconds.'
grep -Fxq "$fresh app[test] iad [info] recovered" "$scratch/refused-once/$app/$day"

# Reproduction 14-15 Dec: drain a saved backlog even after startup grace expires.
printf 'catch-up\n' >"$scratch/mode"
: >"$scratch/calls"
seed_log "$scratch/catch-up" "$outage"
printf '%s000000000\n' "$(date -d "$outage" +%s)" >"$scratch/catch-up/$app/.cursor"
LOG_COLLECT_PAUSE_SECONDS=15 expect_exit 124 2 "$scratch/catch-up"
grep -Fxq "$outage app[test] iad [info] oldest backlog record" "$scratch/catch-up/$app/${outage:0:10}.log"
grep -Fxq "$outage app[test] iad [info] next backlog record in the same second" "$scratch/catch-up/$app/${outage:0:10}.log"
grep -Fxq "$old app[test] iad [info] last backlog record" "$scratch/catch-up/$app/${old:0:10}.log"
grep -Fxq "$fresh app[test] iad [info] live tail" "$scratch/catch-up/$app/$day"
test "$(cat "$scratch/catch-up/$app/.cursor")" = "$(date -d "$fresh" +%s)000000001"
test "$(wc -l <"$scratch/calls")" -eq 4
test ! -s "$scratch/stderr"

printf 'repeat-stale\n' >"$scratch/mode"
: >"$scratch/calls"
seed_log "$scratch/repeat-stale" "$old"
expect_exit 1 3 "$scratch/repeat-stale"
expect_error "$scratch/repeat-stale" 'while Fly Machines are running'
test "$(wc -l <"$scratch/calls")" -ge 2
test "$(grep -Fxc "$old app[test] iad [info] repeated stale record" "$scratch/repeat-stale/$app/${old:0:10}.log")" -eq 1

# Shorten the socket deadline and retry waits for two real read timeouts.
printf 'timeout-twice\n' >"$scratch/mode"
: >"$scratch/calls"
seed_log "$scratch/timeout-twice" "$old"
status=0
timeout 2 python3 - "$(dirname "$collector")/collect.py" "$app" "$scratch/timeout-twice" \
  2>"$scratch/stderr" <<'PY' || status=$?
import runpy
import sys

sys.argv = sys.argv[1:]
main = runpy.run_path(sys.argv[0])["main"]
main.__globals__.update(BROKER_TIMEOUT=0.15, RETRY_START=0.1, RETRY_MAX=0.2)
sys.exit(main())
PY
test "$status" -eq 124
for delay in 0.1 0.2; do
  expect_error "$scratch/timeout-twice" "Trusty Squire broker is unavailable or timed out. Retrying in $delay seconds."
done
grep -Fxq "$fresh app[test] iad [info] recovered" "$scratch/timeout-twice/$app/$day"

# RS-1: the collector follows the host account's socket with a private HOME.
printf '403\n' >"$scratch/mode"
status=0
timeout 3 env -u LOG_COLLECT_SQUIRE_SOCKET HOME="$scratch/session" python3 - \
  "$(dirname "$collector")/collect.py" "$scratch" "$app" 2>"$scratch/stderr" <<'PY' || status=$?
from pathlib import Path
import runpy
import sys
from types import SimpleNamespace
from unittest.mock import patch

collector, scratch, app = sys.argv[1:]
sys.argv = [collector, app, str(Path(scratch) / "review-session")]
with patch("pwd.getpwuid", return_value=SimpleNamespace(pw_dir=str(Path(scratch) / "host"))):
    runpy.run_path(collector, run_name="__main__")
PY
test "$status" -eq 77
expect_error "$scratch/review-session" 'rejected authorization (HTTP 403)'

for kind in 401 403 refused inventory-refused; do
  printf '%s\n' "$kind" >"$scratch/mode"
  : >"$scratch/calls"
  if [[ $kind == inventory-refused ]]; then
    seed_log "$scratch/$kind" "$old"
  fi
  expect_exit 77 3 "$scratch/$kind"
  test "$(wc -l <"$scratch/calls")" -ge 2
  expect_error "$scratch/$kind" 'Retrying in 0.25 seconds.'
  case "$kind" in
    refused) expect_error "$scratch/$kind" 'Trusty Squire refused the vaulted Fly request' ;;
    inventory-refused) expect_error "$scratch/$kind" 'rejected authorization (HTTP 403)' ;;
    *) expect_error "$scratch/$kind" "rejected authorization (HTTP $kind)" ;;
  esac
done

printf '502\n' >"$scratch/mode"
expect_exit 1 3 "$scratch/upstream"
expect_error "$scratch/upstream" 'Fly returned HTTP 502'

printf '429\n' >"$scratch/mode"
: >"$scratch/calls"
expect_exit 124 1 "$scratch/limited"
expect_error "$scratch/limited" 'Retrying in 120 seconds'
test "$(wc -l <"$scratch/calls")" -eq 1

printf 'replay\n' >"$scratch/mode"
expect_exit 124 1 "$scratch/replay"
test "$(grep -Fxc "$fresh app[test] iad [info] same message" "$scratch/replay/$app/$day")" -eq 2
cursor="$(cat "$scratch/replay/$app/.cursor")"
: >"$scratch/calls"
expect_exit 124 1 "$scratch/replay"
test "$(head -n1 "$scratch/calls")" = "$cursor"
test "$(wc -l <"$scratch/replay/$app/$day")" -eq 2

printf 'empty\n' >"$scratch/mode"
printf 'passing\n' >"$scratch/machine-health"
for app in beeline-server beeline-free-agents; do
  seed_log "$scratch/stale" "$old"
  expect_exit 1 3 "$scratch/stale"
  expect_error "$scratch/stale" "while Fly Machines are running (limit 900 seconds, last timestamp: $old)"
  test "$(wc -l <"$scratch/stale/$app/${old:0:10}.log")" -eq 2
done

# VOICE-IDLE: a healthy voice machine keeps collecting when the log page is empty.
app=beeline-voice-livekit
seed_log "$scratch/voice-healthy" "$old"
expect_exit 124 1 "$scratch/voice-healthy"
test ! -s "$scratch/stderr"
for health in critical ''; do
  printf '%s\n' "$health" >"$scratch/machine-health"
  seed_log "$scratch/voice-stale" "$old"
  expect_exit 1 3 "$scratch/voice-stale"
  expect_error "$scratch/voice-stale" 'while Fly Machines are running'
done
app=test-app

printf 'retire\n' >"$scratch/machine-state"
seed_log "$scratch/retention" "$old"
retired_log="$scratch/retention/$app/${old:0:10}.log"
printf '%s\n' "$retired_log" >"$scratch/retire-target"
expect_exit 1 3 "$scratch/retention"
test -f "${retired_log%.log}.retired"
expect_error "$scratch/retention" "last timestamp: $old"
printf 'started\n' >"$scratch/machine-state"

printf 'recover\n' >"$scratch/mode"
seed_log "$scratch/recover" "$old"
expect_exit 124 1 "$scratch/recover"
grep -Fxq "$fresh app[test] iad [info] recovered" "$scratch/recover/$app/$day"
test ! -s "$scratch/stderr"

printf 'empty\n' >"$scratch/mode"
seed_log "$scratch/idle" "$old"
for state in '' stopped; do
  printf '%s\n' "$state" >"$scratch/machine-state"
  expect_exit 124 0.7 "$scratch/idle"
  test ! -s "$scratch/stderr"
done
app=beeline-voice-livekit
seed_log "$scratch/idle" "$old"
expect_exit 124 0.7 "$scratch/idle"
test ! -s "$scratch/stderr"
app=test-app
printf 'invalid\n' >"$scratch/machine-state"
expect_exit 124 0.7 "$scratch/idle"
expect_error "$scratch/idle" 'could not check whether Fly Machines are running'

printf 'stopped\n' >"$scratch/machine-state"
seed_log "$scratch/waking" "$old"
(sleep 0.8; printf 'started\n' >"$scratch/machine-state") &
wake_pid=$!
LOG_COLLECT_MAX_AGE_SECONDS=1 expect_exit 1 4 "$scratch/waking"
wait "$wake_pid"
expect_error "$scratch/waking" 'while Fly Machines are running'

printf 'backfill\n' >"$scratch/mode"
seed_log "$scratch/backfill" "$old"
printf '%s app[test] iad [info] same message\n' "$fresh" >>"$scratch/backfill/$app/$day"
expect_exit 0 3 "$scratch/backfill" --backfill-from "$old"
expect_exit 0 3 "$scratch/backfill" --backfill-from "$old"
test "$(grep -Fxc "$old app[test] iad [info] historical" "$scratch/backfill/$app/${old:0:10}.log")" -eq 2
test "$(grep -Fxc "$fresh app[test] iad [info] same message" "$scratch/backfill/$app/$day")" -eq 2

# Backfill also overlaps a day with both identities already indexed live.
expect_exit 0 3 "$scratch/replay" --backfill-from "$old"
test "$(grep -Fxc "$fresh app[test] iad [info] same message" "$scratch/replay/$app/$day")" -eq 2

printf 'Collector socket, retry, pagination, backfill and freshness tests passed.\n'
