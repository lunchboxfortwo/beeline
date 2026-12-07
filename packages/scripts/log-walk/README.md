# Production raw log collectors

Fly keeps about 100 lines of log history. Three collectors on squire stream
`beeline-server`, `beeline-free-agents` and `beeline-voice-livekit` into daily
files. The daily report walk has been retired; these collectors remain live.

An operator with vault access stages the existing Fly org deploy token in
`~/.config/beeline-log-walk/fly-api-token` on squire as a single line, owned by
the host user with mode `0600`. systemd reads it on each collector start.

Run `bash packages/scripts/log-walk/install-host.sh` as the host user to install
or update all three collectors. It prepares their checkout of `main` at
`~/.local/share/beeline-log-walk/token-checkout`, writes their environment, and
installs, enables, and restarts their systemd units.

Raw logs land at
`~/.local/share/beeline-log-walk/raw/<app>/<UTC date>.log`.
Each app's `collector.err` and the systemd journal record collector failures.

`collect.sh` reconnects `flyctl logs` every ten minutes, forcibly terminating
streams that ignore SIGTERM. If the stream closes before that deadline, the
collector records the exit status and systemd restarts it.

The freshness check runs alongside the stream and uses `jq` to read Fly's
machine inventory when the newest raw entry is more than fifteen minutes old.
If a machine is running, the collector reports the last timestamp and exits for
systemd to restart it. If all machines are idle, it rechecks their state every
minute and gives a waking app a fresh collection window. A failed inventory
check is logged and retried. With an empty directory the freshness window starts
when the collector starts. After a restart with old files, Fly gets a short
chance to catch up. Set `LOG_COLLECT_MAX_AGE_SECONDS` and
`LOG_COLLECT_MACHINE_POLL_SECONDS` to adjust the timing.

Collectors keep eight days of logs. If Fly rejects the token or systemd cannot
load it, the affected service stays failed. Restart it after the credential is
repaired.

Run `bash packages/scripts/log-walk/test-systemd.sh` with a running user
manager to test the credential setup failure using a disposable service.
Run `bash packages/scripts/log-walk/test-collect.sh` to test stream exits and raw
log freshness with a simulated Fly stream and machine inventory.
