# Reproduction R2

Android emulator-5554 (API 36). A release fixture APK mounts the real `ArtifactViewerScreen` for `build.zip` (`application/zip`, 3 MiB). The only stand-in is the network read inside `artifactLocalUri`. It fetches the bytes from a local server over `adb reverse` using the global fetch, as `readObject` does. It then writes them to the cache as `4f2a9c1e7b.bin`, the name the byte cache gives a zip. The download code, viewer, folder picker, share sheet and file system are production code. The fixture is not committed and needs no sign-in or production account.

## Reproduced

Before build (fixture APK sha256 `c25b82e8…87e2`, app code at `a01a669`): tapping Download shows no change while the file is fetched (`before-fetching.png`). The share sheet then offers `4f2a9c1e7b.bin` (`before-share-sheet.png`).

## Demonstrated

After build (fixture APK sha256 `d691bada…b018`):
- While the file is fetched and saved, Download shows a spinner and is disabled (`after-busy.png`, captured on the previous build `2ce858d0…3e2a`, which has the same viewer code). A second tap during that time made no second request.
- The first save opens the system folder picker. Android refuses the Download folder itself, so the proof made `Download/Beeline` and picked it.
- The file was saved as `Download/Beeline/build.zip` (3145728 bytes).
- A second Download went straight to that folder without the picker. Android named it `build (1).zip`. The viewer read that name from the folder's display names and said "Saved build (1).zip" (`after-saved.png`; the shared emulator was in dark mode by then).

A percent is not shown. Showing one would need a streaming fetch, which is a new phone network channel, and lunchboxfortwo declined it.
