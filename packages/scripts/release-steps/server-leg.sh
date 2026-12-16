#!/usr/bin/env bash
# Shared release steps; the composite action owns ordering, conditions and inputs.
set -euo pipefail
case "${1:?expected release step name}" in
step0)
flyctl auth whoami
;;
fleet)
set -euo pipefail
test "$(git rev-parse HEAD)" = "$RELEASE_SHA"
mkdir -p "$RUNNER_TEMP/server-release"
flyctl machine list --app beeline-server --json > "$RUNNER_TEMP/server-release/machines-before.json"
image_ref="registry.fly.io/beeline-server:${RELEASE_VERSION#v}-${RELEASE_SHA:0:12}"
node - "$RUNNER_TEMP/server-release/machines-before.json" "$image_ref" >> "$GITHUB_OUTPUT" <<'NODE'
const [file, image] = process.argv.slice(2);
const machines = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
const tag = (ref) => String(ref ?? '').replace(/@sha256:[0-9a-f]+$/, '');
const images = machines.map((m) => tag(m.config?.image ?? m.imageRef));
for (const [i, m] of machines.entries()) console.error(`${m.id}: ${images[i]}`);
const live = images.length > 0 && images.every((ref) => ref === image);
const others = [...new Set(images.filter((ref) => ref !== image))];
// A Machine this release already updated names, in its Fly metadata,
// the image it replaced; a rerun reads it there.
const replaced = [...new Set(machines.filter((m, i) => images[i] === image)
  .map((m) => tag(m.config?.env?.BEELINE_REPLACED_IMAGE ?? m.config?.metadata?.beeline_replaced_image)).filter((ref) => ref && ref !== image))];
console.log(`image_ref=${image}`);
console.log(`shipped=${live}`);
// Only an unsplit fleet names one previous image.
const previous = others.length === 1 ? others : others.length === 0 ? replaced : [];
console.log(`previous_image_ref=${previous.length === 1 ? previous[0] : ''}`);
NODE
;;
step2)
echo "Every beeline-server Machine already runs ${BEELINE_ACTION_VALUE_0}; nothing to deploy." | tee -a "$GITHUB_STEP_SUMMARY"
;;
step3)
bash packages/scripts/npm-ci-timed.sh
;;
free_agent_image)
set -euo pipefail
image_label="${RELEASE_VERSION#v}-${RELEASE_SHA:0:12}"
BEELINE_RELEASE_SHA="$RELEASE_SHA" BEELINE_RELEASE_VERSION="$RELEASE_VERSION" \
  bash packages/scripts/stage-free-agent-helper.sh
flyctl deploy . \
  --remote-only --depot=true --depot-scope app --config apps/infra/fly.beeline-free-agents.toml \
  --app beeline-free-agents \
  --build-arg "BEELINE_RELEASE_SHA=$RELEASE_SHA" \
  --build-arg "BEELINE_RELEASE_VERSION=$RELEASE_VERSION" \
  --image-label "$image_label" --build-only --push --yes
flyctl auth docker
image="registry.fly.io/beeline-free-agents:$image_label"
docker manifest inspect --verbose "$image" > "$RUNNER_TEMP/free-agent-manifest.json"
digest=$(node -e 'const m=require(process.argv[1]); const d=m.Descriptor?.digest; if(!/^sha256:[0-9a-f]{64}$/.test(d)) throw Error("Missing published image digest"); console.log(d)' "$RUNNER_TEMP/free-agent-manifest.json")
echo "image_ref=$image@$digest" >> "$GITHUB_OUTPUT"
;;
step8)
set -euo pipefail
image_label="${RELEASE_VERSION#v}-${RELEASE_SHA:0:12}"
image_ref="registry.fly.io/beeline-server:$image_label"
mode=release
if [ "${BEELINE_LOCAL_RELEASE:-}" = true ]; then mode=build-local; fi
bash packages/scripts/server-release-image.sh "$mode" "$RELEASE_SHA" "$RELEASE_VERSION"
node packages/scripts/unified-release.mjs server-deploy-plan \
  --machines "$RUNNER_TEMP/server-release/machines-before.json" \
  --image "$image_ref" --output "$RUNNER_TEMP/server-release/server-deploy-plan.json"
;;
push_image)
bash packages/scripts/server-release-image.sh push-local "$RELEASE_SHA" "$RELEASE_VERSION"
;;
step9)
set -euo pipefail
node packages/scripts/server-previous-sources.mjs "$RUNNER_TEMP/server-release/machines-before.json" "${BEELINE_ACTION_VALUE_0}" > "$RUNNER_TEMP/server-release/previous-refs"
git fetch --unshallow origin || git fetch origin main
while IFS= read -r previous; do
  node packages/scripts/rollout-schema.mjs --previous "$previous"
  node --input-type=module - "$previous" "$RUNNER_TEMP/server-release/trees-$previous.json" <<'NODE'
import { writeFileSync } from 'node:fs';
import { sourceTrees } from './packages/scripts/rollout-schema.mjs';
writeFileSync(process.argv[3], JSON.stringify(sourceTrees(process.argv[2])));
NODE
done < "$RUNNER_TEMP/server-release/previous-refs"
;;
candidate_reply)
if [ -z "$IMAGE_REF" ]; then
  # A same-identity rerun still proves the exact embedded image before proceeding.
  flyctl auth docker
  docker pull "$SERVER_IMAGE_REF"
  IMAGE_REF=$(docker run --rm --entrypoint node "$SERVER_IMAGE_REF" -p 'require("/app/apps/server/assets/free-agent-image.json").image')
fi
[[ "$IMAGE_REF" == "registry.fly.io/beeline-free-agents:${RELEASE_VERSION#v}-${RELEASE_SHA:0:12}@sha256:"* && "${IMAGE_REF##*@}" =~ ^sha256:[0-9a-f]{64}$ ]]
FLY_API_TOKEN="$FREE_AGENT_IMAGE_TOKEN" flyctl auth docker
docker pull "$IMAGE_REF"
PROOF_SERVER_IMAGE="$(docker image inspect --format '{{.Id}}' "$SERVER_IMAGE_REF")" \
  PROOF_IMAGE="$IMAGE_REF" node apps/infra/free-agent/cold-start-proof.mjs | tee -a "$GITHUB_STEP_SUMMARY"
;;

migrate)
set -euo pipefail
test -n "${MIGRATION_DATABASE_URL:-}" || { echo 'MIGRATION_DATABASE_URL is required' >&2; exit 1; }

image_ref="${BEELINE_ACTION_VALUE_0}"
docker run --rm -i --env MIGRATION_DATABASE_URL --entrypoint node "$image_ref" <<'NODE'
const { Client } = require('pg');

const client = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
(async () => {
  try {
    await client.connect();
    const result = await client.query(
      "SELECT current_database() AS database, to_regclass('public.messages') IS NOT NULL AS has_messages",
    );
    const { database, has_messages: hasMessages } = result.rows[0] ?? {};
    if (database !== 'fly-db' || hasMessages !== true) {
      console.error(`MIGRATION_DATABASE_URL does not point at the production database (${database ?? 'unknown'})`);
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`database target guard failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
})();
NODE

docker run --rm --env MIGRATION_DATABASE_URL --env BEELINE_RETIRE_WELCOME_GREETER_ID \
  --entrypoint npm "$image_ref" run migrate -w @beeline/server
;;
step11)
set -euo pipefail
plan="$RUNNER_TEMP/server-release/server-deploy-plan.json"
read_plan() { node -e 'const p=require(process.argv[1]);process.stdout.write(String(p[process.argv[2]]))' "$plan" "$1"; }
canary="$(read_plan canaryMachineId)"
second="$(read_plan secondMachineId)"
image_ref="$(read_plan newImageRef)"
previous_ref="$(read_plan previousImageRef)"
second_previous_ref="$(read_plan secondPreviousImageRef)"
canary_updated=0
second_update_attempted=0
fleet_updated=0

# Fly starts a replacement beside the serving Machine and switches traffic
# only after its service /readyz check passes. Apply that to one canary at a time.
deploy_machine() {
  local machine="$1" image="$2" target="$3" replaced="${4:-}"
  local inventory="$RUNNER_TEMP/server-release/machines-replaced.json" replacement
  flyctl deploy . --app beeline-server --config apps/infra/fly.beeline-server.toml \
    --image "$image" --strategy bluegreen --only-machines "$machine" --ha=false \
    --env "BEELINE_REPLACED_IMAGE=${replaced%@sha256:*}" --wait-timeout 300 --yes
  flyctl machine list --app beeline-server --json > "$inventory"
  replacement=$(node - "$inventory" "$machine" "$image" "$canary" "$second" <<'NODE'
const [file, previous, image, ...peers] = process.argv.slice(2);
const machines = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
const tag = ref => String(ref ?? '').replace(/@sha256:[0-9a-f]+$/, '');
const replacements = machines.filter(m => m.state === 'started' && tag(m.config?.image ?? m.imageRef) === tag(image)
  && (m.id === previous || !peers.includes(m.id)));
if (replacements.length !== 1) throw Error('Expected exactly one ready replacement Machine');
process.stdout.write(replacements[0].id);
NODE
  )
  # All forced-instance probes and rollback operations must use the new ID.
  printf -v "$target" '%s' "$replacement"
}

# Report whether every Fly Machine runs its expected image.
verify_machine_images() {
  local machines_json="$RUNNER_TEMP/server-release/machines-verify.json"
  flyctl machine list --app beeline-server --json > "$machines_json"
  # Fly appends a resolved @sha256:<digest> to the running image; compare tags only.
  # shellcheck disable=SC2016
  node -e '
    const machines = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    const expected = Object.fromEntries(process.argv.slice(2).map((pair) => pair.split("=")));
    let split = false;
    for (const m of machines) {
      const image = (m.imageRef || m.config?.image || "unknown").replace(/@sha256:[0-9a-f]+$/, "");
      const want = (expected[m.id] || "").replace(/@sha256:[0-9a-f]+$/, "");
      console.log(`${m.id}=${image}`);
      if (image !== want) { console.error(`Machine ${m.id}: expected ${want}, found ${image}`); split = true; }
    }
    process.exit(split ? 1 : 0);
  ' "$machines_json" "$canary=$1" "$second=$2"
}

rollback_canary() {
  status=$?
  if [ "$canary_updated" = 1 ] && [ "$fleet_updated" = 0 ]; then
    echo "Server promotion failed; restoring attempted Machines to their previous images" >&2
    deploy_machine "$canary" "$previous_ref" canary || true
    expected_second="$second_previous_ref"
    if [ "$second_update_attempted" = 1 ]; then
      deploy_machine "$second" "$second_previous_ref" second || true
    fi
    if verify_machine_images "$previous_ref" "$expected_second"; then
      echo "Rollback confirmed: every Machine runs its previous image"
    else
      echo "CRITICAL: rollback left the fleet on unexpected images; run server-rollback.yml" >&2
    fi
  fi
  exit "$status"
}

wait_for_machine_ready() {
  machine="$1"
  force_header="fly-force-instance-id: $machine"
  ready_response="$RUNNER_TEMP/server-release/ready-$machine.json"
  health_response="$RUNNER_TEMP/server-release/ready-health-$machine.json"
  version_response="$RUNNER_TEMP/server-release/ready-version-$machine.json"
  deadline=$((SECONDS + 180))
  while [ "$SECONDS" -lt "$deadline" ]; do
    remaining=$((deadline - SECONDS))
    curl_timeout=$((remaining < 10 ? remaining : 10))
    ready_status="$(curl -sS --max-time "$curl_timeout" -o "$ready_response" -w '%{http_code}' \
      -H "$force_header" https://server.usebeeline.app/readyz || true)"
    if [ "$ready_status" = 200 ]; then
      remaining=$((deadline - SECONDS))
      if [ "$remaining" -gt 0 ]; then
        curl_timeout=$((remaining < 10 ? remaining : 10))
        # The Machine must serve this exact release.
        if curl -fsS --max-time "$curl_timeout" -H "$force_header" \
          https://server.usebeeline.app/version -o "$version_response" && \
          node -e 'const v=require(process.argv[1]);process.exit(v.version === process.argv[2] && v.sourceSha === process.argv[3] ? 0 : 1)' \
            "$version_response" "$RELEASE_VERSION" "$RELEASE_SHA"; then
          # Also check /health returns ok:true (database pool ready)
          if curl -fsS --max-time "$curl_timeout" -H "$force_header" \
            https://server.usebeeline.app/health -o "$health_response" && \
            node -e 'const h=require(process.argv[1]);process.exit(h.ok === true ? 0 : 1)' \
              "$health_response"; then
            return 0
          fi
        fi
      fi
    fi
    remaining=$((deadline - SECONDS))
    [ "$remaining" -gt 0 ] || break
    sleep_for=$((remaining < 5 ? remaining : 5))
    sleep "$sleep_for"
  done
  echo "$machine did not become ready within 180s" >&2
  return 1
}
trap rollback_canary ERR

if [ "$(read_plan split)" = true ]; then
  echo "::warning::Server fleet is split ($previous_ref, $second_previous_ref); converging both Machines on $image_ref"
fi
canary_updated=1
deploy_machine "$canary" "$image_ref" canary "$previous_ref"
wait_for_machine_ready "$canary"

if [ -n "${SERVER_CANARY_REVIEW_SECRET:-}" ]; then
  echo "::add-mask::$SERVER_CANARY_REVIEW_SECRET"
  exchange_request="$RUNNER_TEMP/server-release/canary-token-request.json"
  exchange_response="$RUNNER_TEMP/server-release/canary-token-response.json"
  node - "$exchange_request" <<'NODE'
const fs = require('node:fs');
fs.writeFileSync(process.argv[2], JSON.stringify({ secret: process.env.SERVER_CANARY_REVIEW_SECRET }));
NODE
  exchange_status='000'
  for exchange_attempt in 1 2 3; do
    if exchange_status="$(curl -sS --max-time 12 -o "$exchange_response" -w '%{http_code}' \
      -H "fly-force-instance-id: $canary" -H 'Content-Type: application/json' \
      --data-binary "@$exchange_request" \
      https://server.usebeeline.app/v1/auth/review/exchange)"; then
      case "$exchange_status" in
        5??) ;;
        *) break ;;
      esac
    fi
    if [ "$exchange_attempt" -lt 3 ]; then sleep 5; fi
  done
  rm -f "$exchange_request"
  if [ "$exchange_status" != 200 ]; then
    echo "Canary access-token exchange failed with HTTP $exchange_status" >&2
    exit 1
  fi
  mapfile -t canary_tokens < <(node - "$exchange_response" <<'NODE'
const response = require(process.argv[2]);
if (typeof response.accessToken !== 'string' || response.accessToken.length === 0 ||
    typeof response.refreshToken !== 'string' || response.refreshToken.length === 0) {
  throw new Error('Canary access-token exchange returned incomplete tokens');
}
process.stdout.write(`${response.accessToken}\n${response.refreshToken}\n`);
NODE
  )
  canary_access_token="${canary_tokens[0]:-}"
  canary_refresh_token="${canary_tokens[1]:-}"
  test -n "$canary_access_token" -a -n "$canary_refresh_token" || {
    echo "Canary access-token exchange returned incomplete tokens" >&2
    exit 1
  }
  echo "::add-mask::$canary_access_token"
  echo "::add-mask::$canary_refresh_token"
  rm -f "$exchange_response"
elif [ -n "${SERVER_CANARY_PHONE_TOKEN:-}" ]; then
  canary_access_token="$SERVER_CANARY_PHONE_TOKEN"
  echo "::add-mask::$canary_access_token"
  echo "SERVER_CANARY_REVIEW_SECRET is unset; using the legacy canary phone token" >&2
else
  echo "Canary authentication requires SERVER_CANARY_REVIEW_SECRET or SERVER_CANARY_PHONE_TOKEN" >&2
  exit 1
fi

canary_samples="$RUNNER_TEMP/server-release/canary-samples.jsonl"
: > "$canary_samples"

# Seven samples over 90s; unified-release.mjs SERVER_CANARY_* must match.
for sample in $(seq 0 6); do
  if [ "$sample" -gt 0 ]; then sleep 15; fi
  force_header="fly-force-instance-id: $canary"
  if ! curl -fsS --max-time 12 -H "$force_header" https://server.usebeeline.app/health \
    -o "$RUNNER_TEMP/server-release/health.json"; then
    printf '{"ok":false}\n' > "$RUNNER_TEMP/server-release/health.json"
  fi
  if ! curl -fsS --max-time 12 -H "$force_header" https://server.usebeeline.app/version \
    -o "$RUNNER_TEMP/server-release/version.json"; then
    printf '{}\n' > "$RUNNER_TEMP/server-release/version.json"
  fi
  room_status="$(curl -sS --max-time 12 -o "$RUNNER_TEMP/server-release/room.json" -w '%{http_code}' \
    -H "$force_header" -H "Authorization: Bearer $canary_access_token" \
    "https://server.usebeeline.app/v1/phone/rooms/$SERVER_CANARY_ROOM_ID" || true)"
  sample_verdict="$RUNNER_TEMP/server-release/canary-sample-$sample.json"
  # Keep every verdict, including transient warmup failures. The
  # sustained-window check below decides whether promotion is safe.
  if node packages/scripts/unified-release.mjs server-canary-sample \
    --health "$RUNNER_TEMP/server-release/health.json" \
    --version "$RUNNER_TEMP/server-release/version.json" --room-status "$room_status" \
    --expected-version "$RELEASE_VERSION" --expected-sha "$RELEASE_SHA" \
    --output "$sample_verdict"; then :; fi
  node - "$canary_samples" "$sample_verdict" <<'NODE'
const fs = require('node:fs');
const verdict = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
fs.appendFileSync(process.argv[2], JSON.stringify({ at: new Date().toISOString(), verdict }) + '\n');
NODE
done

node packages/scripts/unified-release.mjs server-canary-promotion --samples "$canary_samples"
second_update_attempted=1
deploy_machine "$second" "$image_ref" second "$second_previous_ref"
wait_for_machine_ready "$second"
fleet_updated=1
trap - ERR
;;
step12)
set -euo pipefail
image_ref="${BEELINE_ACTION_VALUE_0}"
docker image inspect "$image_ref" >/dev/null 2>&1 || docker pull "$image_ref"
flyctl machine list --app beeline-server --json > "$RUNNER_TEMP/server-release/machines-drained.json"
while IFS= read -r previous; do
  docker run --rm --env MIGRATION_DATABASE_URL \
    -v "$PWD/packages/scripts:/app/packages/scripts:ro" \
    -v "$PWD/apps/server/contracts:/app/apps/server/contracts:ro" \
    -v "$RUNNER_TEMP/server-release:/proof:ro" \
    --entrypoint node "$image_ref" packages/scripts/run-contract-migrations.mjs \
    --machines /proof/machines-drained.json \
    --version "$RELEASE_VERSION" --sha "$RELEASE_SHA" --trees "/proof/trees-$previous.json"
done < "$RUNNER_TEMP/server-release/previous-refs"
;;
step13)
set -euo pipefail
flyctl machine list --app beeline-server --json > "$RUNNER_TEMP/server-release/free-agent-servers.json"
node -e 'for(const m of require(process.argv[1]).filter(m=>m.state!=="destroyed")) console.log(m.id)' "$RUNNER_TEMP/server-release/free-agent-servers.json" > "$RUNNER_TEMP/server-release/free-agent-server-ids"
test -s "$RUNNER_TEMP/server-release/free-agent-server-ids"
machine=$(head -n 1 "$RUNNER_TEMP/server-release/free-agent-server-ids")
# A rerun must revisit a failed refresh even when the servers shipped.
if [ -z "$IMAGE_REF" ]; then
  IMAGE_REF=$(flyctl machine exec "$machine" --app beeline-server "node -p 'require(\"/app/apps/server/assets/free-agent-image.json\").image'")
fi
[[ "$IMAGE_REF" == registry.fly.io/beeline-free-agents:*@sha256:* ]]
[[ "${IMAGE_REF##*@}" =~ ^sha256:[0-9a-f]{64}$ ]]
while read -r machine; do
  actual=$(flyctl machine exec "$machine" --app beeline-server "node -p 'require(\"/app/apps/server/assets/free-agent-image.json\").image'")
  if [ "$actual" != "$IMAGE_REF" ]; then
    echo "::error::Server $machine still uses an older free-agent image"
    exit 1
  fi
done < "$RUNNER_TEMP/server-release/free-agent-server-ids"
machine=$(head -n 1 "$RUNNER_TEMP/server-release/free-agent-server-ids")
# Machine exec starts at /, not the image WORKDIR. flyctl also exits
# successfully when the remote command fails; check the JSON receipt.
flyctl machine exec "$machine" --app beeline-server --json --timeout 120 \
  'node /app/apps/server/dist/index.js --refresh-free-agents' \
  > "$RUNNER_TEMP/server-release/free-agent-refresh.json"
node - "$RUNNER_TEMP/server-release/free-agent-refresh.json" <<'NODE'
const result = JSON.parse(require('node:fs').readFileSync(process.argv[2], 'utf8'));
if (!result || Array.isArray(result) || typeof result !== 'object') throw Error('Invalid Fly exec receipt');
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
// Fly omits exit_code for a successful command.
if (result.exit_code !== undefined && result.exit_code !== 0) {
  throw Error(`Free-agent refresh exited with code ${result.exit_code}`);
}
NODE
;;
free_agent_reply)
set -euo pipefail
echo "::add-mask::$SERVER_CANARY_REVIEW_SECRET"
node "$GITHUB_WORKSPACE/packages/scripts/release-steps/free-agent-reply-proof.mjs" | tee -a "$GITHUB_STEP_SUMMARY"
;;
*) echo "Unknown server-leg step: $1" >&2; exit 2 ;;
esac
