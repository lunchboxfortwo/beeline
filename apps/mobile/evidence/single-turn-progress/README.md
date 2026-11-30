# Single turn progress indicator (`single-turn-progress-1`)

Removes duplicate live progress indicators inside chat and thread transcripts so
`TurnProgressLine` above the composer is the sole live progress indicator on a
chat screen:

- Settled and live agent avatars in the transcript (`OrdinaryLedgerMessage`,
  `TranscriptLine`, `ActivityTimeline`) no longer render the pulsing gold
  `alive` ring.
- Live running tool rows (`ActivityTimeline` / `ToolRunGroupRow`) render their
  live label with a quiet right chevron (`›`) to open `ToolOutputSheet` on tap,
  without a second `<Spinner>`.
- `TurnProgressLine` continues to render its `<Spinner>`, working avatar,
  label, elapsed counter, and `Stop` control unchanged.
- Non-transcript roster and list surfaces (`MemberRosterRow`) continue to show
  the agent `alive` ring unchanged.

## Native Android phone captures

Captured on the shared Android emulator (`emulator-5554`, `1080×2400` at
`420 dpi`, Android API 36, Expo Go `55.0.7`) using the isolated Expo Go fixture
`proof.tsx` mounting the production `OrdinaryLedgerMessage` (settled working-agent
message, human reply, and live `ActivityTimeline` row with an active running tool
and streaming draft) above the production `TurnProgressLine` inside
`TamaguiProvider` with Space Grotesk and IBM Plex Mono fonts.

Because Expo Go `55.0.7` omits custom native modules and ships
`react-native-svg@15.15.3`, `serve.mjs` (`PROOF_NATIVE=1`) temporarily aliases
`react-native-reanimated`, `react-native-device-info`, `react-native-mmkv`, and
`react-native-keyboard-controller` to local static stubs and points
`react-native-svg` at an out-of-repo `15.15.3` copy in `$TMPDIR`, restoring
`apps/mobile/index.ts` and `apps/mobile/metro.config.js` on exit.

- Before (`origin/main` `89cc6804`): `before-phone-bone.png`, `before-phone-obsidian.png` — shows 2 gold `alive` rings on Crayon's settled and live transcript avatars, 1 `<Spinner>` next to `Running command`, and 1 `<Spinner>` in `TurnProgressLine`.
- After (this branch): `after-phone-bone.png`, `after-phone-obsidian.png` — `workingAvatars=0`, `toolSpinners=0`, `statusSpinners=1` (`hasRunningCommand=true`, `hasStatusLine=true`). Transcript avatars have no gold ring, `Running command ›` has no spinner, and `TurnProgressLine` is the sole progress indicator.

## Web captures

Captured in headless Google Chrome (`1100×680`, `1×`) rendering the same
production `proof.tsx` entry over Expo Web in Bone (`light_brass`) and Obsidian
(`dark_brass`):

- Before (`origin/main` `89cc6804`): `before-web-bone.png`, `before-web-obsidian.png` — `workingAvatars=2`, `toolSpinners=1`, `statusSpinners=1`.
- After (this branch): `after-web-bone.png`, `after-web-obsidian.png` — `workingAvatars=0`, `toolSpinners=0`, `statusSpinners=1`.

## Repeat

Native Android (shared emulator `emulator-5554`):

```bash
mkdir -p "$TMPDIR/rn-svg-15"
npm --prefix "$TMPDIR/rn-svg-15" install --no-save --package-lock=false --ignore-scripts --legacy-peer-deps react-native-svg@15.15.3
PROOF_NATIVE=1 PROOF_PORT=8135 PROOF_SVG_DIR="$TMPDIR/rn-svg-15" node apps/mobile/evidence/single-turn-progress/serve.mjs > "$TMPDIR/serve-android.log" 2>&1 &
node apps/mobile/evidence/single-turn-progress/capture-android.mjs apps/mobile/evidence/single-turn-progress after "$TMPDIR/serve-android.log" 8135
```

Web (Expo Web + Chrome):

```bash
node apps/mobile/evidence/single-turn-progress/serve.mjs
node apps/mobile/evidence/single-turn-progress/shots.mjs apps/mobile/evidence/single-turn-progress after http://127.0.0.1:8133/
```
