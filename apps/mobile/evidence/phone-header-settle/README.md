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

`kit/live-android.sh` and `kit/capture-android.py` run the same seeded server
for an x86_64 release APK of each side (package `app.usebeeline.hdrsettle`,
reached through `adb reverse`). They record the screen through Search,
tab switches, scrolling and three back-outs (Back key, the chat's Back button,
an edge swipe), and find the first chat row in every recorded frame.

Not yet captured. Two runs on the shared emulator (`emulator-5554`) stopped
before the back-out steps:

- In the first run, another session was driving the emulator, and an "Open
  with Beeline" chooser came up over the capture.
- In the second run (main, Bone), opening Search, switching tabs and scrolling
  had no visible overlap. Then a second `beeline://review/` launch reached the
  capture app, which reported the single-use link as expired. Several installed
  Beeline builds handle the `beeline://` scheme, so on a shared emulator
  links can open in the wrong app.

`screenrecord` also kept only 4 frames of the Search opening, so it can't show
a short overlap frame by frame. An Android proof needs the emulator to itself,
and per-frame layout logging rather than screen recording.
