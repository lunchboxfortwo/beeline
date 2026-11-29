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
- Composer: no line under the quote reply (`phone-composer-bottom.png`).

## Not covered

Android: the fixture build could not run here. Gradle exits 1 without a message on `help`,
most likely because its included plugin builds write into the read-only shared
`node_modules`. The shared emulator was available. The server's Chrome test covers the keyboard
button style and Esc twice in an embedded frame; unit tests cover the Android PDF paths
(stalled download, renderer never loading, WebView never arriving).
