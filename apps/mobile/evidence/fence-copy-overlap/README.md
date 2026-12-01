# Fence copy overlap: Reproduction R1

All Android captures come from the shared emulator (`emulator-5554`, API 36, 1080 × 2400). The
fixture uses the exact fence from the reporter's screenshot:
`state attacking  targetId 12 want 12  damage dealt 24  workers harvesting 2/3  dragged into fight 0`.
Each sheet has one row per build and theme (before Obsidian, before Bone, after Obsidian, after
Bone). The columns are: opened; right after tapping `COPY`; after tapping `READ CLIPBOARD`.

- `android-r1-reporter-wrap.png`: body indent 20 dp, so the first line ends on `damage`, as on the
  reporter's phone. There the fence is drawn in a proportional face, which is narrower than the
  emulator's IBM Plex Mono. Before: `COPY` covers `damage`, as in the report. After: `COPY` has
  its own column and `damage` wraps to the next line.
- `android-r1-chat-column.png`: body indent 60 dp, the chat-body column. Before: `COPY` sits
  against `want 12`, and `COPIED` covers `12`. After: no overlap in either label state.

The fixture clears the clipboard when it opens. A read before the tap shows it empty
("clipboard not read"). After the tap, every run reads back 99 characters equal to the fence.
When the label changes to `COPIED`, its column widens and the text reflows a little.

`web-before.png` and `web-after.png` come from the built web app at 360 × 780. The R1 message was
seeded into the local fixture from `apps/mobile/scripts/run-chat-jitter-web.sh`. On main the
absolute copy box is not anchored to the fence on web and floats beside the author row.

## Android build

`proof.tsx` mounts the production `MonoMarkdown` with the reported fence, in the theme and
indent set by the deep link. It is built as its own release app, `app.usebeeline.fenceproof`, so the installed Beeline
app is untouched; the proof app was uninstalled after the run. Steps:
1. Copy the checkout with writable `node_modules`, since Gradle writes into them. Point the
   `@beeline/*` workspace links at the copy.
2. Run `npx expo prebuild --platform android --clean --no-install`.
3. In the generated project, set `react.entryFile` to `../../evidence/fence-copy-overlap/proof.tsx`
   and `applicationId` to `app.usebeeline.fenceproof`.
4. Give the push-routing provider the `app.usebeeline.fenceproof.` authority and turn off Expo
   Updates.
5. Add a `google-services.json` client for the new package.
6. Run `./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64`.

For "before", put main's `CodeBlock.tsx` in the copy and rebuild. Open a capture with
`adb shell am start -a android.intent.action.VIEW -d 'beeline://proof?mode=dark|light&inset=20|60' app.usebeeline.fenceproof`.
Taps use the accessibility labels `Copy all text` and `Read clipboard` from a `uiautomator` dump.

The full chat flow did not run on Android. The fixture server's sign-in needs its review secret
passed to the emulator as a deep link, and that is visible in the shared device's logs.
