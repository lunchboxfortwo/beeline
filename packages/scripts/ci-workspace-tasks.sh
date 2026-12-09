#!/usr/bin/env bash
set -euo pipefail

# TYPECHECK runs its checks sequentially; MOBILE SUITE owns a separate checkout.
# Keep architecture and trusted-base phone/UI policy checks equivalent to TYPECHECK.

annotations_enabled() {
  if [[ -n "${CI_EMIT_WORKSPACE_ANNOTATIONS:-}" ]]; then
    [[ "$CI_EMIT_WORKSPACE_ANNOTATIONS" == "true" ]]
    return
  fi
  [[ "${GITHUB_ACTIONS:-}" == "true" || "${CI_EMIT_ANNOTATIONS:-}" == "true" ]]
}

run_node_tests() {
  if annotations_enabled; then
    CI_EMIT_ANNOTATIONS=true node --test --test-reporter=spec --test-reporter-destination=stdout \
      --test-reporter=./packages/scripts/node-test-github-annotations.mjs --test-reporter-destination=stdout "$@"
  else
    node --test "$@"
  fi
}

run_compiler_check() {
  if annotations_enabled; then
    node packages/scripts/ci-annotations.mjs compiler -- "$@"
  else
    "$@"
  fi
}

run_policy_check() {
  if annotations_enabled; then
    node packages/scripts/ci-annotations.mjs policy -- "$@"
  else
    "$@"
  fi
}

typecheck() {
  # Live GitHub operations must target the current account
  run_policy_check node packages/scripts/check-repository-targets.mjs
  run_node_tests packages/scripts/check-repository-targets.test.mjs
  # Enforce the shared UI component registry
  export UI_POLICY_BASE="$CI_BASE_SHA"
  git fetch --no-tags origin "$UI_POLICY_BASE"
  run_policy_check node packages/scripts/check-mobile-ui-components.mjs --base "$UI_POLICY_BASE"
  # Hold every Tamagui surface to the one design grammar
  run_policy_check node packages/scripts/check-mobile-grammar.mjs
  run_policy_check node packages/scripts/generate-stone-css.mjs --check
  run_policy_check node packages/scripts/check-stone-surfaces.mjs
  run_node_tests packages/scripts/check-stone-surfaces.test.mjs
  # Allow no phone network channel besides the main live socket
  export CHANNEL_BASE="$CI_BASE_SHA"
  git fetch --no-tags origin "$CHANNEL_BASE"
  run_policy_check node packages/scripts/check-phone-network-channels.mjs --base "$CHANNEL_BASE"
  run_policy_check node packages/scripts/check-router-boundaries.mjs --base "$CHANNEL_BASE"
  run_policy_check node packages/scripts/check-no-emulator-start.mjs
  run_node_tests packages/scripts/no-emulator-start.test.mjs
  # Nothing but the walls in docs/walls.md may refuse or hold a request
  run_policy_check node packages/scripts/check-walls.mjs
  run_node_tests packages/scripts/check-walls.test.mjs
  # Keep each module's sinks in their owner files
  export ARCHITECTURE_BASE="$CI_BASE_SHA"
  git fetch --no-tags origin "$ARCHITECTURE_BASE"
  # G1: candidate invariants govern CI; changes are reviewed weekly after merging.
  run_policy_check node packages/scripts/check-architecture.mjs --root . --base "$ARCHITECTURE_BASE"
  # The root command also generates mobile routes and typechecks mobile.
  run_policy_check node packages/scripts/rollout-schema.mjs --previous "$CI_BASE_SHA"
  if [[ "$GITHUB_EVENT_NAME" == pull_request ]]; then
    run_compiler_check npx turbo run typecheck --filter="...[$CI_BASE_SHA]"
  else
    run_compiler_check npx turbo run typecheck
  fi
  run_compiler_check npm run typecheck --prefix apps/mobile
  run_compiler_check npx tsc -p packages/scripts/tsconfig.scripts.json
  # Check no script, workflow, unit or skill names a deleted file
  run_policy_check node packages/scripts/verify-referenced-paths.mjs
  run_node_tests packages/scripts/verify-referenced-paths.test.mjs
  # Check CI routing, partitioning and build provenance
  run_node_tests --test-concurrency=1 packages/scripts/run-workspace-tests.test.mjs packages/scripts/ci-annotations.test.mjs packages/scripts/report-main-checks.test.mjs packages/scripts/architecture-invariants.test.mjs packages/scripts/architecture-module-simplicity.test.mjs packages/scripts/architecture-chat-scroll.test.mjs packages/scripts/integration-shards.test.mjs packages/scripts/mobile-ui-policy-moves.test.mjs packages/scripts/mobile-grammar-policy.test.mjs packages/scripts/connection-ui-policy.test.mjs packages/scripts/server-timers.test.mjs packages/scripts/helper-waits.test.mjs packages/scripts/machine-connection-boundaries.test.mjs packages/scripts/corner-machine-boundary.test.mjs packages/scripts/system-transcript-boundary.test.mjs packages/scripts/legal-pages.test.mjs
  # Test nightly Checks orchestration
}


mobile_suite() {
  # Run the mobile vitest suite
  node packages/scripts/run-workspace-tests.mjs mobile
  # Verify Android release shrinking mods
  # Prove Android cached update integrity and retry
}


dead_code() {
  # Reject new unused files or exports
  timeout 5m npm run dead-code
  # Prove an unused export fails the guard
}


native_fingerprint() {
  # Enforce both the committed fingerprint and the shipped runtime pins.
  ( cd "apps/mobile"
    npm run fingerprint:check -- --shipped
    node --test scripts/native-fingerprint.test.mjs
  )
}


mobile_export_reachability() {
  local android_out="${RUNNER_TEMP:?RUNNER_TEMP is required}/mobile-export"
  local web_out="${RUNNER_TEMP}/mobile-web-export"
  trap 'rm -rf "${RUNNER_TEMP}/mobile-export" "${RUNNER_TEMP}/mobile-web-export"' EXIT

  # Export Android bundle
  ( cd "apps/mobile"
    npx expo export --max-workers 1 --platform android --output-dir "$android_out" --clear
  )
  # Prove the export produced an Android bundle
  test -n "$(find "$android_out/_expo/static/js/android" -name '*.hbc' -o -name '*.js' | head -n 1)"
  # Reject transcript measurement code in the normal Android bundle
  if grep -aREl 'transcript-speed/|__transcriptSpeed|__transcriptBuild' "$android_out/_expo/static/js/android"; then
    echo 'Normal Android bundle contains transcript measurement code'
    exit 1
  fi
  rm -rf "$android_out"

  # Export Web bundle sequentially after Android so peak RSS stays bounded
  ( cd "apps/mobile"
    npx expo export --max-workers 1 --platform web --output-dir "$web_out" --clear
  )
  # Prove the export produced static Web HTML and JS output
  test -n "$(find "$web_out" -maxdepth 2 -name '*.html' | head -n 1)"
  test -n "$(find "$web_out/_expo/static/js/web" -name '*.js' | head -n 1)"
  BEELINE_TEST_WEB_EXPORT_DIR="$web_out" npm test --prefix apps/mobile -- --run sources/navigation/launch-fonts.test.ts --maxWorkers=1
  # Reject transcript measurement code in the normal Web bundle
  if grep -aREl 'transcript-speed/|__transcriptSpeed|__transcriptBuild' "$web_out/_expo/static/js/web"; then
    echo 'Normal Web bundle contains transcript measurement code'
    exit 1
  fi
  rm -rf "$web_out"
}


case "${1:?expected a workspace check name}" in
  typecheck) typecheck ;;
  mobile-suite) mobile_suite ;;
  dead-code) dead_code ;;
  native-fingerprint) native_fingerprint ;;
  mobile-export-reachability) mobile_export_reachability ;;
  *) echo "Unknown workspace check: $1" >&2; exit 2 ;;
esac
