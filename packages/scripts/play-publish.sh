#!/usr/bin/env bash
#
# Upload an Android App Bundle to a Google Play track through the
# AndroidPublisher REST API: create edit → upload bundle → tracks.update →
# commit. Called after
# packages/scripts/play-token.mjs has minted an access token for the Play service
# account in the GOOGLE_PLAY_SERVICE_ACCOUNT_JSON secret.
#
# Required environment:
#   ACCESS_TOKEN     — OAuth access token with the androidpublisher scope
#   PACKAGE_NAME     — app.usebeeline
#   AAB_PATH         — path to the .aab built by EAS (signed by the EAS upload key)
#   MAPPING_PATH     — nonempty R8 mapping extracted from that exact AAB
#   MAPPING_ARCHIVE_DIR — directory for version-code-named mapping artifacts
#   RELEASE_NAME     — release name shown in Play Console: "<app version> (<release marker>)"
# Optional:
#   TRACK            — production by default; beta only when explicitly selected
#   RELEASE_STATUS   — completed (full rollout after review)
#   CHANGELOG_DIR    — per-versionCode release notes dir; <versionCode>.txt wins,
#                      default.txt otherwise (default: the en-US fastlane dir)
#   PUBLISH_LISTING=true — explicit owner consent unlocks the listing-change gate
#   PLAY_DEFER_COMMIT=1 — leave commit to the workflow CD gate (writes edit_id to GITHUB_OUTPUT)
#   PLAY_LISTING_BASELINE — pre-upload listing snapshot file for the CD gate
#   PLAY_EXPECTED_VERSION_CODE — verified AAB versionCode; reuse an identical bundle already on Play
#   PLAY_DRY_RUN=1   — print the API calls instead of making them (see play-api.sh)

set -euo pipefail

# shellcheck source=packages/scripts/play-api.sh
source "$(dirname "${BASH_SOURCE[0]}")/play-api.sh"

: "${AAB_PATH:?AAB_PATH env var is required}"
export TRACK="${TRACK:-production}"
export RELEASE_STATUS="${RELEASE_STATUS:-completed}"
if { [ "$TRACK" != production ] && [ "$TRACK" != beta ]; } || [ "$RELEASE_STATUS" != completed ]; then
  echo "::error::Android releases require TRACK=production (or explicit beta) and RELEASE_STATUS=completed" >&2
  exit 1
fi
: "${RELEASE_NAME:?RELEASE_NAME env var is required}"
CHANGELOG_DIR="${CHANGELOG_DIR:-apps/mobile/fastlane/metadata/android/en-US/changelogs}"

if [ ! -f "$AAB_PATH" ]; then
  echo "::error::AAB file not found at $AAB_PATH" >&2
  exit 1
fi

# Fail before creating a Play edit if the exact build's mapping is absent.
: "${MAPPING_PATH:?MAPPING_PATH env var is required}"
test -s "$MAPPING_PATH" || { echo "::error::R8 mapping missing or empty: $MAPPING_PATH" >&2; exit 1; }
: "${MAPPING_ARCHIVE_DIR:?MAPPING_ARCHIVE_DIR env var is required}"
expected_code="${PLAY_EXPECTED_VERSION_CODE:-}"
if [ -n "$expected_code" ] && [[ ! "$expected_code" =~ ^[1-9][0-9]*$ ]]; then
  echo '::error::Invalid expected version code' >&2
  exit 1
fi

echo "1/4 Creating edit..."
edit_id=$(api POST "$API/edits" -H "Content-Length: 0" | json_field id)
echo "  edit id: $edit_id"
export PLAY_EDIT_ID="$edit_id"

# Match the exact uploaded bytes before reusing a version code.
existing_sha=
if [ -n "$expected_code" ]; then
  existing_sha=$(api GET "$API/edits/$edit_id/bundles" | python3 -c '
import json, re, sys
for bundle in json.load(sys.stdin).get("bundles", []):
  if str(bundle["versionCode"]) == sys.argv[1]:
    digest = bundle.get("sha256")
    if not isinstance(digest, str) or not re.fullmatch("[0-9a-fA-F]{64}", digest):
      sys.exit("Play returned no valid SHA-256 for versionCode " + sys.argv[1])
    print(digest.lower())
    break
' "$expected_code")
  if [ -n "$existing_sha" ] && [ "$existing_sha" != "$(sha256sum "$AAB_PATH" | cut -d ' ' -f 1)" ]; then
    echo "::error::Play versionCode $expected_code belongs to a different AAB" >&2
    exit 1
  fi
fi

# Only a completed release on the selected track counts as shipped. The
# unified release names its build by release marker; a verified AAB uses its versionCode.
tracks=$(api GET "$API/edits/$edit_id/tracks")
shipped_code=$(RELEASE_NAME="$RELEASE_NAME" python3 -c '
import json, os, sys
expected_code = sys.argv[1]
for track in json.load(sys.stdin).get("tracks", []):
  if track.get("track") != os.environ["TRACK"]:
    continue
  for release in track.get("releases", []):
    codes = [str(code) for code in (release.get("versionCodes") or [])]
    if release.get("status") != "completed" or not codes:
      continue
    if expected_code and expected_code in codes:
      print(expected_code)
      sys.exit(0)
    if not expected_code and release.get("name") == os.environ["RELEASE_NAME"]:
      print(max(int(code) for code in codes))
      sys.exit(0)
' "$expected_code" <<< "$tracks")
if [ -n "$shipped_code" ]; then
  if [ -n "$expected_code" ] && [ -z "$existing_sha" ]; then
    echo "::error::Play lists versionCode $expected_code on $TRACK but its bundle could not be verified" >&2
    exit 1
  fi
  api DELETE "$API/edits/$edit_id" >/dev/null
  echo "  $RELEASE_NAME already shipped as versionCode $shipped_code; nothing uploaded"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    { echo "already_shipped=true"; echo "version_code=$shipped_code"; } >> "$GITHUB_OUTPUT"
  fi
  exit 0
fi
if [ "${PUBLISH_LISTING:-false}" != "true" ]; then
  PLAY_LISTING_BASELINE="${PLAY_LISTING_BASELINE:-$(mktemp)}"
  export PLAY_LISTING_BASELINE
  node "$(dirname "${BASH_SOURCE[0]}")/play-listing-lock.mjs" snapshot "$PLAY_LISTING_BASELINE"
fi

if [ -n "$existing_sha" ]; then
  version_code="$expected_code"
  echo "2/4 Reusing uploaded AAB versionCode $version_code"
else
  echo "2/4 Uploading AAB ($(du -h "$AAB_PATH" | awk '{print $1}'))..."
  version_code=$(api POST "$UPLOAD_API/edits/$edit_id/bundles?uploadType=media" \
    -H "Content-Type: application/octet-stream" \
    --data-binary "@${AAB_PATH}" | json_field versionCode)
  echo "  uploaded versionCode: $version_code"
fi

[[ "$version_code" =~ ^[0-9]+$ ]] || { echo '::error::Invalid uploaded version code' >&2; exit 1; }
if [ -n "$expected_code" ] && [ "$version_code" != "$expected_code" ]; then
  echo "::error::Play returned versionCode $version_code; expected $expected_code" >&2
  exit 1
fi
mkdir -p "$MAPPING_ARCHIVE_DIR/$version_code"
cp "$MAPPING_PATH" "$MAPPING_ARCHIVE_DIR/$version_code/mapping.txt"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "version_code=$version_code" >> "$GITHUB_OUTPUT"
fi

if [ -z "$existing_sha" ]; then
  api POST "$UPLOAD_API/edits/$edit_id/apks/$version_code/deobfuscationFiles/proguard?uploadType=media" \
    -H "Content-Type: application/octet-stream" --data-binary "@${MAPPING_PATH}" >/dev/null
fi

echo "3/4 Setting $TRACK track release ($RELEASE_NAME, status=$RELEASE_STATUS)..."
# Release notes ("What's new"): the per-versionCode file wins, then default.txt;
# with neither the release ships without notes. Play caps notes at 500 chars.
notes_file="$CHANGELOG_DIR/$version_code.txt"
[ -f "$notes_file" ] || notes_file="$CHANGELOG_DIR/default.txt"
RELEASE_NOTES=""
if [ -f "$notes_file" ]; then
  RELEASE_NOTES="$(cat "$notes_file")"
  echo "  release notes from: $notes_file"
fi

track_body=$(VERSION_CODE="$version_code" RELEASE_NOTES="$RELEASE_NOTES" python3 -c '
import json, os
release = {
  "name": os.environ["RELEASE_NAME"],
  "status": os.environ["RELEASE_STATUS"],
  "versionCodes": [os.environ["VERSION_CODE"]],
}
notes = os.environ.get("RELEASE_NOTES", "").strip()
if notes:
  release["releaseNotes"] = [{"language": "en-US", "text": notes}]
print(json.dumps({"track": os.environ["TRACK"], "releases": [release]}))
')

api PUT "$API/edits/$edit_id/tracks/$TRACK" \
  -H "Content-Type: application/json" \
  --data "$track_body" > /dev/null
echo "  track release configured"
if [ -n "$expected_code" ]; then
  python3 -c '
import json, os, sys
for track in json.load(sys.stdin).get("tracks", []):
  if track.get("track") == os.environ["TRACK"]:
    for release in track.get("releases", []):
      if release.get("status") == "draft":
        draft = {"name": release.get("name"), "versionCodes": release.get("versionCodes") or []}
        print("  track update replaces draft " + json.dumps(draft))
' <<< "$tracks"
fi

if [ "${PLAY_DEFER_COMMIT:-0}" = "1" ]; then
  : "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required when deferring commit}"
  echo "edit_id=$edit_id" >> "$GITHUB_OUTPUT"
  echo "Build upload prepared; CD listing gate must pass before commit"
  exit 0
fi

echo "4/4 Committing edit..."
bash "$(dirname "${BASH_SOURCE[0]}")/play-commit-build.sh"
echo "  edit committed — versionCode $version_code is on the $TRACK track as $RELEASE_STATUS"
echo ""
echo "Play Console: $(play_console_url)"
echo "  open the app → ${TRACK} to see release $RELEASE_NAME"
