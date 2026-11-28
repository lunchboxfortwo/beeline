# Quiet workflow lines: before and after

Captured on 2026-11-28 from two Expo web exports of this branch: one with the previous `transcript-pills.ts` (before) and one with this change (after). A temporary route, not committed, fed the same transcript rows through the real `readRoomViewMessage`, `displayRoomMessage`, `foldTranscriptRows` and `useChatTranscriptRenderer`. Headless Chrome took the web shots. "Phone" is a 390×844 mobile viewport at 2× scale. "Web" is 1280×800. Bone and Obsidian are the app's light and dark themes.

Rows in the transcript, oldest first:

1. Person message.
2. Run start: "Ruby started workflow morning-card-2026-11-28 · run 215b8d09".
3. Answered gate card: "Start both of today's Backlog fixes?".
4. Gate answer: "lunchboxfortwo picked start_all · at choose so run 215b8d09 went to fix_all".
5. Person message.
6. Normal finish: "Ruby handed off done · run 215b8d09 of morning-card-2026-11-28".
7. Agent message.
8. Failed run: "Ruby handed off blocked · run 9a41c2e0 went to failed".
9. Cancelled run, a System notice. It sits inside the existing system pill in both builds.

After the change, rows 2, 4 and 6 are gone. The gate card, the failed-run line and the cancelled-run notice still show. Nothing else changes.

- [Contact sheet](before-after.png)
- Before: [phone Bone](before-phone-bone.png), [phone Obsidian](before-phone-obsidian.png), [web Bone](before-web-bone.png), [web Obsidian](before-web-obsidian.png)
- After: [phone Bone](after-phone-bone.png), [phone Obsidian](after-phone-obsidian.png), [web Bone](after-web-bone.png), [web Obsidian](after-web-obsidian.png)

## Native Android

Captured on 2026-11-28 on the shared Android emulator (`emulator-5554`, 1080×2400). Two release APKs were built from this branch. Both bundle `harness.tsx` instead of the app entry, under their own package id (`work.beeline.proof.quietlines`), so the emulator's Beeline install stays untouched. The "before" APK is bundled with `main`'s `transcript-pills.ts`; the "after" APK uses this change. The harness feeds rows 1–9 above through the real `readRoomViewMessage`, `displayRoomMessage`, `foldTranscriptRows` and `useChatTranscriptRenderer`. It opens in Bone and switches to Obsidian after 15 seconds. The captures are direct `adb screencap` output.

- [Android contact sheet](before-after-android.png)
- Before: [Bone](before-android-bone.png), [Obsidian](before-android-obsidian.png)
- After: [Bone](after-android-bone.png), [Obsidian](after-android-obsidian.png)

`capture-android.sh` also reads each screen with UIAutomator. Before, in both themes: the run-start, gate-answer and normal-finish lines show. After, in both themes: none of them show. The gate card ("Start both of today's Backlog fixes?") and the failed-run line show in all four.

Repeat, from a writable copy of `apps/mobile` (see `apps/mobile/evidence/people-1/README.md` for the copy and the `sed` lines, with `work.beeline.proof.quietlines` as the package id):

```sh
CI=1 npx expo prebuild --platform android --no-install
# apply the package-id sed lines, then for each side:
EXPO_PUBLIC_QWL_SIDE=after \
BEELINE_PROOF_ENTRY="$PWD/docs/evidence/quiet-workflow-lines/harness.tsx" \
EXPO_OVERRIDE_METRO_CONFIG="$PWD/docs/evidence/quiet-workflow-lines/metro.cjs" \
ANDROID_HOME=/home/lunchbox/android-sdk NODE_ENV=production \
  android/gradlew -p android :app:assembleRelease \
  --init-script "$PWD/docs/evidence/quiet-workflow-lines/harness.gradle" -PreactNativeArchitectures=x86_64
```

For the "before" APK, put `main`'s `sources/buzz/transcript-pills.ts` in the copy and set `EXPO_PUBLIC_QWL_SIDE=before`. Copy each APK to `$HOME/qwl-build/<side>.apk` and run `capture-android.sh <side> <outdir>`.

Limits: this is the native renderer with a synthetic transcript, not a signed-in chat. After release, the live #beeline reproduction from the brief (28 Nov around 09:08 ET) is the device check.
