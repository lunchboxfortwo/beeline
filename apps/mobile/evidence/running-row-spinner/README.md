# Running tool rows lose their spinner

A running tool row in an expanded live turn showed a ring spinner at the end of
its first label line, out of line with the chevron. The row already says
"Running", and the turn footer carries the turn's one live spinner, so the row
spinner is removed. The row keeps `accessibilityState.busy`.

Stand-in for the phone report (a live turn caught mid-tool cannot be reproduced
on demand): `proof.tsx` mounts the production `ActivityTimeline` with `active`
and a last tool that has no result, then `shots.mjs` expands the tool list.
The captures were taken from a temporary Expo web entry that is not committed.
Before used `ActivityTimeline.tsx` from `main` (1 row spinner per capture);
after uses this branch (0 row spinners). Bone and Obsidian, phone width (390 px)
and desktop web width (1100 px), Expo web in Chrome.

Files: `before-{phone,web}-{bone,obsidian}.png`, `after-{phone,web}-{bone,obsidian}.png`.
