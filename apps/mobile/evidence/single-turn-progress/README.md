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

## Stand-in proof

`proof.tsx` mounts the production `OrdinaryLedgerMessage` (a settled message
from the working agent, a human reply, and a live `ActivityTimeline` row with
an active running tool and streaming draft) above the production
`TurnProgressLine` inside `TamaguiProvider` with Space Grotesk and IBM Plex
Mono fonts on Expo Web in headless Google Chrome across Bone (`light_brass`)
and Obsidian (`dark_brass`) at phone (`390×720`, 2×) and web (`1100×680`, 1×)
viewports.

## Measured (built Expo Web app)

Before (`main` `89cc6804`):
- `before-phone-bone`: `workingAvatars=2`, `toolSpinners=1`, `statusSpinners=1`
- `before-phone-obsidian`: `workingAvatars=2`, `toolSpinners=1`, `statusSpinners=1`
- `before-web-bone`: `workingAvatars=2`, `toolSpinners=1`, `statusSpinners=1`
- `before-web-obsidian`: `workingAvatars=2`, `toolSpinners=1`, `statusSpinners=1`

After (this branch):
- `after-phone-bone`: `workingAvatars=0`, `toolSpinners=0`, `statusSpinners=1`
- `after-phone-obsidian`: `workingAvatars=0`, `toolSpinners=0`, `statusSpinners=1`
- `after-web-bone`: `workingAvatars=0`, `toolSpinners=0`, `statusSpinners=1`
- `after-web-obsidian`: `workingAvatars=0`, `toolSpinners=0`, `statusSpinners=1`

## Run

```bash
node apps/mobile/evidence/single-turn-progress/serve.mjs
node apps/mobile/evidence/single-turn-progress/shots.mjs apps/mobile/evidence/single-turn-progress after http://127.0.0.1:8133/
```
