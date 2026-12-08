# Production raw log collectors

The collectors on squire poll Fly for `beeline-server`, `beeline-free-agents`
and `beeline-voice-livekit`. They write daily logs to
`~/.local/share/beeline-log-walk/raw/<app>/<UTC date>.log` and keep eight days.

The host user's Trusty Squire broker must be connected to the owner vault and
serve `~/.trusty-squire/mcp.sock`. The collectors use the `fly / org-deploy`
vault reference. Squire injects the Fly value into each request to
`api.fly.io` or `api.machines.dev`. The unit runs under the same host user as
the broker and needs no Fly credentials in its environment or on disk.

Run `bash packages/scripts/log-walk/install-host.sh` as the host user to
install or update the units. It checks out `main` at
`~/.local/share/beeline-log-walk/token-checkout`, installs the units, and
restarts the collectors. The units depend on the existing
`trusty-squire-broker.service`.

Live collectors request one page per app every fifteen seconds. They start at
Fly's current tail on first install and save the pagination cursor after
writing each page so a restart can resume. The hidden event index retains
Fly identities across restarts and backfill. Daily log lines still use
whole-second UTC timestamps, so distinct events can look identical in the
archive. When logs stay stale, the collector
checks whether a Fly Machine is running. It rechecks idle apps every minute
and gives a waking app a fresh window. Adjust the freshness window and
inventory interval with `LOG_COLLECT_MAX_AGE_SECONDS` and
`LOG_COLLECT_MACHINE_POLL_SECONDS`.

Broker failures go to the journal and the app's `collector.err`. systemd
retries after thirty seconds. Vault refusals and HTTP 401 or 403 leave the unit
failed until an operator corrects the authorization and restarts it. On HTTP
429, log requests back off from thirty seconds up to five minutes, honoring a
longer `Retry-After` from Fly. A rate-limited inventory check delays both polls
by at least thirty seconds.

After live collection resumes, backfill from an exact UTC timestamp by
running the collector from the installed checkout as the host user.

```sh
base=~/.local/share/beeline-log-walk
"$base/token-checkout/packages/scripts/log-walk/collect.sh" beeline-server "$base/raw" \
  --backfill-from 2026-12-07T04:59:47Z
```

Backfill requests one page every five seconds until it reaches the live log
watermark. It merges completed days with the archive and reports the timestamp
range Fly returned. The live collector keeps polling during backfill.
For a host command grant with a time limit, start the same command with
`systemd-run --user --unit=beeline-log-backfill-server --property=Type=exec`.
Read the final coverage from that unit's journal.

Run `bash packages/scripts/log-walk/test-collect.sh` to test socket failures,
authorization, pagination and freshness against a simulated broker. Run
`bash packages/scripts/log-walk/test-systemd.sh` with a running user manager
to test the restart policy and host installer.
