# Phone header settle proof

## Signed-in Mobile Web (squire, local `@beeline/server`, Chrome 390x844 @2x)

`kit/live-web.sh` creates a disposable `beeline_latency_rig_phone_header_<pid>`
database, migrates and seeds it, starts a local server and serves each web
export in turn. `kit/capture-live-web.mjs` signs in through the local
`/review/` link, opens the 200-chat Workspace and records every animation
frame of each step: the Chats header's height and computed background, and the
top of the first chat row.

```sh
bash apps/mobile/evidence/phone-header-settle/kit/live-web.sh <out root> main=<main export> branch=<branch export>
```

Both exports were built with `EXPO_PUBLIC_BUZZY_MONOLITH_URL=http://127.0.0.1:9180`:
`main` from e65ad5325, `branch` from this branch. Frames below are out of 90
per step. A frame overlaps when the first row starts above the header's bottom
with the list at its top.

| step | main (Bone, Obsidian) | branch (Bone, Obsidian) |
| --- | --- | --- |
| Open Search: frames with the row behind the header | 3, 6 (header 53 → 113 while the row stays at 65, then the row moves to 125) | 0, 0 (header and row move on the same frame) |
| Close / reopen Search, tab switches, Chats from Team with Search open | 0 | 0 |
| Header background | `rgba(0, 0, 0, 0)` on every frame | opaque canvas on every frame |
| Enter a chat, back via the Back button / browser Back | 0 overlap, no jump | 0 overlap, no jump |
| Scroll under the header and back | rows clipped, no jump | rows clipped, no jump |

Per-step frame states: `captures/web-summary.txt` and each
`captures/web-*/results.json`.

Mobile Web has no stack transition, so its back-out is a single-frame swap on
both sides. The page-owned header copy (`SharedTabHeaderStandIn`) is for the
native stack, where the Chats page is visible under a pop animation or a
swipe back before the route changes; `WorkspaceTabShell.test.tsx` covers it.

## Android

`kit/probe/instrument.py` adds temporary refs and `kit/probe/hdr-probe.ts` to
a separate checkout; neither is in the product sources. On every animation
frame the probe measures the header overlay, the tab root's reserved header
space (and whether it holds the page's header copy), and the first chat row,
then logs each change with `console.warn` (release builds drop `console.log`).
The instrumented builds use their own package (`app.usebeeline.hdrsettle`) and
URL scheme (`hdrsettle://`), so no other Beeline build on the emulator can open
their sign-in link or catch another app's link.

`kit/live-android.sh` seeds a local server and installs each build in turn.
`kit/capture-android-probe.py` launches the build cold from its review deep
link, then goes through Search open/close, tab switches, scrolling and three
back-outs (Back key, the chat's Back button, an edge swipe). It marks each
step in logcat and computes overlap, bare-header and jump frames per step.

```sh
bash apps/mobile/evidence/phone-header-settle/kit/live-android.sh <out> 127.0.0.1:5037 emulator-5554 app.usebeeline.hdrsettle hdrsettle main=<main apk> branch=<branch apk>
```

Each step must log a new probe state and end on the screen its action
targets, or the run fails; the per-step screenshot is checked for magenta
inside the header (the instrumented build paints a magenta band under the
overlay). A chat is opened by tapping the first row's measured middle, retried
until the overlay hides; if no chat opens the run stops instead of pressing
Back. Steps 17-19 start the signed-in app cold from deep links: into a chat,
Back to Chats, and into Chats.

### Results

Branch: `captures/android-branch-light` (01:39 ET) and
`captures/android-branch-dark` (01:34 ET), every one of the 19 steps verified.
Main: `captures/android-main-light` and `android-main-dark` (01:04 ET, earlier
script; main Bone reached all three back-outs, main Obsidian did not open a
chat, so its back-outs are unverified).

| step | main (Bone, Obsidian) | branch (Bone, Obsidian) |
| --- | --- | --- |
| Open Search: frames with the row above the header's bottom | 1, 1 | 0, 0 |
| Magenta inside the header (header not opaque) | 3,240 px at rest, 23,760 px with Search open | 0 on every step |
| Search close/reopen, tab switches, scroll | no overlap | no overlap |
| Chat open over Chats | overlay hidden, Chats page has no header | overlay hidden, Chats page draws the header copy at the same height (`c: 1`) |
| Back key / Back button / edge swipe: overlap, jump | Bone: 0, none | 0, none |
| Back-outs: frames with no header at all | Bone: 1 each | 0 (copy to overlay in one frame, row stays at 53) |
| Cold link into a chat, Back to Chats, cold link into Chats | not run | verified, 0 overlap, 0 magenta |

The review sign-in link failed on some cold starts and worked when opened
again on the running app (branch Bone reached Chats cold). That is the review
sign-in route, outside this change. Chat rows sometimes ignored the first
scripted tap on both builds; the script retries and stops rather than press
Back if no chat opens.
