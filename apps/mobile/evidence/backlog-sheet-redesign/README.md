# Backlog sheet redesign: before and after

Rendered with the production components in Chrome (react-native-web, esbuild),
fixture data, Brass palette: Bone (light) and Obsidian (dark), Medium and Large
Text size, phone (390 × 844) and desktop (1280 × 900) widths. Each image labels
its panels: `before-*` is `main` at 622061d, `after-*` is this branch.

- `phone-<theme>-<size>.png`: sheet collapsed, State expanded, assignee picker
  open (before and after), then the thread title block and its picker sheet.
- `desktop-sheet-<theme>-<size>.png`: the desktop sheet in the same states.
- `desktop-thread-<theme>-<size>.png`: the thread title block and its picker.

## Android

Captured on the shared emulator (`emulator-5554`, API 36, 1080 × 2400) from a
release/Hermes APK. `native-proof.tsx` mounts the production `WorkSheet` and
`ThreadTitleBlock` with fixture data. Each `android-<theme>-<size>.png` shows
`before` (main at 622061d) above `after` (this branch): the sheet, State open,
the assignee picker, the thread title, and the thread's assignee picker.
Themes: Stone Light, Stone Dark, Bone and Obsidian. Sizes: Medium and Large.

Before main, State was an always-open segmented control, so its "State open"
panel matches the sheet panel.

Known layout, not changed here: a task title with spaces wraps as one block, so
its state mark sits at the right of the last line, not straight after the last
word. Thread names wrap at hyphens and keep the mark after the last word. The
thread header has drawn spaced titles the same way since before this change.

### Repeat

The corner's `node_modules` is read-only, so build from a writable copy of
`apps/mobile` with `node_modules` and `packages` linked to the repository and
the corner's `packages` and `apps` added to Metro's `watchFolders`.

```sh
cd apps/mobile
CI=1 npx expo prebuild --platform android --no-install
# In the generated, ignored android/ files only:
#   app/build.gradle: entryFile = file("../../evidence/backlog-sheet-redesign/native-proof.tsx")
#                     applicationId 'app.usebeeline.backlogproof'
#   AndroidManifest.xml: expo.modules.updates.ENABLED = false, and
#                        authorities "app.usebeeline." -> "app.usebeeline.backlogproof."
#   app/google-services.json: add a client for app.usebeeline.backlogproof
GRADLE_USER_HOME=<writable> ANDROID_HOME=/home/lunchbox/android-sdk NODE_ENV=production \
  android/gradlew -p android :app:assembleRelease --no-daemon --max-workers=2 \
  -PreactNativeArchitectures=x86_64
adb -H 127.0.0.1 -P 5037 -s emulator-5554 install -r android/app/build/outputs/apk/release/app-release.apk
python3 -I evidence/backlog-sheet-redesign/capture-android.py --serial emulator-5554 --phase after --out <raw>
```

For `--phase before`, copy `useChatThreadHeader.tsx`, `grammar-overlay.tsx`,
`NewTaskSheet.tsx`, `WorkAssigneePicker.tsx`, `WorkItemDetail.tsx` and
`ThreadHeader.tsx` from 622061d into the build copy and rebuild. Then run
`python3 -I evidence/backlog-sheet-redesign/compose-android.py <raw> evidence/backlog-sheet-redesign`.
