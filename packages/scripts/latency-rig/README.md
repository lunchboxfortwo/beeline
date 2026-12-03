# Beeline latency rig

This tooling measures a locally seeded monolith and an Android release app. It
does not use a production Workspace. The fixture script rejects any database
whose URL is not loopback and whose name does not contain `latency_rig`.
`baseline-coverage.md` lists all 39 routes and 26 interactions, with a warm
Room sample and explicit unmeasured rows for the remaining cases.
`baseline-http-only.md` contains a separate
local server/proxy baseline; its HTTP times are not page or tap times.
`baseline-room-warm.md` records 20 steady-state warm Room opens on an
uncalibrated x86 emulator; those samples had zero prepaint requests.
`baseline-network-sweep.md` records 120 additional warm Room opens across
four configured RTT profiles, with the limits of that comparison.

## Current scope

- `seed-local.mjs` creates three signed-reviewer Workspaces with 1, 10, and 200
  Rooms. The 200-Room fixture has a 300-corner Room, 10,000 older activity rows,
  a 30-message visible window, and a 10,240-byte answer payload. It does not
  simulate a streaming agent turn. IDs are deterministic,
  and seeding is idempotent.
- `run-local.sh` migrates and starts the local monolith, plus `proxy.mjs` on
  loopback. `pg-probe.cjs` is a local-only Node preload that records every SQL
  statement, its operation, pool wait, row count, and serial interval even below
  the product's slow-operation logging threshold. It logs no SQL text or values.
- `proxy.mjs` records HTTP request/response **body** bytes and WebSocket
  **message payload** bytes. It
  supports RTT, jitter, bandwidth, and whole-request failure injection. A
  whole-request failure is **not** a packet-loss simulation. WebSocket propagation delays overlap across messages; only their byte
  serialization is queued. Earlier captures charged half an RTT per queued
  message and must not be compared with this corrected shaping. The proxy does not
  report header bytes, physical WebSocket frame counts, compressed wire bytes,
  retransmits, or TLS handshake cost.
- Phone operations on the live socket also produce separate `phone-request`
  start/reply spans. Read/write classification uses the shared
  `PHONE_READ_OPERATIONS` contract; the span's GET/POST value is a budget
  category, not an extra HTTP request. Request IDs become connection-scoped
  hashes; arguments, results, authentication frames and raw IDs are never
  logged by this instrumentation. Byte totals still come from the raw WS
  records once, without counting the logical spans again.
- `room-marks.mjs` extracts committed Room frames from the Android fixture probe from
  `adb logcat -v epoch`. `join.mjs` correlates device marks, proxy spans, and SQL
  spans for serial actions. The proxy adds an internal trace header to its
  local backend request; the SQL preload consumes it without echoing it in
  phone responses or live frames. `analyze.mjs` reports p50/p95/p99, prepaint HTTP
  count and serial depth, bytes, WebSocket messages, SQL statements/depth/pool
  wait, and budget verdicts. Missing routes fail a checked report.
- `routes.json` declares the cold request budget for every Expo route;
  `interactions.json` lists the launch interaction matrix. Warm routes have a
  zero-prepaint-request budget. `check-routes.mjs` fails when a new route lacks
  an explicit entry. Tap samples require one write, zero completed round trips
  before feedback, and zero follow-up GETs.

## Local run

Requires Node, PostgreSQL with local peer access, the Android SDK, and a
disposable emulator. Use a review secret generated only for this local server.
The server binds loopback and the proxy binds loopback; `10.0.2.2` reaches the
host from Android Emulator. Keep the server running while collecting samples.

```sh
export LATENCY_RIG_REVIEW_SECRET="$(openssl rand -hex 24)"
export LATENCY_RIG_RTT_MS=100
export LATENCY_RIG_JITTER_MS=12
export LATENCY_RIG_MBPS=10
bash packages/scripts/latency-rig/run-local.sh
```

`start-emulator.sh` creates a worktree-owned Android 35 AVD on `emulator-5580`,
without touching other lanes' devices. `build-local.sh` builds a **Hermes
release** APK against `http://10.0.2.2:8081`, with the existing release Room
trace enabled, an isolated OTA channel, and a throwaway signing key. The
existing sideload build patch permits cleartext LAN traffic in this local APK;
this HTTP build excludes TLS handshake cost and cannot substantiate a
production-wire claim. For TLS measurement, point the build at a trusted
`https://10.0.2.2:<port>` terminator on the disposable emulator. The proxy
accepts `LATENCY_RIG_TLS_CERT` and `LATENCY_RIG_TLS_KEY`, while keeping its
backend on loopback. Never use the production sideload key.

```sh
bash packages/scripts/latency-rig/start-emulator.sh &
adb -s emulator-5580 wait-for-device
bash packages/scripts/latency-rig/build-local.sh
adb -s emulator-5580 install -r apps/mobile/android/app/build/outputs/apk/release/app-release.apk
adb -s emulator-5580 shell am start -a android.intent.action.VIEW \
  -d "beeline://review/$LATENCY_RIG_REVIEW_SECRET" app.usebeeline/.MainActivity
bash packages/scripts/latency-rig/capture-room.sh
```

`capture-room.sh` repeats warm Room opens and writes a **Room-only** report.
It does not claim the 39-route launch baseline. Stop the dedicated AVD with
`packages/scripts/latency-rig/stop-emulator.sh` after capture.
`sweep-room.sh` drives 30 opens each at 50, 100, 200, and 300 ms configured
RTT, then writes `.local/rtt-sweep/summary.md`. Its 1% failure profile drops
whole requests, not individual packets.

On the current i9-10900K runner, the emulator starts in a user systemd CPU
scope at 200% of one host core. We first tried the published Geekbench 6
single-core score of [1744 for i9-10900K](https://browser.geekbench.com/processors/intel-core-i9-10900k)
and [800 for Galaxy A16 Exynos 1330](https://browser.geekbench.com/mobile-benchmarks):
800 / 1744 = 45.9%. A 46% **whole-emulator** quota made System UI
unresponsive, so that ratio is invalid as an emulator setting. Five warm Room
opens at 100% produced 268, 269, 271, 792 and 993 ms samples; at 200% they
produced 94, 121, 156, 229 and 232 ms. The default 200% is an operational
scenario selected to keep Android responsive, **not** an A15 calibration.
`LATENCY_RIG_CPU_QUOTA_PERCENT` overrides it; an unknown host refuses the
default. QEMU, Android scheduling, GPU and memory differ from a phone. Keep
that distinction in every report. A release device verdict needs a physical
A15-class Android cross-check or a comparable same-benchmark emulator result.

Collect logcat with `adb -s <serial> logcat -v epoch` while driving the app.
For Room first-frame samples:

```sh
node packages/scripts/latency-rig/room-marks.mjs logcat.txt moments.ndjson cold
node packages/scripts/latency-rig/join.mjs \
  --moments moments.ndjson \
  --proxy packages/scripts/latency-rig/local-proxy.ndjson \
  --sql packages/scripts/latency-rig/local-sql.ndjson \
  --out samples.ndjson
node packages/scripts/latency-rig/analyze.mjs \
  --input samples.ndjson --routes packages/scripts/latency-rig/routes.json \
  --interactions packages/scripts/latency-rig/interactions.json \
  --commit "$(git rev-parse HEAD)" --device '<device/CPU calibration>' \
  --network '<measured RTT and profile>' --out report.md --check
```

The opt-in APK also logs `[LATENCY_FRAME]` for root touch starts, frame
candidates, route commits, and content-ready route frames. Use
`route-marks.mjs logcat.txt moments.ndjson warm` to extract only explicit
content-ready route marks. It prefers a touch start within 1 s before the
navigation commit. Candidate marks are intentionally excluded: they do not
prove visible content or tap feedback. For a cold deep link, provide an
external launch-start timestamp; a route commit alone misses process start.

For another route or tap, supply one `moments.ndjson` record per sample:

```json
{"kind":"route","name":"/beeline/channels","variant":"cold","startMs":1000,"paintMs":1220,"endMs":1400}
```

`startMs`, `paintMs`, and `endMs` are epoch milliseconds from a device frame
probe; `paintMs` must be the first meaningful content frame. A tap sample uses
`kind:"tap"` and its first visible local feedback frame. The `endMs` window
must include its canonical server settlement if that metric is wanted. Capture
serial samples or provide a common trace ID; timestamp overlap alone cannot
attribute concurrent actions.

## Calibration and limits

For a per-device Room verdict, run `analyze.mjs --room-open-matrix --check --input samples.ndjson` on joined device samples. It requires (20) samples per cohort for retained focus, RAM hit, disk-only hit, cold and rapid revisit. Keep device and platform runs separate. A missing cohort fails completeness. Evidence must come from the corresponding cache setup. A generic warm visit cannot distinguish RAM and disk. The cold budget is p95 under (150 ms). Warm samples require next-frame completion and zero full reads throughout the sample window.

Room reads on WebSocket record entry to the message callback before parsing and a separate mark after the typed reply passes validation. WebSocket exposes whole messages. A native harness with a measured first-byte time can attach `wireFirstByteAt` to the local message event using the same monotonic clock as `performance.now()`. The trace omits the first-byte mark on standard sockets. The JS readiness mark is diagnostic only.

Historical HTTP captures used the following timing contract.

The release Room GET now returns its server processing time in `Server-Timing`.
The phone uses the winning request's native resource entry for request start,
response-header arrival and response completion, and separately records when
JavaScript handles the response. Older binaries without resource timing omit
the wire measurement; a delayed JavaScript callback is never a substitute for
native arrival. After the Room paints, the **existing** page-load
observation carries those two durations; it adds no network call. The server
stores `request-to-first-byte minus server processing` as
`operator_function_events.network_rtt_residual_ms`. This captures network,
Fly edge and connection setup in one upper-bound residual, without trying to
synchronize phone and server clocks. It does not capture radio packet RTT.
`js_response_delay_ms` stores JavaScript handling minus native body completion,
separating bridge/JS queue delay from both the network and body transfer. It is
an arrival-to-handling delay, not a CPU-utilization measurement. Both values
ride the same sampled page observation. Rows without a JS response delay can
come from legacy clients that measured header handling in JavaScript; exclude
those rows when deriving native wire timing.
Once that release has real traffic, export at least 20 content-free values
read-only and run `derive-rtt.mjs` on one JSON object per line:

```sql
SELECT network_rtt_residual_ms, js_response_delay_ms
FROM operator_function_events
WHERE function_name='page_load' AND network_rtt_residual_ms IS NOT NULL
  AND js_response_delay_ms IS NOT NULL
  AND created_at >= now()-interval '1 day'
ORDER BY id DESC LIMIT 1000;
```

Until then, 50/100/200/300 ms sweeps are scenarios, **not** measured production
RTT. Do not label an x86 emulator equivalent to an A15 phone based on the CPU
quota alone. Cross-check Hermes startup, JS execution, rendering and scrolling
against a physical A15-class Android before publishing a device verdict.

Room has a visit-scoped JS readiness marker and a separate Android fixture frame-commit probe. Some other routes now have
content-ready marks; others have only frame candidates, and tap feedback has
only frame candidates. Each candidate needs a visible-state probe before it
can be called the first meaningful frame. `uiautomator` visibility alone is
an imprecise upper bound. Exact physical bytes, negotiated compression, and
packet loss need an on-device packet capture. The report generator refuses
to fill unmeasured routes with static estimates.

Run `node packages/scripts/latency-rig/check-routes.mjs` and
`node --test packages/scripts/latency-rig/*.test.mjs` to validate route coverage and the
deterministic budget evaluator. Device capture runs on squire.
Nightly timing uses the squire emulator and standing-corner schedule documented
below. A full launch report still requires all route and interaction marks;
the nightly subset does not establish that broader budget. Missing required
subset cases fail closed.

Room request contracts also reject any star-prompt, Workspace, read-mark or
Room-list request starting before the native draw mark, even when the overall
request-count budget would allow it.

Those request budgets count HTTP and socket operations together. The report
retains the HTTP-only counters and adds `maxPrepaintRequestCount` and
`maxPrepaintRequestDepth` for the combined gate. Socket replies are matched by
request identity, including concurrent out-of-order replies. A required request
with no reply stays visible and fails rather than disappearing as zero work.
Postpaint housekeeping remains outside page/prepaint budgets. The local SQL
preload restores a per-message scope after a manual WebSocket upgrade, so
socket operations retain their request trace instead of appearing as unowned
background SQL. Timing failures and request-contract failures are reported
separately; a fast reaction with a bad request contract is not called over budget.

## Room opens with newly arrived messages

`room-arrival-cases.json` fixes the four warm-session entry/count combinations:
Room list or Android push tap, with one or five new messages. Each has a strict
450 ms p95 budget and requires at least 20 samples. `check-routes.mjs` validates
that matrix. The native probe matches a unique suffix of the expected newest message in
an on-screen text row above the composer. A Room-list preview or clipped byline
cannot finish a case. Missing visible targets fail instead of disappearing
from the statistics. Capture caps each attempt at five seconds and retains a
`timedOut` sample when the target does not paint. Its 5000 ms value is a
censored failure bound, not a measured paint; any timeout fails the verdict,
even when p95 would otherwise hide one failure in twenty.

`capture-arrivals.mjs` drives a leased disposable emulator and inserts messages
only into an explicitly supplied loopback `latency_rig` database. After signing
into the local fixture, select the **Latency Rig 200** Workspace. Set
`LATENCY_RIG_DEVICE` to the leased device and `LATENCY_RIG_DATABASE_URL` to that
fixture database, then run (JDK, Android 35 platform and build-tools 36.0.0 are required):

```sh
node packages/scripts/latency-rig/capture-arrivals.mjs latency-rig-output/arrivals
node packages/scripts/latency-rig/join.mjs \
  --moments latency-rig-output/arrivals/moments.ndjson \
  --proxy packages/scripts/latency-rig/local-proxy.ndjson \
  --sql packages/scripts/latency-rig/local-sql.ndjson \
  --out latency-rig-output/arrivals/samples.ndjson
node packages/scripts/latency-rig/analyze.mjs \
  --input latency-rig-output/arrivals/samples.ndjson \
  --room-cases packages/scripts/latency-rig/room-arrival-cases.json \
  --out latency-rig-output/arrivals/report.md --check
```

For a diagnostic capture of only one entry path, set `LATENCY_RIG_ENTRY=push`
or `room-list`. A subset still fails full-matrix coverage; it is not a passing
nightly run. The driver dismisses a Workspace overlay before arming list taps.

The capture brackets every sample with host/device clock anchors. `join.mjs`
converts device epochs to the host clock before attributing HTTP/SQL spans;
uncertain clocks or clock jumps fail closed. Native paint durations use one
device clock and remain independent of this conversion. Uncalibrated reports
cannot pass request contracts or advance the nightly baseline.

For a focused Hermes diagnosis, the same shell-protected fixture receiver
accepts `app.usebeeline.LATENCY_RIG_PROFILE` with `action=start` or `action=stop`.
Stop dumps `latency-profile.json` into the fixture app's external files directory.
These actions exist only in the emulator-only probe APK. Every frame captured
while profiling is marked; the arrival parser rejects it as acceptance evidence.
Run the normal unprofiled matrix again after any resulting fix.

The driver records the first open separately in `first-open.json` without a
cold-start verdict, then warms navigation and allows installation work to settle
for 30 seconds before collecting the warm-session matrix.

Room-list entries use an on-device `input tap` on the visible fixture row;
push entries use Android FCM tap extras on `PushNotificationActivity`, through
the same Expo response listener as a notification tap. Reports measure Activity
entry to the target text native frame commit; the removed native-response phase
is absent. Foreground JS in-app notices are not measured by this push-tap case.
This excludes delivery
by FCM and System UI notification-shade latency. Each fixture message is a short
single line with a unique id suffix, so five messages fit the unchanged landing.

`build-local.sh` enables a native frame-commit probe only for the disposable
emulator host URL. The Expo plugin is absent from ordinary builds and rejects
production URLs. Its receiver requires Android's shell-only DUMP permission.
The timer starts at native touch-up or push Activity entry. An existing draw
must contain a full line of the unique target text above the composer in the
same native navigation Screen, excluding the previous Room-list preview; the
[Android frame-commit callback](https://developer.android.com/reference/android/view/ViewTreeObserver#registerFrameCommitCallback(java.lang.Runnable)) ends the sample. No accessibility polling
or JavaScript callback ends this timer. Unsupported hardware rendering fails
closed. Frame submission is measured, rather than physical display scanout.

The earlier `ROOM_OPEN` frame extractor remains available for diagnostic
comparison. Two JS animation callbacks after applying a response are not proof
that its newest text is visible; those timings must not be presented as the
native arrival-case verdict.

`nightly-compare.mjs` reports capture validity, strict per-case budgets and
request contracts independently. `nightly-history.mjs` compares valid,
uncontended captures against a fixed first-valid p95 (>10% fails) and the
rolling median of the last seven valid uncontended nights (>20% fails).
`mergedPrs` requires a complete first-parent commit range from the measured
head through the last non-regressed valid night, excluding that reference.
The `--nightly` analyzer subset requires the four arrival cases, the existing
warm Room-open route, and send-text. Cold opens remain outside this nightly
gate. Every case requires 20 samples in the nightly comparison.

The nightly run is a **Jellybean-owned Beeline schedule in the standing
latency-rig corner** `acca09be-d0fb-443d-a32f-31d1a9737023`, beneath Room
`bb91a1c7-7cad-4fde-aafc-94fccb651ac8`, at 03:00 America/New_York on squire.
Its installed schedule id is `390f36c4-454d-475a-a789-0d3561bcdc92`.
Room turns lack the corner emulator lease; keep this corner open. Speedy's old
schedule was deleted when Jellybean took over. The schedule uses no GitHub
device job, webhook, or new token. A documented prompt alone does not install
a schedule; retain the creation/update receipt and avoid a second owner/run.

### Nightly setup and execution

Manage the existing schedule from the standing corner. From the prepared,
dependency-installed detached `origin/main` checkout on squire, with
`LATENCY_RIG_DEVICE` selecting this run's owned emulator,
the exact repo-root command is:

```sh
bash packages/scripts/latency-rig/nightly-run.sh
```

Schedule at **03:00 America/New_York**. Reserve a four-hour window including
checkout/dependency/emulator setup; this is an operating allowance, not a measured
build-duration promise. Each of at most two capture/build attempts is capped at
90 minutes, with a further 60-second termination grace each. The script prints
the exact output path: `${XDG_STATE_HOME:-$HOME/.local/state}/beeline/latency-rig-speedy/night-<UTC-date>-<unique>/nightly.json`.
That directory also contains both attempts and the commit range. Each reported
case prints a summary line with n, p50, p95, target and PASS/FAIL.

Exit zero means complete calibrated coverage, 20 samples per case, valid request
contracts, route p95 strictly below 450 ms and tap p95 strictly below 150 ms,
and no regression against the fixed or rolling references. The verdict has
independent `capture`, `budget`, `contract` and `regression` results; overall
`pass` still requires all four to pass. A failed/skipped first attempt gets
exactly one retry. Any final failure exits nonzero and sets `shouldAlert` in
the verdict when comparison succeeds. Valid uncontended final nights advance
references even when budgets or request contracts fail.
The scheduled agent must also report setup/command errors that prevent a verdict;
it posts one final PASS/FAIL result in the corner every night. The command does
not install a schedule or send messages. Fetch and detach latest `origin/main`
before invoking it, as described below.

Use persistent private state `${XDG_STATE_HOME:-$HOME/.local/state}/beeline/latency-rig-speedy`
(mode 0700), outside repository scans. Keep a detached `checkout` there, backed
by the existing Beeline repository. Fetch `origin/main` and check out its exact
SHA before every night. Never run the benchmark from an old feature checkout,
never change a main branch, and never discard unrelated changes. Install root
and mobile dependencies when the measured head changes. This install is owned by
the scheduled agent outside the repository: retain dependency install scripts
(do not pass `--ignore-scripts`). Skia needs its postinstall to fetch native
prebuilt libraries before the fixture build. Read the current rig
scripts before running them. Use the repository's `build-local.sh` signing;
production signing is unnecessary.

The corner scratch allowance applies to its assigned worktree, not the combined
size of its private agent home, dependency caches and detached rig checkout.
The helper must include the [scratch-accounting fix](https://github.com/Beeline-Work/beeline/pull/3209);
an older loaded helper can still advertise or enforce the wrong usage even
when the measured checkout contains the fix. Do not invent a separate 5 GiB
limit for `latency-rig-speedy` or terminate a healthy attempt from that directory's
`du` total. Check actual filesystem space and the configured session memory cap.
The November 1 investigation
records the distinction between a setup interruption and measured latency.

Launch an owned private emulator with `beeline emulator -avd se_api35 -no-window
-gpu swiftshader_indirect -no-snapshot -memory 2560 -cores 4`. Identify its leased
serial through its own launcher/child process, then select it explicitly with
`LATENCY_RIG_DEVICE`; never select another lane's device merely because it is
online. Preserve these device settings and the fixed local network shape night
over night. Do not build during capture. The local attempt caps Node and Gradle
heaps at 4 GiB, Gradle and Metro workers at two, and compiles Kotlin in-process.
Its fixture-only Gradle init script selects `:app:assembleRelease` for x86_64
and omits Android release dependency lint;
ordinary CI and release builds use their existing checks. A private Gradle home
keeps teardown from stopping another lane's daemon. These settings bound the
fixture build within the session's 31.41 GiB memory cap.

If public Maven is unavailable, prepare an isolated snapshot of already downloaded
dependencies before starting the attempt. [Gradle's read-only cache](https://docs.gradle.org/current/userguide/dependency_caching.html#sub:shared-readonly-cache)
can then reuse them while preserving the private writable Gradle home. On squire:

```sh
mkdir -p "$rig_state/dependency-snapshot"
rsync -a --exclude='*.lock' --exclude=gc.properties --chmod=Du=rwx,Dgo=,Fu=r,Fgo= \
  /home/lunchbox/.gradle/caches/modules-2 "$rig_state/dependency-snapshot/"
export GRADLE_RO_DEP_CACHE="$rig_state/dependency-snapshot"
```

Keep that snapshot unchanged while builds read it; never point the read-only cache
at a live Gradle installation's writable cache.

`local-attempt.sh` builds a local release/Hermes APK, starts `run-local.sh` on
loopback ports 18880/18881 by default, seeds the disposable PostgreSQL fixture, signs in
through the local review link after backend readiness, captures the ten fixed
cases, joins HTTP/SQL spans, and writes report JSON/Markdown. It owns and stops
its fixture server and a uniquely named disposable PostgreSQL database, removed
on exit. Each attempt clears the fixture app on the explicitly owned emulator,
so prior send leases and phone caches cannot change the next attempt's workload.
An occupied port or missing sign-in fails instead of using another service.
The caller owns emulator cleanup. Set `LATENCY_RIG_SERVER_PORT` and
`LATENCY_RIG_PORT` to another unused unprivileged pair when the defaults are
occupied; the APK is built for that proxy port. Readiness checks require `lsof`
and verify that each listener is the child started by this attempt. The nightly subset is:

- Room list and push, with one and five unseen messages (four cases).
- Existing warm Room open with no unseen messages.
- Existing send-text interaction, ending at its optimistic row's native frame.
- Reaction, corner open, conversation-tab switch and composer open, using the
  native completion contracts below.

Each case has 20 samples. Cold opening is recorded separately and never gates
this subset. Host load and free memory are sampled every ten seconds into
`capture/host-load.json`, including failed captures. Typical nightly work is a
release build plus 200 samples; it does not run every application route.
The verdict summarizes the one-minute load observations as `load: {mean, max,
cpus}`. A capture is `contended` when mean load exceeds half the host CPU count
(above 10 on 20 CPUs); exactly half is uncontended. Invalid or contended
captures receive no regression verdict and cannot become references or chart
points. Missing load evidence is reported as `missing-load` and is also excluded.

From the detached main checkout, with `rig_state` set to the private state path:

```sh
head_sha="$(git rev-parse HEAD)"
node packages/scripts/latency-rig/commit-range.mjs "$PWD" "$head_sha" "$rig_state/commits.json"
# A capture failure is an input to comparison, not a reason to abandon the wake.
bash packages/scripts/latency-rig/local-attempt.sh "$rig_state/attempt-1"
node packages/scripts/latency-rig/nightly-local.mjs \
  --current "$rig_state/attempt-1/report.json" --baseline "$rig_state/last-pass.json" \
  --commits "$rig_state/commits.json" --head "$head_sha" \
  --load "$rig_state/attempt-1/capture/host-load.json" --out "$rig_state/nightly.json"
```

The agent inspects `nightly.json` even when a command exits nonzero. Exit 2 and
`needsRerun` mean run `local-attempt.sh` **once more**, into `attempt-2`, then call
the comparison with the original arguments plus `--rerun attempt-2/report.json`
and that attempt's `--load` path; keep the original load path as `--first-load`.
Do not mix samples between attempts or drop
outliers. A passing rerun resolves load noise; a failed/missing rerun sets
`shouldAlert`. For compatibility, a passing report still atomically replaces
`last-pass.json`; failures and skips preserve that file. Regression references instead advance
from the final valid uncontended journal entries, regardless of overall pass.
Malformed data, stale commits and an incomplete PR range are reported as failures.
The comparator takes report, baseline and commit-range files; it needs no GitHub API.

After every final verdict, Jellybean posts **one** result to the standing
corner, attaching the report and host-load evidence. A failure includes `text`
when `shouldAlert` is true. It names all PRs in the complete first-parent range
since the last non-regressed valid uncontended run, excluding that run.
With no such reference, say that the range is unavailable rather than invent PRs.
When a request contract fails, or the same case has a regression flag on two
consecutive valid uncontended nights, the final verdict writes **one**
`fix-order.json` in the run output. Invalid/contended nights do not count toward
or break that sequence. The order combines all affected cases, their p95 versus
both references, the slowest trace phase when recorded (otherwise null), and
the first-parent PR range. A contract failure needs no two-night confirmation.
The verdict turn files this artifact as **one fix order in the latency-rig corner**;
replay reuses the same order rather than filing another. This rig's report does
not currently aggregate trace-phase durations, so its slowest phase is unavailable.
Persist `{night, messageId}` to `last-alert.json` only after the post receipt;
check that record before any retry so one failed night produces one alert.
A skipped setup also gets one rerun and then one failure alert.
Stop only the emulator and fixture processes owned by this wake.

### Host runner (optional)

The host runner is built but **not installed**. Switch only if any of the next
three scheduled nights (November 2–4, 2026) fails for a non-app reason. It fetches
and detaches exact main in `<state-dir>/checkout`, installs root/mobile dependencies
only when their lockfile hashes change, uses an operator-selected running host emulator, bind-tests unused
ports, and runs the same `nightly-run.sh`. It reports a held capture, verdict or
unavailable emulator as blocked (exit 2). Stale `host.lock` or
`nightly.lock` directories require verifying that no writer remains before removal.

Before enabling it, replace agent capture schedule `390f36c4-454d-475a-a789-0d3561bcdc92`
with a short verdict-reading turn after the host run. That turn reads
`host-run.json` and its `nightlyJson` path even on failure, posts the verdict and
evidence using the existing contract above, and files `fix-order.json` for failures.
**The host timer and agent capture must never run the same night.** Keep this
03:00 Eastern capture outside the 02:00 release and 04:00/04:15 jobs; allow up to
four hours before reading the result. The reader reports setup failures when
`nightlyJson` is null. Switching schedules is an operator action, not installation
performed by this script.

On the host, prepare `%h/.config/beeline-latency-rig.env` with absolute values
(systemd EnvironmentFile does not expand `$HOME` or other variables):

```ini
PATH=/absolute/node/bin:/absolute/beeline/bin:/absolute/android-sdk/platform-tools:/usr/local/bin:/usr/bin:/bin
LATENCY_RIG_STATE=/absolute/private/latency-rig-speedy
LATENCY_RIG_RUNNER=/absolute/repository/scripts/latency-rig/nightly-host.sh
ANDROID_HOME=/absolute/android-sdk
LATENCY_RIG_DEVICE=emulator-5554
```

Include the host JDK/toolchain environment and optional prepared
`GRADLE_RO_DEP_CACHE` described above. Use the existing persistent rig state to
retain baseline history. Requires the local-run prerequisites plus `git`, `npm`,
`adb`, `ss`, `flock`, `setsid` and `pkill`. Install only after the
schedule switch:

```sh
mkdir -p "$HOME/.config/systemd/user"
cp packages/scripts/latency-rig/systemd/beeline-latency-rig.{service,timer} "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now beeline-latency-rig.timer
```

The timer uses `Persistent=false`, so missed nights are not replayed. The service
caps its process tree at 31 GiB and four hours. The runner saves the measured SHA,
exit status and verdict path in `host-run.json`, and the command log/PID/status
in `host-nightly.{log,pid,exit}`. Its EXIT trap cleans only its owned emulator and
nightly process session, including local server/proxy descendants. For a manual
host invocation within the same memory allowance, use
`bash packages/scripts/latency-rig/nightly-host.sh <state-dir>`; `LATENCY_HOST_NIGHTLY_RUN`
is a script-path override for isolated stub tests.

### Schedule prompt

The existing Jellybean schedule uses
`cadence:{kind:cron, expression:"0 3 * * *", timeZone:"America/New_York"}`.
Update it with `wake(action:update, trigger:schedule, scheduleId, prompt)` from
the standing corner rather than creating a duplicate. Its execution contract is:

> Run the nightly squire emulator latency rig under packages/scripts/latency-rig/README.md
> Nightly setup and execution. Fetch origin/main into the private detached
> checkout inside this corner's writable worktree or its private scratch directory.
> If the supplied latency-rig-speedy checkout is read-only, make a detached copy
> with git clone --shared --no-hardlinks <source> "$TMPDIR/latency-rig" and run there.
> Verify write access with mktemp in that copy before installing dependencies; read the current scripts, install dependencies
> if needed, and use an owned Beeline-leased se_api35 emulator (2560 MiB, 4 cores).
> Bind-test an unused local port pair. Run nightly-run.sh and monitor it in the
> same turn until exit, retaining its log and exit status. It compares reports,
> full commit range and recorded host load, retries a failure/skip exactly once,
> and advances references on valid uncontended nights regardless of budget.
> Publish every final verdict through the approved Insights connection as documented below. Post one PASS/FAIL
> result with case n/p50/p95 and evidence here in the standing corner, naming
> PRs since the last non-regressed valid night when available; save the post receipt.
> Report skipped setup too. Never use a GitHub runner, webhook or new token. Preserve all
> samples and clean up only this
> wake's emulator/server. Keep the corner open.

### Durable history and cumulative drift

`nightly-run.sh` assigns a unique directory/run ID and freezes the Eastern night
before capture starts. Each comparison appends its verdict to
`$rig_state/history.jsonl`, including missing captures and the provisional
first-attempt failure. `final: false` means the single rerun is still required;
a pass or the second attempt is final. A repeated `(runId, attempt)` is an
immutable replay: it returns the recorded verdict without adding another entry
or using changed capture inputs. Use a new run ID for a genuinely new run.
Direct CLI callers may supply `--run-id`, `--night YYYY-MM-DD`, or
`--started-at <ISO timestamp>`; the default identity is the absolute output path.
Keep the same identity and Eastern date for both attempts. The CLI retains the
first recorded date for that identity even when a rerun crosses midnight.

The state-directory `nightly.lock` excludes concurrent comparator writers. After
a killed writer, verify no comparison is running before removing a stale lock.
Journal writes are flushed before advancing the baseline. The next invocation
repairs `last-pass.json` from the latest journaled final pass if a process stopped
between those writes. Malformed history fails closed rather than discarding it.

`first-valid.json` never advances. On migration it preserves an existing
`first-pass.json` (or the earliest available passing journal/report) as the fixed
reference. With no legacy reference, the first final valid uncontended capture
establishes it, even if over budget. `first-pass.json` remains an immutable
compatibility alias when newly created; an existing file is never overwritten.
Invalid, contended, current, future and provisional nights do not become rolling
references. Established legacy passing references without load metadata are
retained; new nights require recorded uncontended load.

The strict budgets are unchanged. Every eligible case compares p95 against the
fixed first-valid reference (strictly >10% slowdown fails) and the median of up
to seven prior valid uncontended Eastern nights (strictly >20% fails). The fixed
reference catches cumulative creep such as 5% per night. Cases match by kind,
name and variant; multiple eligible finals on one date count as one rolling
night (the last eligible verdict on that date). Budget, contract and regression
failures do not prevent a valid uncontended final night from becoming a rolling
reference. Each verdict prints the count out of seven and says `unavailable`
when a reference does not exist. No missing measurement is zero.

### Publishing measured Loops trends

The dashboard README `/api/loops` contract supports arbitrary named chart series;
no renderer change is needed. `nightly-insights.mjs` adds one chart per measured
case with `case:<kind>/<name>/<variant>:p50` and `:p95` series (ms), keeping the
existing `actions`, `actions_max`, `pages`, `pages_max`, fixes and unrelated loops.
It replaces a point on the same Eastern date instead of duplicating it. Complete,
calibrated, uncontended current-head measurements are charted even when
budget/request/regression checks fail. The entire capture must be valid: one
undersampled or unusable case suppresses all points. Skipped, partial, stale,
uncalibrated, invalid, contended or missing-load captures add no points; the
night's verdict is still recorded as missing/contended in the existing note/log.
The latency note and dated log describe the final result and capture limits.

After **every final verdict**, the scheduled agent publishes through the owner's
approved first-party `github / beeline-insights-loop` connection. Credentials stay
in the connection, never in the rig, repository or capture environment:

1. Read the current GitHub contents response for
   `lunchboxfortwo/beeline-insights`, `main`, `loops/loops.json` and save its
   `{sha, content}` as `contents.json` outside the repository. Use the Beeline
   App for any linked-repository write; never switch to personal credentials
   following an App denial.
2. Prepare the optimistic update:

   ```sh
   node packages/scripts/latency-rig/nightly-insights.mjs \
     --contents "$run_dir/contents.json" --verdict "$run_dir/nightly.json" \
     --out "$run_dir/insights-put.json"
   ```

3. Send that JSON body with an authenticated PUT to the same contents endpoint
   through the approved first-party connection. Its `sha` is mandatory. On HTTP
   409, read the latest contents, regenerate the body, and retry (at most three
   writes); never resend a stale body or replace unrelated concurrent edits.
   The CLI only prepares the request and has no network credentials.
4. Save the successful publication receipt with the run; a publication failure
   must be reported and retried from fresh contents, including on a passing night.
   This does not change the measurement verdict or baseline. Publish only final
   nightly output, never its provisional attempt. An exact retry of a run is
   safe; do not replay older independent runs over a newer result for that date.

The schedule must use `nightly-run.sh` (or the equivalent identity/date arguments)
and perform this publication step after its final comparison, including FAIL or
skipped capture. Existing alert deduplication still applies independently.

Deterministic checks (no emulator or production credentials):

```sh
node --test packages/scripts/latency-rig/nightly-*.test.mjs
node packages/scripts/latency-rig/prove-nightly-drift.mjs
```

`fixtures/night-2026-10-30-report.json` is the complete local-only attempt-2 report
from inherited run `night-2026-10-30-EG85he`, main
`e20fb93ade55d09b4a75f6c309e7c3c170b16119`. It proves failed measurements reach
history and publication without establishing a passing baseline. The synthetic
100 → 105 → 110.25 ms fixture proves cumulative drift despite small nightly steps.

## Timed tap actions

The nightly capture also includes `react-message`, `open-corner`, `switch-tabs`,
and `open-composer`. Each reports p50 and p95, with a strict **p50 <150 ms**
target. Existing six cases retain their existing targets and request rules.
The nightly comparator and its existing p95 budget/regression rules remain unchanged;
a p50 tap pass alone does not establish a passing nightly baseline.
All four start at the native Activity's touch-up dispatch, before React handles
that tap, and end at the first frame commit after the first draw containing
the result. The probe requests that frame, so a static result such as an empty
tab still completes; this adds at most one frame to the sample. Highlight, selection, navigation commit and JavaScript callbacks
alone cannot finish these samples.

| Case | Setup and measured tap | Visible completion | Expected requests |
|---|---|---|---|
| `react-message` | Open the fixture Room; insert a unique short message with one 👍 from the fixture agent; tap its existing reaction chip. | Unique message visible above the composer and chip reads `👍, 2 reactions`. The fixture viewer's optimistic reaction has appeared. | One reaction write, no completed prepaint round trip, no follow-up GET. |
| `open-corner` | Open the parent Room's corners list; insert unique text in a visible seeded corner, then tap that corner row. Opening the list is setup. | Unique corner message visible above its composer in the destination native Screen; the corner title/list preview cannot satisfy it. | At most one prepaint covering read; no prepaint housekeeping. Normal postpaint page/read telemetry is outside this request budget. |
| `switch-tabs` | Open the conversation list on All, with no pinned fixture conversations; tap Pinned. | Target tab's `No pinned conversations yet.` content is visible; selected tab styling is insufficient. | No requests. |
| `open-composer` | Open the Room with the keyboard dismissed; tap Message. | The visible Message EditText has focus and native IME insets report the keyboard visible. Focus alone is insufficient. | No requests. |

Reaction fixture messages are removed after capture so prior chips cannot
complete later samples. Corner messages use a fresh unique token per attempt.
The fixture database and emulator remain local and disposable. A missing action
fails setup; an absent completion produces a censored timeout, never a successful
sample. Keyboard animation and navigation rendering are included in the duration.
The native Screen boundary uses a type check so release obfuscation cannot
disable completion. These are frame-submission measurements, not physical scanout timings.

Accessibility setup dumps retry at most three times, clearing the old file and
requiring a successful, complete hierarchy before reading controls. Failed
attempts wait 35 seconds outside measurement. A fixture send can create a
pending WORKING receipt with no helper to finish it: the legitimate thinking
counter changes accessibility content each second until the phone's existing
90-second freshness deadline. The retry window covers that finite lifetime;
a screen that stays busy still fails with its action and sample in the error.
Regression coverage: `node --test packages/scripts/latency-rig/dump-ui.test.mjs`.
After insertion, reaction setup also waits for the exact new message's
one-reaction chip across at most three fresh hierarchies, with 1.5-second gaps
only when it is absent. A valid hierarchy may still show the preceding
sample's two-reaction tail. That old chip, an already completed result, or an
invisible target never qualifies. This wait ends before clock calibration and
timer arming; native completion still requires the new two-reaction frame.
An absent fixture fails with its action, sample and target instead of dropping
a measurement. Coverage: `nightly-reaction.test.mjs`.
Composer setup uses the system `mInputShown` value when present. An IME can
retain `mIsInputViewShown=true` after hiding; that older flag is a fallback only.

For a single smoke sample of each new case, build/install the fixture APK and sign
into its local server, select Latency Rig 200, then run:

```sh
LATENCY_RIG_SMOKE=1 LATENCY_RIG_ENTRY=timed-taps \
  node packages/scripts/latency-rig/capture-arrivals.mjs .beeline-proof/timed-taps
```

Use an individual action name as the entry filter to isolate it. Supply the leased
`LATENCY_RIG_DEVICE` and loopback `LATENCY_RIG_DATABASE_URL` as for arrival
capture. `LATENCY_RIG_SMOKE=1` permits one sample (the ordinary minimum stays
20); it never relaxes nightly analysis coverage and cannot establish a passing
nightly verdict. With no entry filter smoke mode captures the arrival cases too;
use the explicit entry filter for these bounded proofs.

## Paired web interaction inventory

`web-run.sh OUTPUT_DIRECTORY` builds the production Expo web export, starts a
loopback server on a separate disposable `beeline_latency_rig_inventory` database, seeds the
explicit `web-fixtures.mjs` scenarios, and runs `web-capture.mjs`. It requires
prepared root/mobile dependencies, PostgreSQL, and `npx playwright install
chromium`. It never starts an emulator or connects to a production Workspace.
The default ports are 18090 (server), 18091 (local proxy), and 18089 (web); it
checks that they are free before starting. `LATENCY_RIG_WEB_DATABASE_URL`,
`LATENCY_RIG_WEB_SERVER_PORT`, `LATENCY_RIG_WEB_PROXY_PORT`, and
`LATENCY_RIG_WEB_PORT` override this isolated lane. Database writes require a
loopback host and a database name containing `latency_rig`.

The inventory remains `interactions.json`; fixture starting routes must exist
in `routes.json`. Every item has an explicit seeded scenario and driver step
or a documented unsupported boundary. Each capture starts with the same inventory. Before each sample, setup resets
that scenario and its browser response/outbox caches while retaining fixture sign-in. Chromium blocks all requests outside the two configured
loopback origins, including external WebSockets, analytics, OAuth and media.
The driver adds CORS headers only to its local fixture API responses.

Each supported interaction runs twice with twenty samples per capture.
`captures.json` retains the individual durations and exact setup/action errors.
`summary.json` contains pooled and per-capture p50/p95, browser/commit/source
hashes, coverage, `fullInventoryScore`, and `unmeasured[]`. Setup, sign-in and
fixture reset are outside timing. Browser input events start interaction clocks;
a MutationObserver freezes the explicit fixture result followed by two animation
frames. Driver-observed totals are retained separately. These are rendered
feedback observations, not physical scanout. Mutations
also check their committed database effect after timing, so cancelling a sheet
cannot count as forwarding a message. A failed or incomplete pair contributes
no successful percentile row. Failure screenshots and visible text are retained.

`fullInventoryScore` is the percentage of the **complete** inventory with
pooled p95 below the standing 150 ms interaction budget. It is `null` when any item
cannot be measured; gaps never count as zero-duration samples or disappear
from the denominator. Native file selection, external provider consent, live
GitHub merge gates, internal agent workflow commands, and retired standalone
read/unread controls are explicitly unmeasured, with their reasons. This lane
does not reinstate retired product controls or treat opening their neighboring
screen as completing an interaction.

`nightly-run.sh` runs the web lane before the independent native lane and keeps
its output under `apps/site/`. Both native comparison attempts carry `--web-summary`,
so the final nightly JSON and card text include the web score, each measured
p50/p95, and every gap. Native calibration, history and regression baselines
retain their existing meaning. The existing Insights projection adds separate
`case:apps/site/<interaction>/paired` charts for valid current-head pairs, labels them
as headless feedback upper bounds, and carries every gap into the dated log.
Web setup failures retain their build/server
logs and a nonzero exit status; a missing summary produces explicit missing
web rows in the final nightly card.

`node --test packages/scripts/latency-rig/nightly-web-capture.test.mjs` fails if an
inventory entry loses its fixture or driver decision, checks pair/sample
validity, and checks propagation into the nightly card. It runs in the existing
nightly test glob in CI and before the standalone web lane.

## Local web busy-Room capture

`capture-web-room.mjs` captures two batches of twenty warm switches from
`Rig room 002` to `Rig room 001` using Chrome's loopback CDP endpoint. Start a
production web export against the disposable local server, sign in using its
local review link, and select **Latency Rig 200** before running:

```sh
LATENCY_RIG_CDP=http://127.0.0.1:18083 \
  node packages/scripts/latency-rig/capture-web-room.mjs web-room.json
```

The endpoint defaults to the address above. `LATENCY_RIG_CPU_RATE` defaults to
one (no throttling); keep the same rate, browser viewport, fixture and build
configuration for comparisons. Reload with browser caching disabled after changing
exports and verify the `browser.scripts` bundle names in each report.

The driver starts before the row click. Completion requires the entire seeded
answer text, a visible destination title, hit-tested answer and enabled composer (or explicit archived footer), no visible loading/error
surface, and nonempty laid-out visible message bodies; it rechecks on the next
animation frame. The large newest answer fills this fixture's visible transcript.
Hidden, occluded, offscreen or incomplete Rooms cannot complete the sample.
This is a browser frame proxy, not physical scanout. The driver waits for the alternate Room title before each sample.

The original evidence ZIP and its capture conditions are unavailable. The
unchanged seed and committed driver reconstruct the baseline at `594e3bca`;
this is not a claim to reproduce the original approximately 370 ms result.
The old layout-only predicate measured p95 186.8 / 160.3 ms and was superseded
by the visible-frame predicate. Paired results and conditions are in the PR's
Reproduction BUSY-ROOM-WEB-1 evidence.

Predicate checks: `node --test packages/scripts/latency-rig/web-room-frame.test.mjs`.
The SidebarView route-hop test guards stable row props so navigation cannot
silently force every unrelated memoized conversation row to render again.

## Forward-message completion timing

The picker now renders FORWARDED after the matching send reply. The passive observer records that visible result across two frames separately from dismissal. Completion uses this accepted-result frame when present; clients without feedback retain the removal-frame fallback. `acceptedResultMs` and `dismissalResultMs` preserve both boundaries, and the original animation and removal segments remain available. Compare the new accepted-result metric with the old dismissal metric explicitly; neither is a physical scanout measurement.

The forward-message row preserves its original start, fixture, click, accepted
server write, hidden-picker completion, and two result frames. Before the start,
`web-forward-timing.mjs` installs a passive DOM-removal observer. It records the
picker removal and the following two frames in the page, so Playwright's selector
polling cannot move the stop timestamp. `forwardTimings` retains each corrected
sample, the original `driverObservedMs`, and the dispatch, click-to-send,
send-to-reply, reply-to-animation, animation, removal, and frame segments. The
summary keeps original driver percentiles under `driverObserved` and segment
percentiles under `profile`. These timestamps observe the real app; they neither
close the picker nor change its exit animation. Missing profile events fail the
sample. Socket instrumentation retains timing only, without message contents.

The removal audit corrects driver observation delay; it does not make dismissal
faster. The existing animation remains a floor on dismissal, while accepted
feedback can appear sooner. To select this interaction without changing its two batches of twenty
samples, use `LATENCY_RIG_WEB_INTERACTION=forward-message` with `web-run.sh`;
uncaptured inventory entries remain explicitly unmeasured and the full score
remains unavailable. This selection matches the create-corner capture lane.

The existing nightly regression checks retain corrected and driver percentiles
separately. `node --test packages/scripts/latency-rig/web-forward-timing.test.mjs` additionally
uses local headless Chromium to prove that delaying the driver's read cannot move
the recorded stop, that unrelated replies cannot settle the profile, and that
instrumentation restores itself. Chromium is required for that local check; it
is not added as a prerequisite to the existing browser-free nightly CI suite.

### Long-press recognition timing

Create-corner reports time from pointerdown plus the `delayLongPress` threshold
read from `ChatSurfaceHeader.tsx`. Its existing destination URL and visible
composer are observed during the unchanged hold; two result frames freeze the
completion timestamp before gesture cleanup is awaited. Other interactions keep
their existing timing. Captures retain recognition, hold and completion stamps
and a separate `gestureInclusiveMs`; summary rows label the recognition contract
and carry separate gesture-inclusive percentiles. Do not compare recognition
latency with historical gesture-inclusive numbers, including the old 852 ms
create-corner inventory value. Subtracting a static floor is a separately labelled
analysis field, not a replacement for either raw timing contract.

`node packages/scripts/latency-rig/web-long-press-floor.mjs OUTPUT.json` runs two batches
of twenty static rendered-result samples to establish the driver floor. This
self-check is not an app/server performance measurement. For a targeted paired
capture set `LATENCY_RIG_WEB_INTERACTION=create-corner`; the summary still lists
unmeasured inventory rows and leaves the full score unavailable.

Forward close auditing also separates `configuredAnimationMs` (the CSS animation
elapsed-time value) from `animationMs` (the observed start/end event interval).
`closeStartMs`, `animationEndMs`, `removalMs`, `tapToGoneMs`, and
`sourceMessageVisibleMs` expose the actual marks. The last observes the existing
source message after removal, not a forwarded message in a destination Room that
this route never opens. Missing visibility stays null. The dismissal audit retains its two-frame
completion boundary alongside accepted-result timing; the direct tap-to-gone value excludes those
frames and the pre-click driver dispatch.

### Web route coverage

Route discovery excludes extracted hook/support modules and includes browser-share
and Google callback screens. The current inventory contains 46 routes (92 cold/warm
variants), rather than the historical 38 missing page loads. Each has an explicit
content predicate in `web-route-fixtures.mjs`; redirects and terminal unavailable
states are labelled in `route-summary.json`. Headers and spinners alone do not
settle a page load. The wallet read uses a deterministic zero-balance DTO over the
local socket, with no provider or wallet writes. App/key pages read metadata-only
rows in the disposable local database. These are rendering fixtures, not proof of
provider sign-in, usable credentials, wallet balances or spending.

`web-run.sh` uses a fresh browser context for every interaction sample and
route document sample. Only authentication is copied between contexts; surface,
outbox and session caches are not. A warm document sample first warms its own
route, while cold samples clear application storage. HTTP caching is disabled
in both variants by request interception and the no-store fixture server.
The browser process is reused and compiled-code cache state is uncontrolled;
neither label claims a fresh browser process or cold server/database caches. Each sample records Chromium
heap, DOM/listener counts and cumulative task/script/layout seconds before and
after the timed path, plus host load and available memory. Resource collection
runs outside the response clock. Browser contexts close even after capture errors.

Supported interactions observe the fixture's visible result in the browser and
retain the driver-observed duration separately. Tap clocks start on pointerdown
or keydown; forwarding starts on its browser click. Thread creation uses the
current New thread prompt and its final Open thread tap; its parent composer
cannot satisfy the destination result. File selection and upload prepare the Send
tap, and their preparation duration is retained separately. DOM observation ends after the same two result frames, without
charging selector-driver observation delay as product latency. These measurements
remain headless Chromium observations, not physical phone scanout.
Each route variant has two captures of three document loads; route percentiles
are coverage observations at a 450 ms budget, not the forty-sample performance
proof required for the slow-path fixes. Document clocks run from the browser navigation time origin to the explicit
content plus two frames, without driver round trips. Cold loads clear app
storage while preserving authentication; warm loads prime only the target route.
Per-sample cache labels, socket operation spans and navigation/resource timings
remain in the capture. Fixture sign-in restores only the three session keys.
Set `LATENCY_RIG_WEB_ROUTES_ONLY=1` for the independent route lane.
`LATENCY_RIG_WEB_INTERACTION` accepts one name or a comma-separated selection. For setup
smoke checks, `LATENCY_RIG_ROUTE_SMOKE_SAMPLES=1` runs one incomplete capture;
its gaps stay explicit and Insights rejects it as a timing series. For isolated
slow-path proofs, `LATENCY_RIG_ROUTE_SAMPLES_PER_CAPTURE=20` retains both captures
and collects forty samples per route variant.

Attachment setup uses the real web document picker and waits for upload readiness.
Its preparation duration is retained separately. Tap timing starts on Send and
requires the rendered attachment; a committed attachment check follows the frame.
Human time in OS picker chrome is excluded. `web-run.sh` starts a disposable,
loopback-only object store with synthetic keys (at most 1 MiB per fixture object),
then shuts it down with the local server. No production object storage is used.
Mark-read/unread have no current user controls; agent workflow start/handoff have
no web tap controls; exact-head merge approval and provider consent remain explicit
unavailable/external rows. Opening a workflow or connection page is never counted
as completing those actions.
