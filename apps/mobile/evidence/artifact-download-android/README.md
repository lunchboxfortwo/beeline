# Reproduction R2

Android emulator-5554 (API 36). A release fixture APK mounts the real `ArtifactViewerScreen` for `build.zip` (`application/zip`, 3 MiB). The only stand-in is `artifactLocalUri`'s network read: it streams the bytes from a local server through `adb reverse` through Expo's streaming fetch, as `readObject` does for a download, then writes them to the cache as `4f2a9c1e7b.bin`, the name the byte cache gives a zip. The download code, viewer, folder picker, share sheet and file system are production code. The fixture is not committed. The fixture needs no sign-in or production account.

## Reproduced

Before build (fixture APK sha256 `c25b82e8…87e2`, app code at `a01a669`): tapping Download shows no change while the file is fetched (`before-fetching.png`). The share sheet then offers `4f2a9c1e7b.bin` (`before-share-sheet.png`).

## Demonstrated

After build (fixture APK sha256 `2c56a54d…2a89`): while the bytes arrive, Download shows a percent and is disabled (`after-progress.png`, 20%). The first save opens the system folder picker. Android refuses Download itself, so the proof made `Download/Beeline` and picked it. The file was saved as `Download/Beeline/build.zip` (3145728 bytes, starts with `PK\x03\x04`). A second Download went straight to that folder without the picker. Android named it `build (1).zip`, and the viewer said "Saved build.zip" (`after-saved.png`). A double tap made one request and saved one file. Cancelling the picker returned to the viewer with no alert.
