# Artifact viewer clears the Android navigation bar

Reproduction NAVBAR-PAGER-1. The report: a two-file markdown artifact on Android with
3-button navigation; the pager row and the Talk to agent button sat in or on the
system navigation bar.

`proof.tsx` mounts the production phone viewer (`ArtifactViewerScreen`) on a message
with two markdown files (`fixtures.ts`), opened on file 2 of 2, with a stubbed byte
transport. It was built as its own release app, `app.usebeeline.navproof`, the same way
as `../artifact-viewer-glyphs` (prebuild, entry swapped to this file, separate
applicationId, Expo Updates and google-services off, `assembleRelease
-PreactNativeArchitectures=x86_64`). "Before" is the same fixture with main's
`ArtifactViewer.tsx`, `ViewerConversationDock.tsx` and `ViewerChrome.tsx`.

Run on emulator-5554 (Android 36, 1080x2400) switched to 3-button navigation, scrolled
to the end of the file. Bounds from UIAutomator; the navigation bar frame is
[0,2274][1080,2400] (dumpsys window).

| Build | Pager row | Previous / Next buttons | Talk to agent |
| --- | --- | --- | --- |
| before (main 44febaf33) | [0,2263][1080,2400] | y 2274–2389, inside the nav bar | [933,2127][1049,2243] |
| after (this branch) | [0,2138][1080,2275] | y 2149–2264, above the nav bar | [933,1988][1049,2104], above the pager |

Screens: `before-3button.png`, `after-3button.png`. The proof app was uninstalled and
the emulator returned to gesture navigation afterwards.
