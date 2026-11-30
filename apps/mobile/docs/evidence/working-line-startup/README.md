# Working line during hosted startup: before and after

Captured on 2026-11-29 on the shared Android emulator (`emulator-5554`, 1080×2400), Bone theme. There are two release APKs, both built from this branch. Each bundles `harness.tsx` instead of the app entry, under its own package id (`work.beeline.proof.workingline`), so the emulator's Beeline install is not touched. The "before" APK is bundled with `main`'s `sources/buzz/room-indicators.ts`; the "after" APK uses this change. The captures are direct `adb screencap` output.

The harness feeds the real `selectComposerAckPresentation` the same fields `useChatTurnPresentation` passes, and renders the result with the real `TurnProgressLine`:

1. A hosted agent's machine is being created. The server projects the queued command as `starting`, and there is no server turn yet.
2. `startAgentTurn` has committed the server turn (`working`), and no output has streamed yet.

- [Contact sheet](before-after-android-bone.png) (top of each screen)
- [Before](before-android-bone.png): panel 1 shows "Beebee mulling… · Stop" with no running turn, and panel 2 shows the line with its clock.
- [After](after-android-bone.png): panel 1 shows no working line, and panel 2 still shows the line, clock and Stop before the first output.

Limits: this is the native renderer fed synthetic room state, not a signed-in chat with a real hosted machine boot. The server side of the same sequence is covered by `apps/server/src/free-agent-acquisition.test.ts`.

## Repeat

Build from a writable copy of `apps/mobile` as described in `apps/mobile/evidence/people-1/README.md` (prebuild, then the `sed` lines with `work.beeline.proof.workingline` as the package id). If the copy's root `node_modules` links `@beeline/*` to another checkout, add that checkout's `packages` folder to `watchFolders` in the copy's `metro.config.js`. Then, for each side:

```sh
EXPO_PUBLIC_WLS_SIDE=after \
BEELINE_PROOF_ENTRY="$PWD/docs/evidence/working-line-startup/harness.tsx" \
EXPO_OVERRIDE_METRO_CONFIG="$PWD/docs/evidence/quiet-workflow-lines/metro.cjs" \
ANDROID_HOME=/home/lunchbox/android-sdk NODE_ENV=production \
  android/gradlew -p android :app:assembleRelease \
  --init-script "$PWD/docs/evidence/quiet-workflow-lines/harness.gradle" \
  --no-daemon -PreactNativeArchitectures=x86_64 --max-workers=4
```

For "before", put `main`'s `sources/buzz/room-indicators.ts` in the copy and set `EXPO_PUBLIC_WLS_SIDE=before`. Install each APK, then run `capture-android.sh <side> <outdir>`. Other sessions may move the shared emulator's foreground, so the script keeps only a frame taken while the harness stayed on top.
