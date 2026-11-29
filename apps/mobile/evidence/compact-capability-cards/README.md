# Compact grant cards

These screenshots show the production `GrantRequestCard` rendered on the web against local data in Stone light and Stone dark. The four cards are:

1. Waiting for a decision, folded.
2. Waiting for a decision, with Details and Script open.
3. Allowed.
4. Denied.

`approved-mock-v4.png` is the mock approved in the thread.

To rebuild them from `apps/mobile`:

```
node evidence/compact-capability-cards/kit/build.mjs . "$TMPDIR/grant-frame"
python3 -m http.server 8799 --bind 127.0.0.1 --directory "$TMPDIR/grant-frame" &
(cd ../.. && node apps/mobile/evidence/compact-capability-cards/kit/capture.mjs http://127.0.0.1:8799/index.html apps/mobile/evidence/compact-capability-cards)
```

The harness loads only the Space Grotesk faces, so code text falls back to the browser's monospace font.
