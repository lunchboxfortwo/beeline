# Development and CI invariants

Paths and commands below are relative to the repository root. Read these invariants before editing this area; named code and tests hold implementation detail.

## Branch conventions and CI

- `fm/*` branches stack: check `gh pr list --json baseRefName,headRefName` before assuming a file is on `main`. A stack merged base-first does not propagate; re-target to `main` and verify with `git grep <symbol> origin/main`.
- Never stage git-ignored `apps/site/dl/` bundles.
- Resolve merges as one batch: list every textual conflict and semantic overlap, resolve them in one pass, then run one integration matrix.
- **`TYPECHECK` (root `npm run typecheck` = turbo + `apps/mobile` + `packages/scripts/tsconfig.scripts.json`) and `SHARED PACKAGE TESTS` run on every PR.** Two green PRs can still merge into a red `main`; after changing a shared row type, merge `origin/main` and re-run typecheck.
- **In `checks.yml` a job `name:` is a required check context.** Never rename one; skip only with a job-level `if:`; every gate must execute something. Heavy suites filter by module path; `packages/**` runs everything. `npm run lint:referenced-paths` fails a package script, workflow, systemd unit or shipped skill naming a path nothing tracked matches.
- **Checks reuse deterministic work and select conservatively.** `.github/actions/ci-workspace` restores lockfile-keyed dependencies and cross-commit Turbo build/typecheck tasks, but final compiled archives require exact-SHA file-hash provenance. Test verdicts are never cached. `packages/scripts/workspace-test-selection.mjs` propagates file dependencies for Body/mobile; the existing server coverage selector retains always-run source scanners and full fallbacks. Required names and assertions stay stable. PRs run affected tests and validate the newest usable coverage map. Merging to main starts no workflow. Unified release runs full Checks at its exact release SHA before any delivery, publishes coverage from those executions, and reports failures with coverage-related commits; see [release tests](release-pipeline.md#release-tests-and-pr-selection). Commands, role budgets and measurement limits: [CI capacity](ci-runner-capacity.md), `packages/scripts/ci-workspace-tasks.sh`, `apps/server/scripts/run-ci-shard.mjs` and `apps/server/scripts/ci-test-timings.json`.

- **PR capacity uses both hosted and isolated CI-only runners.** Each gate decides and prepares on its own runner; setup and selection have no upstream job. Squire retains lockfile-keyed dependencies and input-addressed Turbo outputs in its own checkout. Keep privileged setup and the PostgreSQL claim-latency budget hosted. Heavy Linux PR jobs use available credential-free `beeline-ci` slots or standard hosted Ubuntu overflow; the service and slice limits in `apps/infra/ci/` apply to self-hosted slots before enabling listeners; never substitute production/Android release labels. See [runner isolation and measurements](ci-runner-capacity.md). Checks and Desktop already cancel superseded PR heads; non-PR runs remain independent.

- **Server fake clocks leave Node's I/O scheduler native.** `apps/server/vitest.config.ts` mocks application timers and Date, preserving `setImmediate`/`clearImmediate`. An in-flight network callback can create a fake handle that real cleanup later cancels, corrupting Node's immediate accounting and stranding hooks/RPCs. Do not register global timer spies after installing fake timers: Vitest restores their captured fake descriptors again at file end, stranding later delays in the reused worker. Use local recording wrappers and restore the fake functions before returning to real timers. Advance synchronous timer callbacks with `vi.advanceTimersByTime`: its async variant yields to native I/O, which can create unrelated fake timers in a reused worker (`background-work.test.ts`).

## Dead code and lifecycle proofs

- Measure chat transitions against a disposable local fixture with `bash apps/mobile/scripts/run-chat-jitter-web.sh --out /tmp/chat-jitter`. Add `--strict` to gate on measured anomalies, or `--reuse-web /tmp/chat-jitter/web` to reuse an export built for the same backend. Run the analyzer tests from the repository root with `npx vitest run apps/mobile/scripts/chat-jitter-analyzer.test.mjs`. For Android, see `python3 apps/mobile/scripts/measure-chat-jitter-android.py --help` and use a fixture APK on the existing emulator.

- Write corner evidence under `.beeline-proof/` and publish evidence needed after close. The manifest labels provenance only: a confirmed archived corner deletes all per-corner data, including proof, dirty work and unpushed commits, after stopping attributable processes. Open/unknown corner lifecycle never authorizes archive deletion.
- After building the body, `node packages/scripts/prove-archived-output.mjs` demonstrates `ARCHIVED-OUTPUT-1` through the built storage report and archive sweep in a throwaway checkout, including a live child and dirty source.

- **Direct helper workflow fixtures register a machine owner.** Use `HelperDaemonService` in `apps/server/src/test-fixtures/helper-daemon.ts` for direct-service corner workflows; it registers real connection ownership for claims and carries the recorded source on receipts. Transport and ownership-forgery tests use the production service and supply their own wire source.

- **Test database teardown releases the engine.** `PgliteDatabase.close()` in `apps/server/src/test-support.ts` drains background work, closes PostgreSQL, then drops the PGlite engine reference. Vitest 2 instance spies retain old services and wrappers; keeping a closed engine attached retains its WASM heap. Coverage: `test-support.test.ts`.

- **Dead code is baseline-gated.** After building workspace `dist/`, `npm run dead-code` runs Knip against `packages/scripts/knip-baseline.json`; only run `dead-code:baseline` for an intentional API addition. Expo Router entries are declared in `packages/scripts/knip.jsonc`.
- **Hand-testing `beeline start`/`pair` in a worktree can start a REAL production daemon** (runtime pointers live in the shared git common dir; `start-command.ts` converges the machine helper). Lifecycle tests require isolated `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and a separate native manager; use `packages/scripts/helper-proof/run-linux.sh` for real installation/start/update tests. `lifecycle-test-guard.ts` refuses live paths and unmocked managers in tests. Use `--repo` a throwaway repo for `pair`.

## Product naming

**Naming.** The product is **Beeline**; write "Beeline" in prose, docs, and UI copy. `buzz`/`Buzz` survives only as a legacy code identifier (`apps/mobile/sources/buzz/`, `components/buzz/`, `@beeline/buzz-client`, `BuzzClient`, `BuzzRigTransport`, `theme.buzz`, the `buzz-dm`/`buzz-community-invite` wire tags). Quote those verbatim; never call the app Buzz or Buzzy. Wire tags must not be renamed.

## Preparing a corner

`npm run corner:prepare` prepares root dependencies and builds shared workspace exports. Add `-- --mobile` for mobile work or `-- --build` for the full application build. In a sandboxed Beeline thread, `workspace` reuses sealed dependencies. It includes mobile when the brief mentions mobile or when `npm run corner:prepare -- --mobile` has recorded a request. For an application build that needs writable mobile packages, use `-- --mobile --build`. Change dependencies with `npm install --package-lock-only --ignore-scripts <package>` and run `workspace` again.
