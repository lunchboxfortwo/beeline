# Quote composer hairline

Brings back the 1 px `stroke` line under the quote reply banner, and 8 px above and below
staged file thumbnails, as they looked before #268.

## Run

    node ../artifact-viewer-glyphs/serve.mjs      # Expo web on :8111 with that folder's proof entry
    node shots.mjs <out dir>                      # Bone and Obsidian, phone and desktop, reply and reply + files
    python3 -I sheet.py <before dir> <after dir> .

Restart `serve.mjs` between the before and after runs. The composer loads in a lazy chunk
that Metro does not rebuild after a source swap, so a running server keeps showing the old code.

## Measured (built web app, after)

    phone-reply-bone        line 1px solid rgb(222, 210, 188)
    phone-both-bone         line 1px solid rgb(222, 210, 188), line to thumbnails 8, thumbnails to row end 8
    phone-reply-obsidian    line 1px solid rgb(41, 30, 51)
    phone-both-obsidian     line 1px solid rgb(41, 30, 51), line to thumbnails 8, thumbnails to row end 8
    desktop-*               same values as phone

Before (main) every state measured `0px none`, with no line.

## Sheets

- `phone-composer.png`: before and after at 412 px wide
- `desktop-composer.png`: before and after at 1280 px wide
