# Shared dependency generations

Sandboxed repository corners prepare root npm dependencies before harness activation. Mobile is opt-in: `npm run corner:prepare -- --mobile` requests its tree on the next turn, and the workspace tool adds it when the thread brief mentions mobile. Preparation ends by running one test file in each prepared workspace. Both use one machine store, keyed by the lockfile, Node ABI, architecture and platform. Workspace corners use the same path.

For `workspace` setup, a repository with a `corner:prepare` script opts into shared npm dependencies by setting `beeline.sharedNpmDependencies` to `true` in its root `package.json`. The script must use the prepared root dependencies when `BEELINE_READONLY_DEPENDENCIES=1`. Repositories can also run `corner:prepare` with their own dependency setup.

To delegate mobile setup too, declare `beeline.mobilePreparation`. Set `directory` to the mobile project path relative to the checkout and `installScript` to the root npm script for a private mobile install when sharing is unavailable. Optional `cacheInputs` lists paths or globs relative to the mobile project. Changing a matched file invalidates the shared mobile generation. When the helper prepares mobile dependencies, it sets `BEELINE_MOBILE_DEPENDENCIES_READY=1` for `corner:prepare`.

Each checkout keeps writable npm metadata and tool caches, plus its own directory structure and workspace symlinks; package files share store inodes. The helper seals installed package directories with read-only binds after writable checkout and agent-home mounts. A corner cannot chmod or write those files through its mount namespace. This is the existing sandbox's filesystem boundary, not protection against privileged host services that bypass the namespace.

Use `npm install --package-lock-only --ignore-scripts <package>` to change a dependency. Direct mutating npm commands receive a diagnostic naming this path. The next turn compares dependency fingerprints, stops the old session, prepares the new generation, and starts a session with new mounts. Other corners keep their existing generation. `corner:prepare` preserves managed mounts rather than running `npm ci` over them.

Preparation removes old shared aliases before running installation scripts privately. Store publication, hardlink placement and collection attempt ownership once and never wait behind another owner. A warm copy returns its installed tree immediately; a cold copy facing contention installs privately and receives the same read-only mounts. A hung install, store scan or harvest cannot hold another corner behind the store lock. A complete tree is published and linked back into the first checkout too. Package install scripts run in the corner’s sandbox before the tree is sealed, with the same credential masks and writable paths as its harness. Room checkout refresh also prepares one shared root install under a checkout lock. Matching lockfiles reuse it across agents and commits. Room sessions keep the entire checkout read-only and overlay private Git metadata from their own agent home, allowing `git worktree add ~/my-work HEAD` without writing the shared repository or another agent’s home. Install scripts run with an empty temporary home, credential masks and only the checkout and npm cache writable. A checkout with managed dependencies requires bubblewrap to resume.

Collection removes generations whose files have no remaining checkout hardlinks. It runs in background storage maintenance and after checkout reclamation; a busy store skips collection. Preparation never waits for a store-wide scan. Active checkout references protect generations regardless of age; the store no longer evicts active generations merely because more lockfiles exist. The existing checkout deletion authority remains unchanged.

## Demonstration

This is a dependency-sharing feature, not a defect report. `DEPENDENCY-GENERATION-1` uses real local npm tarballs, the built helper's generation functions, and its actual sandbox command construction:

```
npm run build -w @beeline/body
node packages/scripts/prove-shared-dependencies.mjs
```

The proof creates two consumers, proves matching package inodes, attempts chmod/write through the sandbox, checks the direct-install diagnostic, updates one consumer's lockfile inside the sandbox, prepares the next generation, and builds both consumers. The outputs remain `2.0.0` and `1.0.0`. It then removes each checkout's dependencies and proves reference-based collection preserves the remaining consumer and eventually collects both generations. All temporary fixtures are removed.

The fixture payload is 23 bytes: a shared Codex reference uses 23 bytes, two private Beeline installs use 46 bytes, and the shared Beeline payload uses 23 bytes. These are payload-only fixture measurements, not a full-helper memory or fleet disk parity result. Directory and npm metadata remain per checkout.

## Extra copies

From the primary corner, register each disposable copy with `npm run corner:prepare -- --extra <path>`. This records a request without installing anything. At the next turn the helper validates the copy belongs to this corner or its agent home, prepares it through the same lockfile-keyed store, and seals its dependency directories before launching the harness. Registration and subsequent lockfile edits replace retained sessions. Deleted rigs stop pinning generations when their dependency hardlinks disappear.

This covers `.verification`, `.scratch`, Claude worktrees and agent-home rigs. Keep temporary rigs under the corner or its agent home: the harness's private `/tmp` disappears with its namespace and cannot be prepared by the helper. Run the registration command from the primary corner even when the copy contains its own preparation script. The existing npm guard prevents private installation in managed sessions. This feature requires a helper release containing this change; the registration command alone does not retrofit an older running helper.

The built-helper proof now registers five extra copies using the real preparation command, resolves requests through the helper, and supplies an installer that throws if any extra copy tries to install privately. Each copy shares the original package inode, denies writes through the sandbox and builds successfully. Fixture payload across the original two consumers plus five extras is 161 bytes before sharing and 23 bytes after sharing (the shared Codex reference is 23 bytes). This excludes per-copy metadata and process memory. It is not a full-helper parity claim.

Remaining fleet work: the shared main comparison checkout; cache/target consolidation; full-helper disk and memory measurements; memory, emulator, index and idle-session reductions; the separately authorized squire cleanup. This PR does not claim the overall fleet parity acceptance bar.

## Exact-head reviews

From your prepared checkout, run `node packages/scripts/review-exact-head.mjs <sha> -- <package>:<test>`. The helper compares lockfiles and install inputs. It accepts a matching managed generation or a private npm install with matching installed lockfile records. It aliases existing package directories and recreates workspace links against the detached review tree. Workspace builds stay in the review tree. Test and typecheck selectors can use a full package name, workspace path or unambiguous short name.

Workspace preparation caches the repository's pinned npm in the checkout if `PATH` supplies a different version. Preparation can fetch the pin. The review helper uses that cache with package-manager downloads disabled. If the lockfile differs or the prepared install is unusable, the helper can install the dependencies into its private worktree with `npm ci --prefix <path>`. This may fetch dependency packages.

Use `--prompt-audit` to run the prompt audit after preparation. Its output remains available at the printed path after the worktree is removed. With only the SHA, or with `--keep`, the helper prints a `--run` command for manual proof and a `--cleanup` command. Replace `npm --version` in the example with your proof command. The runner uses the pinned npm, offline npm settings and a short temporary directory outside the checkout. Cleanup can be run again if needed.

`node --test packages/scripts/review-exact-head.test.mjs` covers dependency reuse, workspace selection, audit ordering, worktree lifetime and cleanup, offline package-manager selection, and Unix socket paths.

## Room checkout proof

After `npm run build --workspace=@beeline/body`, run `npm run prove:room-checkout`. Reproduction `room-checkout-tools` uses the built helper, real npm workspace resolution and Git inside bubblewrap to demonstrate installed dependencies, unchanged-generation reuse, a private home worktree and refused writes to shared source. The fixture is isolated and removed afterward.
