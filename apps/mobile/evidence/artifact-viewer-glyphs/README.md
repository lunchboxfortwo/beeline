# Artifact viewer glyphs, PDF failure state, composer without the hairline

Reproduction PDF-LOADING-1. Stand-in for the reported "PDF just says Loading": the production
viewers run in Expo web with a controlled byte transport (`proof.tsx`). One PDF's download
starts and never finishes, which is what a stalled response body does: the app's fetch
deadline covers the headers, not the body.

## Run

    node serve.mjs                      # Expo web on :8111 with proof.tsx as the entry; restores index.ts on exit
    node browser-stub.mjs <repo root>   # stand-in live browser page on :8113 (see below)
    node shots.mjs <out dir>            # every view in Stone Light, Stone Dark, Bone, Obsidian; phone and desktop
    node probe.mjs pdf-stall 120000 0   # prints which PDF state the phone viewer reaches over time
    node gaps.mjs                       # measures the composer card gaps: reply only, files only, both
    python3 -I sheets.py <before dir> <after dir> <out dir>

`browser-stub.mjs` serves a static checkout form with the real `#bar`/`#focus` style and the
real Esc-twice key release, read from `apps/server/src/computer-session.ts` of the given
checkout. On web the phone keyboard cannot be drawn: `kb=1` puts the page in its
keyboard-open state and draws a grey stand-in where the keyboard would be.

## Reproduced (main, 622061db7)

- `probe.mjs pdf-stall 120000 0`: `artifact-pdf-loading` at 0 s, 24 s, 48 s, 72 s and 96 s. It never ends.
- `phone-pdf-stall.png`, `desktop-pdf-stall.png`, top rows: "Loading…" after 33 s on both surfaces.

## Demonstrated (this branch)

- Same stalled PDF: `artifact-pdf-failed` after 30 s on phone and desktop, in all four themes:
  "PDF unavailable", "This PDF could not be rendered here.", and Open in browser.
- A PDF that loads still renders both pages (`phone-pdf-top.png`, `desktop-pdf.png`).
- Headers: Copy (code, text, image), Download, Open in browser, Close, all borderless glyphs.
  No Reopen. (`phone-*.png`, `desktop-*.png`)
- Talk to agent: a 44 px round glyph, no word, no outline (`phone-game.png`, `phone-browser.png`).
- Phone live browser: the keyboard button keeps its place under Talk to agent; it is a 44 px
  round ink button with a canvas glyph, and a lighter ink while the keyboard is open (`phone-browser.png`).
- Desktop live browser: a click on the stream rings it; Esc twice removes the ring, and only
  the first Esc reaches the page (`desktop-browser-typing.png`; a probe also showed a click on
  the header removes the ring).
- Composer: no line under the quote reply, and every gap in the card is 8 px. `gaps.mjs`
  measures the rendered web composer: reply to buttons 8, thumbnails to buttons 8, reply to
  thumbnails 8. The file row's top padding is dropped under a reply; with it the gap would be
  8 + 8 (`phone-composer-bottom.png`).

## Android (emulator-5554, Android 36, 1080×2400)

The fixture is `proof.tsx` built as its own release app, `app.usebeeline.glyphproof`, so the
installed Beeline app is untouched. It was uninstalled after the run. Build: copy the checkout
with writable `node_modules` (the shared one is read-only, and Gradle writes into it), run
`npx expo prebuild --platform android --no-install`, then in the generated project:
- set `react.entryFile` to `evidence/artifact-viewer-glyphs/proof.tsx` and `applicationId` to `app.usebeeline.glyphproof`;
- turn off Expo Updates and the google-services plugin;
- give the push-routing provider `${applicationId}` in its authority;
- allow cleartext traffic so the WebView reaches the stub through `adb reverse tcp:8113 tcp:8113`.

Then run `assembleRelease -PreactNativeArchitectures=x86_64`. `android-shots.sh <out dir>` opens
each view through `beeline://proof?view=…` and taps the keyboard button, which opens the real
Android keyboard. The "before" APK is the same fixture built with main's sources.

- Reproduced (main): the stalled PDF still shows "Loading…" after 120 s (UIAutomator text), with no Open in browser.
- Demonstrated: "PDF unavailable" with Open in browser at 36 s; a loading PDF renders; glyph
  headers; the Talk glyph; the ink keyboard button above the real keyboard, in the lighter ink
  while it is open; the composer gaps. Sheets: `android-*.png`.

Android exposed one gap the web proof missed. When the app lifts the viewer above the keyboard,
the WebView shrinks with it and the page never sees its viewport shrink. The open look
therefore also follows focus on the page's keyboard field (`body:has(#keyboard:focus)`).
