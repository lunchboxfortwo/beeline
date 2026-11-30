# Desktop scroll anchoring

The production Expo Web build ran in Chrome (`148.0.7778.178`) at desktop size
(1280 × 850). The fixture Room held seventy messages and opened on its newest
page (30 rows). A fresh browser context restored only fixture authentication
and the requested theme before navigating directly to the Room. A second
context signed in as the same fixture user sent messages over the local
server's normal live connection.

Both Bone light and Obsidian dark recorded the same geometry. The retained
before capture used `dbf25046d`. Both after captures use the synchronous
layout-commit build.
[Before and after frame data](frames.zip) ·
[Composer screenshots](composer-before-after.png)

| Measurement | Before | After |
| --- | ---: | ---: |
| Greatest bottom distance on a visible cold-open frame | 3,277 px | 0 px |
| Smallest gap above the four-line composer | −28 px | +16 px |
| Greatest bottom distance with the incoming row present | 105 px | 0 px |
| Greatest bottom distance with the locally sent row present | 128 px | 0 px |
| Largest displacement of the first visible history row while typing and receiving | 0 px | 0 px |

The frame driver samples DOM geometry on each `requestAnimationFrame`.
The capture includes cold opening, typing from one to four lines, a live
arrival, a local send, and a live arrival while typing in history. The PNG
shows the built transcript and composer at the end of composer growth.

The desktop scroll layout effect runs after transcript landing registration
and writes through the scroll controller during the same commit. A later
layout effect in the unit test measures the corrected offset on cold open
and on row arrival. The viewport and content observers call the scroll
controller synchronously when a resize leaves a bottom gap. Unit tests
also cover explicit message landings and older-history prepends. Mobile
typecheck and the full mobile test suite passed (3,031 tests). The named
`transcript-scroll.boundary.test.ts` file is absent from the baseline checkout.
Desktop Web was verified directly. The packaged Mac app was untested.

## Repeat the capture

Start the checked-in [local latency rig](../../../../packages/scripts/latency-rig/run-local.sh)
with a disposable loopback database named `beeline_latency_rig_desktop_anchor*`
and allow both static web origins in `BEELINE_WEB_APP_ORIGINS`. Build each
revision with `expo export --platform web` and the rig backend set in
`EXPO_PUBLIC_BUZZY_MONOLITH_URL`. Serve each export with
[`web-serve.mjs`](../../../../packages/scripts/latency-rig/web-serve.mjs).

With `LATENCY_RIG_DATABASE_URL`, `LATENCY_RIG_REVIEW_SECRET`, and
`LATENCY_RIG_WEB_BACKEND` set for that local rig, run from the repository root.

```sh
node apps/mobile/evidence/desktop-scroll-anchor/capture.mjs before http://127.0.0.1:19243 /tmp/desktop-anchor-capture
node apps/mobile/evidence/desktop-scroll-anchor/capture.mjs after http://127.0.0.1:19244 /tmp/desktop-anchor-capture
```
