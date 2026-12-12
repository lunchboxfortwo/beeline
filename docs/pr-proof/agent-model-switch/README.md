# Agent model switch (Reproduction model-1)

These images show Emberus's profile on a phone. The saved model is gpt-6.3-astra, which Codex 0.177.1 does not offer. The before image is the owner's phone screenshot (thread message `cdacd3ba`). It shows "gpt-6.3-astra selected · running gpt-6.2-sol", with a red `!` and no chevron on Model, because the saved list is empty and the picker cannot open.

| File | State |
|---|---|
| `1-before-stone-light-390.png` | Seeded before state. The failed probe left the saved catalog empty, so Model has no chevron, the same as the owner's screenshot. |
| `2-after-picker-stone-light-390.png` | After the fixed probe posts the live list, the picker opens. It offers only the models Codex 0.177.1 runs, and gpt-6.3-astra is gone. |
| `3-after-saved-stone-light-390.png` | After choosing gpt-6.2-astra, the phone wrote `{"model":"gpt-6.2-astra","effort":null}`. The old reason is gone, and "Applies at the next session" is shown. |
| `4-after-reported-stone-light-390.png` | The next session reports gpt-6.2-astra. The mismatch line disappears and Model reads gpt-6.2-astra. |

## How these were made

- **What renders:** the real `AgentProfileScreen`, with its real children, the app's Tamagui config and theme `light_stone` (Stone Light). It runs through react-native-web and uses the app's Space Grotesk and IBM Plex Mono web fonts.
- **Capture:** headless Chrome through Playwright, 390px wide (phone width) at 2x pixel density.
- **What is replaced:** only `useAgentProfile` (`frame/fake-profile.tsx.txt`). It builds the screen from the real `useMembersPresentation`, which turns the catalog into picker options, and the real `useMembersConfiguration`, which handles the picker open and the selection write. The seeded detail comes from `frame/seed.ts.txt`. The fake write answers the way `phoneUpdateAgentModel` and the agent read do: the stored reason is dropped because it belongs to the old selection.
- **What these are not:** screenshots from a signed-in phone build. The workspace has no seeded server for the phone.

To rebuild, run `frame/build.mjs.txt` from `apps/mobile`, then `frame/shoot.mjs.txt`. Replace `<repo>` and `<frame dir>` first. The bundle also tries to post funnel events to the production server, and Chrome blocks the request (CORS).

`frame/members-model-1.test.tsx.txt` runs the same steps against the Members screen in the mobile test harness:
1. Start with gpt-6.3-astra saved and an empty catalog. The Model row has no `onPress`, and the mismatch line is shown.
2. Deliver the recovered catalog. The picker opens with only the live choices.
3. Select gpt-6.2-astra. The test asserts `setAgentModelConfig(..., { model: 'gpt-6.2-astra', ... })` and that the saved selection is gpt-6.2-astra.
4. The next session reports the new model, and the mismatch line clears.

Copy the file into `apps/mobile/sources/app/(app)/beeline/` as `members-model-1.test.tsx` and run it with vitest. It passes (1/1). It is not committed as a test because it passes without this PR's change: the phone already handled a recovered catalog correctly, and the stuck state came from the Body probe, which `apps/body/src/selected-model-catalog.test.ts` covers.
