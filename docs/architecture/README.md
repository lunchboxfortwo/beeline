# Architecture invariants

`invariants.json` lists where each key module's sinks may live. A rule names a
pattern (a SQL write, a notify, a timer, a merge call), the files that own it,
and a `total`: how many sites outside those files exist today. `total` is a
one-way ratchet. `packages/scripts/check-architecture.mjs` runs in the TYPECHECK job.

The check reads sink ownership. Rules with `ownerFunctions` inspect TypeScript
function scope inside owner files too; `ownerSites` fixes the number of owned
sinks, so another implementation inside an owner function also fails. `filePattern`
keeps the read/adapt-only MCP transport family inside the real server source tree;
its command/turn writes are forbidden, including terminal fallbacks. A failure
names the rule, every site and the way to comply. Command creation, the prohibition on claim/lease
assignment, legacy subscription reads and corner archival are strict, with zero
external allowance. Their owner boundaries cannot be relaxed through a candidate
rule edit; negative fixtures live in `packages/scripts/check-architecture.test.mjs`.

The command-creation, live-notify, membership-write and server-interval rules
have zero exceptions. Command creation lives in `agent-command.ts`, including
explicit connected-app commands minted as pending queue items. The private
`insertAgentCommand` sink serves the single `queueMessage` entry; its connected-app
resource adapter is `createMcpAgentCommand` and it claims nothing.
The claim and owner-field rules allow zero writers and zero owned sites.
`corner-lifecycle.ts` alone decides and runs corner archival cleanup. Subscriptions
live in `agent_subscriptions`; legacy JSON may be read only by named upgrade
functions. `membership-join.ts` owns
membership SQL and its conflict policies; callers pass their current transaction
and retain access checks. `postgres-live.ts` owns named notifiers and SQL
expressions for atomic CTE/trigger notifications. `background-work.ts` drains work authorized by committed events. The strict
`timers.server-timeout` rule has zero exceptions outside the named
`apps/server/src/owner-schedule-clock.ts` and `apps/server/src/shutdown.ts` modules.
They own owner-created schedules and bounded deploy shutdown, respectively.
`timers.shutdown-sites` pins shutdown to three deadlines: request drain, live close,
and process exit. The strict migration allows only this named shutdown owner;
additional timer owners still fail. There are no connection timer chains, retry clocks,
retention sweeps or expiry wake loops. `packages/scripts/server-timers.test.mjs` plants
forbidden calls and verifies the real architecture check rejects them.

The strict `helper.waits` rule covers `apps/body/src`: a helper command or agent
tool waits only for the answer to its own request, the exit of a child it owns,
or its channel's explicit failure, never for a condition. The rule's
`ownerFunctions` in `invariants.json` pins the shared wait owners and the only
timer exceptions; `apps/body/src/wait.ts` documents the primitive contracts.
Only the exact before/after manifest `HELPER_WAIT_OWNER_LANDING` in
`packages/scripts/architecture-invariants.mjs` permits the approved owner
expansion; any other widening still fails. No site outside those owners
remains: `total` is 0, and CI rejects any raised `total`. Zero sites is not
"nothing can wait": a silent connected peer, a live lock holder, an owned child
that never exits, and the machine link's unsent work until its next registration
still wait without a bound of their own. Each wait ends on its owner's answer
or terminal event; unsent machine work survives a plain disconnect but ends
on registration refusal, unregistration, channel retirement or a forced update.
`packages/scripts/helper-waits.test.mjs` plants waits and timers and verifies the
real check rejects them.

## Storage registry (bloat inside a module)

`storage` in `invariants.json` registers every table, column and jsonb key,
each with its owner module and a one-line reason it cannot be derived:

- `apps/server/src/storage-registry.test.ts` runs the real migrations and fails
  on any table or column that is not registered, or registered but gone.
- The guard fails on a jsonb key read in SQL (`col->>'key'`) that is not
  registered under `storage.jsonb.<col>`, and on a registered column with no
  writer or no reader in non-test code (`unusedTotal` ratchets today's 197).
- Today's storage carries the reason `existing before the registry; weekly
audit reviews`, counted by `bootstrapTotal`; a new entry needs its own reason.

For a column scheduled for deletion, replace its reason string with an object:
`{ "reason": "The existing reason.", "drop": "release 1.2.3" }`. A table can
carry `drop` beside its existing `reason` and `columns`. Use a non-empty PR URL
or release note reference. These columns (or every column of a marked table)
do not count toward `unusedTotal`; lower that total if needed. The reason and
`bootstrapTotal` accounting still apply, and the entries must match the schema
until the migration drops them. Remove the entries when they are dropped.

Registering a new table, column or key is not gated. Fix a failure by
registering with a reason, or by deriving the value instead of storing it.

Rules `settings.*` (distinct environment variables: settings and feature
flags) and `paths.*` (declared legacy, fallback or compat variants) ratchet
each app so a module cannot grow a second path for the same job.

## Changing a rule

| Change                                                                                                                                                                           | Review                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Lower a `total`, add a rule, reword `invariant`/`fix`/`module`, register storage or mark it for deletion, lower `bootstrapTotal`/`unusedTotal`                                   | Normal CI and merge authority.                                                  |
| Remove a rule whose pattern matches nothing any more                                                                                                                             | None.                                                                           |
| Raise a `total`, `bootstrapTotal` or `unusedTotal`, remove a live rule, change `pattern`/`flags`/`scope`/`owners`/`distinct` or the storage `scope`, or change the guard scripts | Candidate invariants must pass CI; owner reviews the diff weekly after merging. |

Non-strict invariant changes pass CI when the candidate satisfies its declared
rules. Strict capability boundaries reject changes to their matching scope,
owner functions, owned sink count or a raised allowance; they cannot use the weekly
warning path to reopen a second owner. A one-for-one relocation or rename is
allowed only when the complete owning function bodies are unchanged against the
base, with the same owned sink count and matching boundary. `--base` reports those changes for the weekly audit;
it adds no approval or merge gate. CI executes the candidate guard. The owner
reviews invariant and guard diffs weekly after merging.

System message wording is not a rule here: it lives in one catalog file and
never blocks a PR.

The [2026-11-02 harness/settings/path sweep](seam-sweep-b.md) records the
remaining exceptions and why their callers still need them.

## Weekly audit

A scheduled Beeline agent turn (a due-time wake, not a polling loop) reviews
the week's merged PRs. The prompt is [weekly-audit.md](weekly-audit.md). It
opens tightening PRs on its own and reports invariant, System catalog and corner reference changes to the owner weekly.

## Machine connection and helper timers

`packages/scripts/machine-connection-boundaries.mjs` runs inside the architecture check.
The helper physical connection belongs to `apps/body/src/live-link.ts`; server
machine output and login/version changes belong to `machine-connection.ts`.
`machine-connection-sinks.json` pins owned sink counts and can only shrink.
A helper cannot acquire another reconnect/close/send path. Helper timers have
zero inventory allowance, including generated child code and timer aliases;
the exceptions are defined in the [helper wait boundary](#architecture-invariants).
The mutation suite plants a second reconnect and timer and requires both to fail;
TYPECHECK runs that suite.

The `code.file-lines` rule caps every tracked `.ts`, `.tsx`, `.js` and `.mjs` file under `apps/`, `packages/`, `packages/scripts/` and `tools/` at 1,000 lines, including tests. Only exact generated paths declared in the rule are exempt. New files must meet the cap when staged; there is no oversized-file allowlist. `--base` rejects relaxing the cap, its scope or its generated exclusions. Split by existing domain boundaries while preserving behavior.

## Module simplicity and coupling ceilings

`packages/scripts/architecture-module-simplicity.mjs` runs inside `packages/scripts/check-architecture.mjs` against all non-test production source files under `apps/`, `packages/`, and `apps/mobile/tools/` (excluding `.d.ts`, test/fixture/build directories, and the `code.file-lines` generated exclusions):

- **600-line ceiling + statement ratchet:** New and `<= 600`-line production modules cannot exceed `600` lines. Legacy modules above `600` lines recorded in `docs/architecture/module-simplicity-baseline.json` cannot grow in line count or total non-block statements above `min(baseline, baseActual)` when `--base` is provided, preventing whitespace or comment shaving from hiding added logic.
- **Anti-cramming:** Putting two or more non-empty sibling statements on the same line inside a `SourceFile`, `Block`, `CaseClause`, or `DefaultClause` fails (`maxCrammedLines: 0` default; single-line `if (cond) return x;` guards remain allowed).
- **State and input-coupling caps:** Modules cannot exceed `12` React stateful/effect hook calls (`useState`, `useReducer`, `useEffect`, `useLayoutEffect`), and functions/methods/arrows/components cannot exceed `16` input properties (the maximum across positional parameters, destructured parameter bindings, inline or same-file parameter type properties, and distinct body property accesses/destructurings of a parameter).
- **One-way baseline ratchet:** `docs/architecture/module-simplicity-baseline.json` records only legacy metrics above the defaults. Shrinking or deleting legacy code passes without editing the baseline; `--base` hard-fails CI if the baseline is deleted, if a new file is added to it, or if any ceiling is raised.
