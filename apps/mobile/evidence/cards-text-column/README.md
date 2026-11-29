# Cards on the text column: rendered proof

Brief `cards-text-column`, revision 1, built from the approved mock "Cards on the text column" (frames 2 and 3).

`harness.tsx` renders this branch's real `ChoiceCard` (a workflow gate, fed through `readRoomViewMessage` -> `displayRoomMessage`) and `GrantRequestCard`. They sit in `AgentCardLine gutter` rows, the same way the Room transcript renderer places a card, between ordinary `TranscriptLine` messages. It uses the real Tamagui Bone and Obsidian themes and the real fonts.

Sections:
1. **Answered gate, then the same speaker.** The card frame starts on the prose left edge and ends on the right margin. It has no fill. Ruby's face is in the speaker gutter. The next Ruby message has no face and sits 12 px below.
2. **Open gate.** The gate continues Ruby's run, so its gutter is empty. It keeps the raised fill and its choices.
3. **Grant: open ask, then settled.** The open ask is raised. The settled grant below it has a border only.

## Native Android Room transcript

`room-harness.tsx` mounts the production Room row pipeline: `useChatTranscriptRenderer` -> `useRoomMessageRenderItem` -> `RoomMessageCell`. Speaker runs come from the production `continuedSpeakerIds` and `ledgerSpeakerKey`. The rows are fixtures: an answered gate, an open gate, an open grant followed by the settled grant, and an open thread proposal, with prose between them. The real Room screen needs a signed-in account, which this environment does not have. The harness reads and writes nothing in production.

It ran as the embedded bundle of a locally built x86_64 release APK (`app.usebeeline.cardsproof`) on the shared API emulator (1080x2400, 420 dpi). The emulator's clock zone shows the 09:0x fixture times as 04:0x.

- `android-native-bone-phone-1.png`: portrait, 411 dp. Answered gate (border only, Ruby's face in the gutter), then Ruby's next message without a face. Open gate (raised, empty gutter because it continues Ruby's run).
- `android-native-bone-phone-2.png`: portrait. Open grant (raised), settled grant (border only), open thread proposal on the prose column.
- `android-native-bone-wide-1.png`, `-2.png`, `-3.png`: landscape, 914 dp. The same answered gate, open gate, grants and proposal.
- `android-native-obsidian-phone-1.png`, `-2.png`: portrait, dark theme.

Build it again from a writable copy of `apps/mobile` with its own copy of `node_modules`, because the corner's `node_modules` is read-only:

```sh
CI=1 npx expo prebuild --platform android --no-install
# In the generated android/ files only:
#   app/build.gradle: entryFile = file("../../evidence/cards-text-column/room-harness.tsx")
#                     applicationId 'app.usebeeline.cardsproof'
#   AndroidManifest.xml: expo.modules.updates.ENABLED = false,
#                        authorities "app.usebeeline." -> "app.usebeeline.cardsproof."
#   app/google-services.json: add a client for app.usebeeline.cardsproof
GRADLE_USER_HOME=<writable> ANDROID_HOME=/home/lunchbox/android-sdk NODE_ENV=production \
  android/gradlew -p android :app:assembleRelease --no-daemon --max-workers=2 -PreactNativeArchitectures=x86_64
adb -H 127.0.0.1 -P 5037 -s emulator-5554 install -r android/app/build/outputs/apk/release/app-release.apk
```

## Web

`harness.tsx` places the cards by hand, the way the renderer does. `web-{bone,obsidian}-{390,1440}.png` show it in desktop Chrome through React Native Web, at phone and wide widths.

Web capture output, measured from the DOM: the prose left edge, then each card frame's left-right edges and fill, then the number of gutter faces.

```
bone 390 answered: prose left 60 | frames 60-374 rgba(0, 0, 0, 0) | faces 2
bone 390 open: prose left 60 | frames 60-374 rgb(236, 228, 213) | faces 1
bone 390 grant: prose left 60 | frames 60-374 rgb(236, 228, 213) ; 60-374 rgba(0, 0, 0, 0) | faces 2
bone 1440 answered: prose left 400 | frames 400-1084 rgba(0, 0, 0, 0) | faces 2
bone 1440 open: prose left 400 | frames 400-1084 rgb(236, 228, 213) | faces 1
obsidian 390 open: prose left 60 | frames 60-374 rgb(25, 14, 33) | faces 1
obsidian 1440 grant: prose left 400 | frames 400-1084 rgb(25, 14, 33) ; 400-1084 rgba(0, 0, 0, 0) | faces 2
```

## Repeat the capture

From `apps/mobile`:

```sh
EXPO_OVERRIDE_METRO_CONFIG="$PWD/evidence/cards-text-column/metro.cjs" CI=1 npx expo start --port 19251 --web --offline
# in another shell
CTC_PLAYWRIGHT="$PWD/../../node_modules/playwright-core/index.mjs" node evidence/cards-text-column/capture-web.mjs evidence/cards-text-column
```

It exits 1 if a card frame does not start on the prose left edge.
