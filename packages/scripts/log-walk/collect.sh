#!/usr/bin/env bash
# Stream one Fly app's logs into <raw>/<app>/<UTC date>.log, forever.
# Fly keeps only ~100 lines of history, so the walk needs this running.
# Usage: collect.sh <fly-app> <raw-dir>   (systemd: beeline-log-collector@<app>.service)
set -u
set +x
app="$1"
dir="$2/$app"
mkdir -p "$dir" || exit 1
errors="$dir/collector.err"
# Keep the file to the newest 1000 lines past 1 MB.
report() {
  local size
  printf '%s\n' "$1" >&2
  printf '%s %s\n' "$(date -u +%FT%TZ)" "$1" >> "$errors" 2>/dev/null || return 0
  size="$(stat -c %s -- "$errors" 2>/dev/null)" || return 0
  if (( size > 1048576 )); then
    tail -n 1000 -- "$errors" > "$errors.tmp" && mv -f -- "$errors.tmp" "$errors"
  fi
}

auth_failed() {
  report "Fly authentication failed for $app: $1"
  exit 77
}

credential="${CREDENTIALS_DIRECTORY:-}/fly-api-token"
if [[ -z ${CREDENTIALS_DIRECTORY:-} ]] || ! token=$(<"$credential") 2>/dev/null ||
  [[ $token != *[![:space:]]* || $token == *$'\n'* ]]; then
  auth_failed 'the stored deploy token is missing, unreadable, or invalid'
fi

export NO_COLOR=1
flyctl="${LOG_COLLECT_FLYCTL:-flyctl}"
window="${LOG_COLLECT_WINDOW_SECONDS:-600}"
grace="${LOG_COLLECT_KILL_AFTER_SECONDS:-30}"
pause="${LOG_COLLECT_PAUSE_SECONDS:-5}"
max_age="${LOG_COLLECT_MAX_AGE_SECONDS:-900}"
machine_poll="${LOG_COLLECT_MACHINE_POLL_SECONDS:-60}"
if [[ ! $max_age =~ ^[1-9][0-9]*$ || ! $machine_poll =~ ^[1-9][0-9]*$ ]]; then
  report 'The log freshness limit and machine poll interval must be positive integers.'
  exit 1
fi
started_at="$(date +%s)"

stream_logs() {
  local failure status
  # Pass stdout through fd 3 and classify stderr without storing Fly's response.
  # Keep Fly in the worker's process group so the parent can stop it on failure.
  failure=$(
    CI=1 FLY_ACCESS_TOKEN="$token" LC_ALL=C timeout --foreground --verbose -k "$grace" "$window" "$flyctl" logs -a "$app" 2>&1 >&3 3>&- |
      awk '
        /^timeout: sending signal TERM to command / { timed_out = 1 }
        {
          line = tolower($0)
          if (line ~ /session (has )?expired|unauthorized|unauthenticated|forbidden/ ||
              line ~ /authentication (failed|required)|not (authenticated|authori[sz]ed|logged in)/ ||
              line ~ /invalid (access |api )?token|token (is )?(invalid|expired|revoked)|no (access |auth )?token/ ||
              line ~ /fly(ctl)? auth login|(^|[^[:alnum:]])(401|403)([^[:alnum:]]|$)/) auth = 1
        }
        END { if (auth) print "auth"; else if (timed_out) print "timeout" }'
    exit "${PIPESTATUS[0]}"
  )
  status=$?
  if [[ $failure == auth ]]; then
    return 77
  fi
  # Only the collector's own deadline makes a disconnect an expected rotation.
  if [[ $failure == timeout && ( $status == 124 || $status == 137 ) ]]; then
    return 0
  fi
  report "Fly log stream for $app ended with status $status."
  return 1
}

latest_raw_timestamp() {
  local day timestamp
  local days=("$dir"/20*.log)
  for (( day=${#days[@]} - 1; day >= 0; day-- )); do
    timestamp="$(tac -- "${days[day]}" | awk '$1 ~ /^20[0-9][0-9]-/ { print $1; exit }')"
    if [[ -n $timestamp ]]; then
      printf '%s\n' "$timestamp"
      return
    fi
  done
}

running_machines() {
  local inventory
  inventory=$(CI=1 FLY_ACCESS_TOKEN="$token" timeout --foreground -k 2 10 \
    "$flyctl" machine list --app "$app" --json 2>/dev/null) || return 1
  jq -er 'if type == "array" and all(.[]; (.state | type) == "string")
          then any(.[]; .state == "started") | tostring else empty end' <<< "$inventory" 2>/dev/null
}

watch_freshness() {
  local first_check=true idle=false last='' last_at="$started_at" timestamp age remaining running
  while true; do
    timestamp="$(latest_raw_timestamp)"
    if [[ -n $timestamp && $timestamp > "$last" ]]; then
      last="$timestamp"
      last_at="$(date -u -d "$last" +%s)" || return 1
    fi
    age=$(( $(date +%s) - last_at ))
    remaining=$(( max_age - age + 1 ))
    if (( remaining > 0 )); then
      idle=false
    elif [[ $first_check == true ]]; then
      # Give Fly up to 30 seconds to catch up after starting with stale files.
      remaining="$(awk -v window="$window" 'BEGIN { print (window > 0 && window < 30 ? window : 30) }')"
    else
      running=$(running_machines) || running=unknown
      # Retention may remove the newest log during the inventory check.
      timestamp="$(latest_raw_timestamp)"
      if [[ -n $timestamp && $timestamp > "$last" ]]; then
        continue
      fi
      case "$running" in
        false)
          idle=true
          remaining="$machine_poll"
          ;;
        true)
          if [[ $idle == false ]]; then
            report "Raw logs for $app are stale: $age seconds without a fresh entry while Fly Machines are running (limit $max_age seconds, last timestamp: ${last:-none})."
            return 1
          fi
          # Start a new freshness window when an idle app wakes up.
          idle=false
          last_at=$(date +%s)
          remaining="$max_age"
          ;;
        *)
          report "Raw logs for $app are stale (last timestamp: ${last:-none}); could not check whether Fly Machines are running."
          remaining="$machine_poll"
          ;;
      esac
    fi
    first_check=false
    sleep "$remaining" || return 1
  done
}

# mawk buffers piped input unless told otherwise; gawk has no such flag.
awk_flags=()
awk -W version 2>&1 | grep -q mawk && awk_flags=(-W interactive)
shopt -s nullglob

collect_forever() {
  local last
  local -a result
  while true; do
    # Skip timestamps already written when Fly replays its buffered logs.
    last="$(latest_raw_timestamp)"
    # Reconnect every window in case the stream hangs silently. flyctl can catch
    # SIGTERM and never exit (2026-10-31: wedged for two days), so -k kills it.
    stream_logs 3>&1 \
      | sed -u 's/\x1b\[[0-9;]*m//g' \
      | awk "${awk_flags[@]}" -v dir="$dir" -v last="$last" '
          $1 ~ /^20[0-9][0-9]-/ { if ($1 <= last) next; f = dir "/" substr($1, 1, 10) ".log" }
          f == "" { next }
          # Lines without a timestamp (proxy error details) go to the current day file.
          { print >> f; fflush(f) }'
    result=("${PIPESTATUS[@]}")
    if [[ ${result[0]} == 77 ]]; then
      auth_failed 'Fly rejected the stored deploy token for this app'
    fi
    if (( result[1] != 0 || result[2] != 0 )); then
      report "Could not write raw logs for $app (sed status ${result[1]}, awk status ${result[2]})."
      return 1
    fi
    if (( result[0] != 0 )); then
      return 1
    fi
    # Keep 8 days.
    find "$dir" -name '*.log' -mtime +8 -delete
    sleep "$pause"
  done
}

stream_pid=''
watchdog_pid=''
stop_jobs() {
  local pid
  for pid in "$watchdog_pid" "$stream_pid"; do
    if [[ -n $pid ]]; then
      kill -KILL -- "-$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null
}
trap stop_jobs EXIT
trap 'exit 1' USR1
trap 'exit 143' TERM
trap 'exit 130' INT

# Give each job a process group. The watchdog can interrupt the parent's wait
# and stop the entire stream pipeline without waiting for Fly's kill grace.
set -m
(set +m; collect_forever) &
stream_pid=$!
(
  set +m
  watch_freshness
  kill -USR1 "$$"
) &
watchdog_pid=$!
set +m
wait "$stream_pid"
