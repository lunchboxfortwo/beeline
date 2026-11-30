# Phone layout settle proof

`fixture/` is an Expo Router app. It renders the production components from
the checkout around it and stubs only sign-in, storage, socket and server
modules (`fixture/stubs`). `lib/probe.tsx` logs one `SETTLE` line each time a
watched region lays out. A region that settles logs a second line at a new
position or size without any input.

The same fixture was built twice: once against `origin/main` (2d39024ca), which
gives `before`, and once against this branch, which gives `after`. Both were
built in Bone and Obsidian.

## Mobile Web (squire, Chrome 390x844 @2x)

`kit/capture-web.mjs` records every frame's rect for the watched test IDs and
saves screenshots. It writes `captures/web-<side>-<theme>/results.json`.

| check | before (Bone, Obsidian) | after (Bone, Obsidian) |
| --- | --- | --- |
| Team page moves after leaving Chats with search open | moved | steady |
| Failed single preview: title moves | moved | steady |
| Compact TalkDock: composer text rewraps while opening | rewrapped | steady |
| Launch page, collapsed Chats, Tasks, repo heading, Talk transcript gap | steady | steady |

## Android (squire shared emulator, 1080x2400)

`kit/build-android.sh` swaps the fixture's Hermes bundle into a renamed
release APK (`app.usebeeline.settleprf`). `kit/capture-android.py` drives it
and prints the layouts of each region as `[y, height]` in dp.

| region | before | after |
| --- | --- | --- |
| Chats page on launch | `[105,810]` then `[105,701]` (tab bar shrinks the page) | `[105,702]` then `[105,701]` (1 dp rounding) |
| Team page after Chats search | `[165,641]` then `[105,701]` (search header gap leaks in) | `[105,701]` only |
| Failed single preview card | `[110,362]` then `[110,198]` | `[110,362]` only |
| Row under the card | `[485,23]` then `[321,23]` | `[485,23]` only |
| Room sheet row (owner menu) | `[52,47]`, `[0,47]` | same as before |

TalkDock on Android is shown in `talk-2-open` … `talk-5-multiline`. The open
pill holds the composer at full width. A three-line draft grows the pill, and
the transcript stays directly above it with the keyboard up. In the Obsidian
"before" capture, the same draft is cut to two lines.

The Room repository heading did not move in this fixture on either side or
platform, so these captures prove no change there. The unit test
`RepositoryChoice.test.tsx` covers that fix.
