# Cards on the text column: rendered proof

Brief `cards-text-column`, revision 1, built from the approved mock "Cards on the text column" (frames 2 and 3).

`harness.tsx` renders this branch's real `ChoiceCard` (a workflow gate, fed through `readRoomViewMessage` -> `displayRoomMessage`) and `GrantRequestCard`. They sit in `AgentCardLine gutter` rows, the same way the Room transcript renderer places a card, between ordinary `TranscriptLine` messages. It uses the real Tamagui Bone and Obsidian themes and the real fonts.

Sections:
1. **Answered gate, then the same speaker.** The card frame starts on the prose left edge and ends on the right margin. It has no fill. Ruby's face is in the speaker gutter. The next Ruby message has no face and sits 12 px below.
2. **Open gate.** The gate continues Ruby's run, so its gutter is empty. It keeps the raised fill and its choices.
3. **Grant: open ask, then settled.** The open ask is raised. The settled grant below it has a border only.

## Files

- `web-{bone,obsidian}-{390,1440}.png`: desktop Chrome through React Native Web, at phone and wide widths.
- `android-bone-phone.png`, `android-bone-phone-grant.png`: Android emulator Chrome, portrait (411 dp).
- `android-obsidian-wide.png`, `android-obsidian-wide-2.png`: Android emulator Chrome, landscape (914 dp).

The Android captures run the same web harness in Chrome on the emulator. They are not a native build. The emulator's clock zone shows 04:04 in the card head instead of 09:04.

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
