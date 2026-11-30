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

## Signed-in Mobile Web (squire, local `@beeline/server`, Chrome 390x844 @2x)

This run uses the real app, not the fixture. `kit/live-web.sh` creates a
disposable `beeline_latency_rig_phone_settle_<pid>` database, migrates it,
seeds it with `packages/scripts/latency-rig/seed-local.mjs` and builds the web
app against a local server. It then signs in through the local `/review/` link
and runs `kit/capture-live-web.mjs` in Bone (light) and Obsidian (dark):

```sh
bash apps/mobile/evidence/phone-layout-settle/kit/live-web.sh <checkout> <main|branch> <out root>
```

Every step has a timeout: database 30 s, migrate 300 s, seed 120 s, web export
900 s, each capture 240 s, servers 1800 s. Each Playwright action times out
after 15 s. On exit or interrupt, the script stops both servers and drops the
database. The capture always closes the browser.

Each step records, per frame, the top of the first content text, the header
height and the tab bar top. A step "settles" when the page moves again after
the tab switch has landed. `captures/live-web-runs.json` lists all runs.

| step | main (Bone + Obsidian) | branch (Bone + Obsidian) |
| --- | --- | --- |
| Team after Chats with search open | text lands at 143, then moves to 83 (4 of 8 runs) | lands at 83 (0 of 13 runs moved) |
| Chats collapsed, Tasks, Settings | steady | steady |
| Tab bar top | 764 every frame | 764 every frame |

Opening Chats search (`2-chats-search`) moves the list down by the search row
on both sides. That movement follows the tap and is the same on main and the
branch.

## Android TalkDock rotation (squire shared emulator, fixture, Bone)

`kit/capture-android-rotation.py` opens the compact TalkDock, sends one
message, types a multiline draft and turns the screen. Each adb call times out
after 60 s. The emulator's rotation settings are restored in a `finally` block.

```sh
python3 apps/mobile/evidence/phone-layout-settle/kit/capture-android-rotation.py 127.0.0.1:5037 <serial> <out dir>
```

Results in `captures/android-rotation-bone/rotation.json`, in px:

| state | composer field top | transcript bottom | gap |
| --- | --- | --- | --- |
| portrait, keyboard up | 1313 | 1234 | 79 |
| landscape, keyboard up | 744 | 653 | 91 |
| landscape, keyboard down | 744 | 653 | 91 |
| portrait, keyboard down | 1986 | 1907 | 79 |
| portrait, keyboard up again | 1313 | 1234 | 79 |

The transcript stays directly above the composer in each orientation. It
returns to the same position after a full rotation and a keyboard cycle.
