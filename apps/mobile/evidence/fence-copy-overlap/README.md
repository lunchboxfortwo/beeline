# Fence copy overlap: Reproduction R1

`android-r1.png`, top to bottom, all from the shared emulator (`emulator-5554`, API 36, 1080 × 2400):
1. Before (main's `CodeBlock.tsx`): `COPY` is drawn into the fence's first line, against `want 12`.
2. After: `COPY` has its own column and the text wraps before it.
3. After, right after tapping `COPY`.
4. After, once `READ CLIPBOARD` is tapped: the clipboard holds the whole fence (113 chars), equal to the source.

`web-before.png` and `web-after.png` come from the built web app at 360 × 780. The R1 message was
seeded into the local fixture from `apps/mobile/scripts/run-chat-jitter-web.sh`. On main the
absolute copy box is not anchored to the fence on web and floats beside the author row.

## Android build

`proof.tsx` mounts the production `MonoMarkdown` with the R1 message, indented to the chat-body
column. It is built as its own release app, `app.usebeeline.fenceproof`, so the installed Beeline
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

For "before", put main's `CodeBlock.tsx` in the copy and rebuild. Taps use the accessibility
labels `Copy all text` and `Read clipboard` from a `uiautomator` dump.

The full chat flow did not run on Android. The fixture server's sign-in needs its review secret
passed to the emulator as a deep link, and that is visible in the shared device's logs.
