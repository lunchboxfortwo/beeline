# Tasks drag and drop: Android proof

Captured on 2026-11-29 on the shared Android emulator (API 36, 1080×2400, 420 dpi, font scale 1.0) with real touch events (`input motionevent`), not taps on test hooks.

`harness.tsx` mounts this branch's real `WorkBoard` and main's `WorkBoard` (`WorkBoard.main.tsx` and `work-board-dnd.main.ts`, copies from `622061db7`) on the same board: 3 In progress, 22 Backlog and 3 Done tasks. It uses the real Tamagui themes, fonts and gesture root. `metro.cjs` swaps only `expo-router` for an inert router. A move updates the board after 150 ms and re-sorts it with the server's order (newest change first). This stands in for the server.

## Sheets

One sheet per theme: `android-light_stone.jpg` (Stone Light), `android-dark_stone.jpg` (Stone Dark), `android-light_brass.jpg` (Bone) and `android-dark_brass.jpg` (Obsidian). Top row: before (main). Bottom row: after (this branch). Columns, left to right:

1. A Backlog row held, then dragged over In progress.
2. An In progress row dragged over the closed Done section.
3. A Done row dragged deep into the open Backlog, with the Backlog name scrolled off.
4. Right after the drop from column 1.

Before: no lifted copy follows the finger, and only a faded row shows what moves. In column 2, every closed section is outlined with "Drop here" at once. In column 3, Backlog is outlined, but its "Drop here" sits with the name, which is scrolled off. Nothing in view shows where the task will land, which is the misalignment that was reported. In the Stone Light run of column 1, Backlog was outlined while the finger was over In progress. Column 4 has no toast.

After: the lifted copy sits above the finger, and only the section under it is highlighted. The slot holds only the arrow, under the section name. In column 3 the Backlog name and slot are pinned to the top of the list. Closed Done shows its slot without opening. After the drop, the task is first in In progress, and the "Moved to In progress" toast shows with Undo.

`android-edge-autoscroll.jpg`: an In progress row held near the bottom edge. The list scrolls by itself, and the Backlog name and slot pin once the name scrolls off.

## Video

`android-hold-drag-and-swipe.mp4` (posted in the thread, 19 s, Stone Light) shows:

- Two quick swipes that start on rows. The list scrolls and nothing lifts.
- A row held, dragged to In progress and dropped.
- Undo, which puts the task back in Backlog.

## Bug found and fixed here

The first Android run drew the lifted copy one status bar (136 px, 52 dp) below where it should be. Hit testing was off by the same amount. Android's `measureInWindow` leaves out the status bar, but the gesture's `absoluteY` includes it. `measureWindowRect` now measures native views with `measure` page coordinates, which use the same frame as the pointer. All the after captures are from the fixed build.

## Repeat

Build from a writable copy, as in `apps/mobile/evidence/people-1/README.md`. Copy root `node_modules` and `packages` as real folders, because Metro does not watch symlinked folders. Use `work.beeline.proof.tasksdnd` as the package id:

```sh
CI=1 npx expo prebuild --platform android --no-install
# apply the package-id sed lines from people-1, then:
BEELINE_PROOF_ENTRY="$PWD/docs/evidence/tasks-dnd/harness.tsx" \
EXPO_OVERRIDE_METRO_CONFIG="$PWD/docs/evidence/tasks-dnd/metro.cjs" \
ANDROID_HOME=/home/lunchbox/android-sdk NODE_ENV=production \
  android/gradlew -p android :app:assembleRelease \
  --init-script "$PWD/docs/evidence/tasks-dnd/harness.gradle" -PreactNativeArchitectures=x86_64
```

Install the APK, then run `capture.sh <main|pr> <light_stone|dark_stone|light_brass|dark_brass> <outdir>` for each side and theme. It switches side and theme with `beeline://proof?side=…&theme=…&reset=1`.

Limits: the board is synthetic, not a signed-in account. iOS was not run (no simulator on this host; skipped by request).
