# Three-button command approval

One pending command grant card, viewed by its owner (who can decide). The
fixture is the one in `GrantRequestCard.test.tsx` with a machine added. For
Before, the grant also carries `machine: 'otter-box', thread:
'appimage-smoke', allowOnMachine: true` (asked from an open thread on a proven
machine). For After, it carries `machine: 'otter-box', alwaysCoversMachine:
true`. Details is opened in every capture so the folded choices are visible.

- Before (`0524dc4a5`): the primary button is "Allow on otter-box", with its
  line "@alan can run any command or script on otter-box for you, as its user
  there, until you revoke it." under the title. "This thread" and "Always"
  sit inside Details; Once and Deny sit beside the primary button.
- After (this branch): under the title, the card shows the line "Always lets
  @alan run any command or script on otter-box for you, in every workspace,
  as its user there, until you revoke it." (`alwaysMachineLine`). The only buttons are Always
  (primary), Once and Deny, and there is no thread choice.

The PNGs come from a compiled component harness. The real `GrantRequestCard`
renders with its real children (`AgentApprovalCard`, `TranscriptCard`,
`RequestMedia`, the grammar and `IdentityMark`) and the app's real Tamagui
config, through react-native-web. Themes are `light_stone` and `dark_stone`,
which is how the app names Stone Light and Stone Dark (`themeName(mode, 'stone')`).
The app's own Space Grotesk and IBM Plex Mono web fonts are loaded.
`@beeline/api-contract` and `@beeline/design-tokens` are built from the
current source.

The Before card is the file from `0524dc4a5`. Its four helpers
(`machineGrantChoiceLabel`, `machineGrantChoiceLine`, `namesThreadAndMachine`,
`threadGrantChoiceLine`) were removed on this branch, so they are copied
unchanged from `0524dc4a5:packages/api-contract/src/agent-grant-views.ts`.
Everything else the Before card imports is current code. Shimmed: Sentry,
expo-clipboard, expo-haptics, expo-web-browser, react-native-device-info, and
a `process.env` global for the plain browser bundle. The `GrammarProvider`'s
stored settings are replaced by a fixed mode, the Stone palette, and medium
text size.

These are headless Chrome (148) captures through Playwright at 390px (phone
width) and 1180px (web width), at 2x pixel density, cropped to the card. They
are not screenshots from a signed-in phone. The time shown depends on the
browser's time zone.
