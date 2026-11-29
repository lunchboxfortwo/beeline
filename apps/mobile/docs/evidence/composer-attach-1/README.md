# Composer clears when an attachment send starts: before and after

Captured on 2026-11-29 on the shared Android emulator (`emulator-5554`, API 36, 1080×2400, font scale 1.0), Bone theme.

`android-bone-send-moment-before-after.jpg`: the frame 0.8 s after tapping send, with the photo still uploading. Left is main, right is this PR.

- **Before (main):** the message with its loading image is already in the transcript, and the composer still holds "Here is the screenshot from this morning". This is the reported bug.
- **After (PR #294):** same frame, same loading image, and the composer is empty ("Message #beeline" placeholder).

All frames, per side (`android-bone-<main|pr>-<n>.jpg`):

1. `1-ready`: draft text and one staged photo, before the tap.
2. `2-sending`: 0.8 s after the tap, upload still running.
3. `3-sent`: after the 6 s upload finished.

`capture.sh` output, read from UIAutomator (`field` is the composer field; an empty field reports its placeholder):

```
main 1-ready:   field="Here is the screenshot from this morning" composer-chips=True
main 2-sending: field="Here is the screenshot from this morning" composer-chips=False
main 3-sent:    field="Message #beeline" composer-chips=False
pr 1-ready:     field="Here is the screenshot from this morning" composer-chips=True
pr 2-sending:   field="Message #beeline" composer-chips=False
pr 3-sent:      field="Message #beeline" composer-chips=False
```

(The script's `loading-row` check printed False in every frame. The loading image has no text label, so the screenshots are the check for that row.)

## What runs

`harness.tsx` drives the real `ChatSurfaceComposer` and the real transcript row (`OrdinaryLedgerMessage`) with the real send hook. The PR side uses this branch's `useChatComposerSend`. The main side uses `useChatComposerSend.main.tsx`, a verbatim copy from `339c0b7ef` with only its two relative imports made absolute. Only the network is faked: the photo (`photo.jpg`) "uploads" for 6 s, then signing, enqueue and delivery resolve at once. `metro.cjs` replaces `expo-router` with an inert router, and runs React Navigation's `useFocusEffect` as a plain effect, so nothing needs the app's navigation tree. The side comes from the launch URL (`beeline://proof?side=main|pr`).

## Repeat

Build from a writable copy, as in `apps/mobile/evidence/people-1/README.md`. Use `work.beeline.proof.composerattach` as the package id, so the emulator's Beeline app stays untouched. If the shared Gradle home is read-only, point `GRADLE_USER_HOME` at a private copy.

```sh
cd apps/mobile
CI=1 npx expo prebuild --platform android --no-install
# apply the package-id sed lines from people-1 with work.beeline.proof.composerattach, then:
BEELINE_PROOF_ENTRY="$PWD/docs/evidence/composer-attach-1/harness.tsx" \
EXPO_OVERRIDE_METRO_CONFIG="$PWD/docs/evidence/composer-attach-1/metro.cjs" \
ANDROID_HOME=/home/lunchbox/android-sdk NODE_ENV=production BEELINE_LOCAL_RELEASE=true \
  android/gradlew -p android :app:assembleRelease \
  --init-script "$PWD/docs/evidence/composer-attach-1/harness.gradle" \
  --no-daemon -PreactNativeArchitectures=x86_64 --max-workers=4
adb -H 127.0.0.1 -P 5037 -s emulator-5554 install -r android/app/build/outputs/apk/release/app-release.apk
docs/evidence/composer-attach-1/capture.sh main <outdir>
docs/evidence/composer-attach-1/capture.sh pr <outdir>
```

Gradle does not track the Metro config override as an input. After changing `metro.cjs`, delete `android/app/build/**/index.android.bundle` so the JS bundle is rebuilt.

The captured APK's SHA-256 was `0aa2ccfab2122f9efdc8e54b911da60d356a022df325ac103077f409cc0c3c49`. Signing and build paths make a rebuild's hash differ; the capture output is the check. After the capture, two type-only fixes went into `harness.tsx` so that the mobile typecheck passes: an `onDismiss` no-op on the row, and a typed cast on the composer props. The rendered output is the same.
