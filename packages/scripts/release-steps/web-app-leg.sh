#!/usr/bin/env bash
# Shared release steps; the composite action owns ordering, conditions and inputs.
set -euo pipefail
case "${1:?expected release step name}" in
step0)
bash ../../packages/scripts/npm-ci-timed.sh
;;
step1)
# Promotion passes --clear when the same commit gets a new version label.
npx expo export --platform web --source-maps --output-dir dist "${@:2}"
;;
step2)
node scripts/prepare-web-sourcemaps.mjs dist "$RELEASE_SHA"
;;
step3)
cmp apps/mobile/public/push-sw.js apps/mobile/dist/push-sw.js
;;
step4)
node -e 'require("node:fs").writeFileSync("apps/mobile/dist/beeline-web-release.json", JSON.stringify({version:process.env.RELEASE_VERSION,sourceSha:process.env.RELEASE_SHA})+"\n")'
;;
step5)
"$EAS_CLI_PATH" deploy --environment production --export-dir dist --json --non-interactive > "$WEB_DEPLOYMENT_JSON"
;;
step6)
node packages/scripts/verify-web-deployment.mjs --expected-release apps/mobile/dist/beeline-web-release.json --deployment "$WEB_DEPLOYMENT_JSON"
;;
*) echo "Unknown web-app-leg step: $1" >&2; exit 2 ;;
esac
