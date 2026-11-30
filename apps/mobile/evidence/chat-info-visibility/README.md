# Chat info Visibility row

This adds a feature; it is not a defect report.

The production `ChatInfoScreen`, its `Row` and its `SheetFrame`/`SheetRow` sheet are bundled for
React Native Web with esbuild (`frame/build.mjs`) and the production Tamagui theme. The frame
(`frame/frame.tsx`) supplies one chat, #wargame in Tubing Crew with three members. Its stubs
(`frame/stubs.tsx`) record `updateRoom` and chat-list refresh calls and apply the new visibility
to the fixture. No request reaches a server. `capture-web.mjs` captures each build in headless
Chrome: a 390 × 844 phone viewport and a 1280 × 900 web viewport, Bone and Obsidian, as a
workspace admin and as a member. "Before" is the same frame built from `main` (626bc36b).

| Case | Before | After |
| --- | --- | --- |
| Phone, Bone, admin | [before](before-phone-bone-admin.png) | [row](after-phone-bone-admin.png) · [sheet](after-phone-bone-admin-sheet.png) · [Private](after-phone-bone-admin-private.png) |
| Phone, Obsidian, admin | [before](before-phone-obsidian-admin.png) | [row](after-phone-obsidian-admin.png) · [sheet](after-phone-obsidian-admin-sheet.png) · [Private](after-phone-obsidian-admin-private.png) |
| Phone, Bone, member | [before](before-phone-bone-member.png) | [read-only](after-phone-bone-member.png) |
| Phone, Obsidian, member | [before](before-phone-obsidian-member.png) | [read-only](after-phone-obsidian-member.png) |
| Web, Bone, admin | [before](before-web-bone-admin.png) | [row](after-web-bone-admin.png) · [sheet](after-web-bone-admin-sheet.png) · [Private](after-web-bone-admin-private.png) |
| Web, Obsidian, admin | [before](before-web-obsidian-admin.png) | [row](after-web-obsidian-admin.png) · [sheet](after-web-obsidian-admin-sheet.png) · [Private](after-web-obsidian-admin-private.png) |
| Web, Bone, member | [before](before-web-bone-member.png) | [read-only](after-web-bone-member.png) |
| Web, Obsidian, member | [before](before-web-obsidian-member.png) | [read-only](after-web-obsidian-member.png) |

Results (`results.json`):

- Before: no Visibility row in any case.
- After, admin: the row reads "Visibility · Public" under Name with a chevron. Tapping it opens the
  Visibility sheet: Public (checked, "Anyone in the Workspace can find and join.") and Private
  ("Existing members keep their access."), the same lines as Settings → Chats. Choosing Private
  sends `updateRoom { roomId, visibility: 'invite-only' }` and then refreshes the chat list. The
  row then reads Private and the header line reads "Private · 3 members".
- After, member: the row reads "Visibility · Public" with no chevron. Tapping it opens nothing and
  sends nothing.
- No page errors in any case.

Android: `capture-android.mjs` loads the same two builds in Chrome 133 on an Android emulator
(1080 × 2400, `emulator-5556`). It serves them through `adb reverse` and drives the page through
Chrome DevTools with real touch events. Screenshots come from `adb screencap`. These show the
row in the web renderer on an Android phone, not the native app build.

| Case | Before | After |
| --- | --- | --- |
| Android, Bone, admin | [before](before-android-bone-admin.png) | [row](after-android-bone-admin.png) · [sheet](after-android-bone-admin-sheet.png) · [Private](after-android-bone-admin-private.png) |
| Android, Obsidian, admin | [before](before-android-obsidian-admin.png) | [row](after-android-obsidian-admin.png) · [sheet](after-android-obsidian-admin-sheet.png) · [Private](after-android-obsidian-admin-private.png) |
| Android, Bone, member | [before](before-android-bone-member.png) | [read-only](after-android-bone-member.png) |
| Android, Obsidian, member | [before](before-android-obsidian-member.png) | [read-only](after-android-obsidian-member.png) |

The Android results (`android-results.json`) match the browser ones. No case has a row before.
After, admin taps open the sheet, and choosing Private sends `updateRoom` with `invite-only`
and refreshes the chat list. The header then reads "Private · 3 members". Member taps open
nothing and send nothing.

Rebuild: `node frame/build.mjs <mobile-root> <out> [<mobile-root-with-node_modules>]`, then
`CIV_PLAYWRIGHT=<playwright-core>/index.mjs node capture-web.mjs <before-out> <after-out> <shots>`.
Android: serve both builds on ports 18601 (before) and 18602 (after), then run
`node capture-android.mjs <serial> <shots>`.
