---
name: Beeline
description: Stone (dark + light default) and Brass (Obsidian + Bone) peer palettes driven by @beeline/design-tokens and the Tamagui grammar.
colors:
  brand-mark: "#E5A645"
  stone-dark-canvas: "#171717"
  stone-dark-raised: "#222222"
  stone-dark-unread: "#242424"
  stone-dark-highlight: "#2c2c2c"
  stone-dark-hover: "#292929"
  stone-dark-pressed: "#303030"
  stone-dark-border: "#353535"
  stone-dark-border-strong: "#57534e"
  stone-dark-text-primary: "#fafaf9"
  stone-dark-text-secondary: "#d6d3d1"
  stone-dark-ledger-quiet: "#a8a29e"
  stone-dark-text-muted: "#a8a29e"
  stone-dark-ledger-ghost: "#78716c"
  stone-dark-accent: "#d6d3d1"
  stone-dark-button-primary-fill: "#f5f5f4"
  stone-dark-button-primary-text: "#1c1917"
  stone-light-canvas: "#fafaf9"
  stone-light-raised: "#f5f5f4"
  stone-light-unread: "#f0efed"
  stone-light-highlight: "#e7e5e4"
  stone-light-hover: "#eceae8"
  stone-light-pressed: "#e2e0de"
  stone-light-border: "#e7e5e4"
  stone-light-border-strong: "#d6d3d1"
  stone-light-text-primary: "#1c1917"
  stone-light-text-secondary: "#44403c"
  stone-light-ledger-quiet: "#6b6560"
  stone-light-text-muted: "#6b6560"
  stone-light-ledger-ghost: "#a8a29e"
  stone-light-accent: "#57534e"
  stone-light-button-primary-fill: "#1c1917"
  stone-light-button-primary-text: "#fafaf9"
  brass: "#b08a4a"
  obsidian-canvas: "#14091A"
  obsidian-raised: "#190e21"
  obsidian-unread: "#1a1220"
  obsidian-highlight: "#1e1326"
  obsidian-hover: "#21162a"
  obsidian-pressed: "#271c31"
  obsidian-border: "#291e33"
  obsidian-border-strong: "#3b3048"
  obsidian-text-primary: "#f0f0f3"
  obsidian-text-secondary: "#c9c9d1"
  obsidian-ledger-quiet: "#90909B"
  obsidian-text-muted: "#83838d"
  obsidian-ledger-ghost: "#6c6c76"
  bone-brass: "#8a6323"
  bone-canvas: "#F3EEE4"
  bone-raised: "#ECE4D5"
  bone-unread: "#EFE8DA"
  bone-highlight: "#E4D9C4"
  bone-border: "#DED2BC"
  bone-border-strong: "#C9BBA0"
  bone-text-primary: "#171310"
  bone-text-secondary: "#4A4038"
  bone-ledger-quiet: "#6F6455"
  bone-text-muted: "#8B7F6E"
  bone-ledger-ghost: "#A79C89"
  diff-added-obsidian: "#3FB950"
  diff-removed-obsidian: "#F85149"
  diff-added-bone: "#1a7f37"
  diff-removed-bone: "#cf222e"
  syntax-name-obsidian: "#a58ec6"
  syntax-value-obsidian: "#a8cde8"
  syntax-name-bone: "#6b5a83"
  syntax-value-bone: "#1e4460"
  dialog-danger: "#c4544d"
typography:
  hero:
    fontFamily: "SpaceGrotesk-Medium"
    fontSize: "22px"
    lineHeight: "32px"
    letterSpacing: "-0.3px"
  body:
    fontFamily: "SpaceGrotesk-Regular"
    fontSize: "16px"
    lineHeight: "23px"
    letterSpacing: "0"
  bodyStrong:
    fontFamily: "SpaceGrotesk-SemiBold"
    fontSize: "16px"
    lineHeight: "23px"
    letterSpacing: "0"
  meta:
    fontFamily: "SpaceGrotesk-Regular"
    fontSize: "13px"
    lineHeight: "19px"
    letterSpacing: "0"
  sectionHead:
    fontFamily: "SpaceGrotesk-Medium"
    fontSize: "10px"
    lineHeight: "15px"
    letterSpacing: "2px"
  sectionLabel:
    fontFamily: "SpaceGrotesk-Medium"
    fontSize: "12px"
    lineHeight: "17px"
    letterSpacing: "2px"
  sectionCount:
    fontFamily: "SpaceGrotesk-Regular"
    fontSize: "15px"
    lineHeight: "22px"
    letterSpacing: "0"
  machine:
    fontFamily: "IBMPlexMono-Regular"
    fontSize: "13px"
    lineHeight: "19px"
    letterSpacing: "0"
  prose:
    fontFamily: "SpaceGrotesk-Regular"
    fontSize: "16px"
    lineHeight: "23px"
grammar:
  title:
    fontSize: "24px"
    lineHeight: "31px"
  listTitle:
    fontSize: "19px"
    lineHeight: "25px"
  heading:
    fontSize: "16px"
    lineHeight: "23px"
  body:
    fontSize: "16px"
    lineHeight: "23px"
  meta:
    fontSize: "13px"
    lineHeight: "19px"
  metaStrong:
    fontSize: "13px"
    lineHeight: "19px"
  code:
    fontSize: "13px"
    lineHeight: "19px"
  controlHeight: "44px"
  primaryHeight: "48px"
  tabBarHeight: "52px"
  sheetRowHeight: "56px"
rounded:
  house: "3px"
  code: "8px"
  transcript-card: "10px"
  room-card: "14px"
  viewer: "14px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "32px"
  xxl: "48px"
components:
  button:
    rounded: "{rounded.house}"
    height: "44px"
    typography: "{typography.body}"
  transcript-card:
    backgroundColor: "{colors.stone-dark-raised}"
    rounded: "{rounded.transcript-card}"
  room-card:
    rounded: "{rounded.room-card}"
  poll-option:
    rounded: "{rounded.house}"
  conversation-row-selected:
    backgroundColor: "{colors.stone-dark-highlight}"
---

# Design System: Beeline

Source of truth for tokens: `packages/design-tokens` (`@beeline/design-tokens`, exporting complete peer `stone` (`dark`, `light`) and `brass` (`obsidian`, `bone`) palettes, `typeRoles`, `space`, `layout`, and `radii`), wired into Tamagui via `apps/mobile/sources/ui/tamagui.config.ts` and `apps/mobile/sources/ui/grammar.tsx` across iOS, Android, Web, and Tauri, and emitted to `apps/site/stone.css` via `npm run tokens:css`. Motion constants: `motionTokens` in `apps/mobile/sources/components/buzz/MonoHull.tsx`. Automated drift tests in `packages/design-tokens/src/design-tokens.test.ts` hold this frontmatter and `apps/site/stone.css` in sync with `@beeline/design-tokens` and `apps/mobile/sources/ui/grammar.tsx`. Known drift from these rules is listed under [Design inconsistencies](#design-inconsistencies).

## Overview

**Creative North Star: "Stone & Brass — one slab, two peer palettes"**

The screen is a single quiet slab, and Beeline's output is logged across it. The interface recedes so the agents' work *is* the screen. There are no chat bubbles or per-message frames. Structured records and asks use the one `TranscriptCard` anatomy; pushed management pages use the Tamagui grammar (`PlaceHeader`, `Screen`, `Section`, `Row`, `Btn`, `SheetFrame`).

It reads like a focused technical conversation, not a chat app. The governing readability rule: **content high-contrast, chrome quiet, never the reverse.** Prose hierarchy comes from weight and brightness at one size. Chrome (Room-list header, transcript header, Workspace rail) has no plate of its own; it is the same canvas as the content, held apart by one hairline and by type weight.

**Stone** (Stone Dark `#171717` / Stone Light `#fafaf9`) is the default neutral palette across iOS, Android, Web, Tauri, and standalone `apps/site/` pages (`/join/`, `/connect/`, `/room/`). **Brass** (Obsidian `#14091A` / Bone `#F3EEE4`) is its complete peer palette under Settings → Device → Color set. Settings → Appearance picks dark or light mode and follows the system until chosen.

**Key Characteristics:**
- One canvas, edge to edge; press and hover are the only luminance steps above it.
- One accent (`needsYou` / `accent`), always redundant with shape, glyph, or copy.
- Shared type roles (`typeRoles` + Tamagui grammar `<T v=…>`), held by lints.
- Boxes only around what you act on, or around a single non-repeating region.
- Live state breathes; it never travels or fills.

## Colors

Two complete peer palettes in `@beeline/design-tokens` — **Stone** (neutral dark/light) and **Brass** (aubergine-black Obsidian / warm Bone) — mapped into the Tamagui semantic token surface (`canvas`, `raised`, `highlight`, `stroke`, `strongStroke`, `ink`, `secondary`, `needsYou`, `added`, `removed`, `primaryFill`, `primaryInk`).

### Primary
- **Accent (`needsYou` / `accent`)**: Stone Dark `#d6d3d1`, Stone Light `#57534e`; Brass Obsidian `#b08a4a`, Bone `#8a6323`. Marks the viewer's own byline name, `@handle` mentions in prose, live work (a working agent's ring, the corners door, a Room with a live corner), owner role, unread dots, attention rings, and the action you take on agent work. `brassWash` / `brassWashStrong` are its only tints.
- **Brand mark gold** (`BRAND_MARK`, `#E5A645`, in `@beeline/design-tokens` and `buzz/brand.json`): the Beeline brand mark only.

### Neutral
- **Canvas** (`bgBase` / `bgVoid` / `appCanvas`): Stone Dark `#171717`, Stone Light `#fafaf9`; Brass Obsidian `#14091A`, Bone `#F3EEE4`.
- **Elevation ladder**: `bgRaised`/`bgCode` → `bgUnread` → `bgHighlight` (selection) → `bgHover` → `bgPressed` → `bgTexturePeak`. Each stop keeps the same relative offset in all four themes, and Stone defines its own neutral ladder with zero Obsidian/Bone leaks.
- **Content inks**: `textPrimary` (narration, human messages, names), `textSecondary` (body under a lead line, previews).
- **Ledger quiet** (`ledgerQuiet`, Stone Dark `#a8a29e`, Stone Light `#6b6560`, Obsidian `#90909B`, Bone `#6F6455`): the ledger's own reading matter — previews, stamps, system lines, quoted excerpts. It holds WCAG AA (≥4.5:1) on every resting ground (`bgBase`, `bgRaised`, `bgUnread`), pinned in `packages/design-tokens/src/design-tokens.test.ts`. Never re-dim it.
- **Chrome / muted** (`textMuted`, `chrome`): labels and chrome only, never narration.
- **Ghost** (`ledgerGhost`, `textDisabled`): skipped-step text and the gutter's lowest tier. State marks follow the shared grammar below.
- **Borders**: `border` (hairlines), `borderStrong` (rules, connectors, pending rings).

### Appearance
Stone (dark/light) is the default colour set; Brass (Obsidian/Bone) is its complete peer counterpart (the older Editorial Ink and Ledger sets are retired). All four themes share `radii`, `typeRoles`, `space`, and `layout` from `@beeline/design-tokens`. `apps/mobile/sources/ui/tamagui.config.ts` registers all `(mode, palette)` combinations (`dark_stone`, `light_stone`, `dark_brass`, `light_brass`), and `apps/mobile/sources/ui/grammar.tsx` scales typography and spacing across small, medium, and large text sizes. Standalone static pages under `apps/site/` load generated `/stone.css`, which defaults to Stone Dark and switches automatically to Stone Light under `prefers-color-scheme: light`.

### Color exceptions
Stated so no one re-litigates them. Each is redundant with a non-colour signal, and none licenses a fifth.

1. **Brass** is the one accent (see Primary). It never fills an identity plate: an agent's plate carries its own hue and brass only rings it. A closed poll's still brass wash is pigment for magnitude, not "winner"; the leader is also the longest bar and `bodyStrong`.
2. **Diff green/red** (`diffAdded`/`diffRemoved`) appear only in diff and change-review views and on a failed tool call, redundant with `+`/`−`, status letters, or the word `failed`. Tuned per canvas because they ship as text colour.
3. **No speaker rails.** No transcript rail carries a human or agent colour; the ledger reads by proximity and byline.
4. **Two Inks** (`syntaxStructure`, `syntaxName`, `syntaxValue`) is the fenced-code palette: three roles in two hues from the canvas family, laddered by luminance so a block still parses in greyscale. It lives only inside a fenced block and the reader that opens one.

`dialogDanger` (`#c4544d`) marks destructive dialog actions only.

## Typography

**Reading face:** Space Grotesk (Regular, Medium, SemiBold)
**Machine face:** IBM Plex Mono (Regular, Italic, SemiBold)
**Emphasis:** Space Grotesk Medium. Space Grotesk ships no italic, so emphasis is weight, never a second family.

**Character:** a technical grotesk for everything a person reads, and a plex mono reserved for strings a machine produced.

### Type
The shared type roles live in `typeRoles` (`@beeline/design-tokens`) and the Tamagui grammar `<T v=…>` (`apps/mobile/sources/ui/grammar.tsx`: `title`, `listTitle`, `heading`, `body`, `meta`, `metaStrong`, `code` scaled across small, medium, and large text sizes). Screens set text through `<T>` / `Copy` or `typeRoles`; never raw font sizes or weights.

| role          | face                   | size | line | use                                                              |
| ------------- | ---------------------- | ---- | ---- | ---------------------------------------------------------------- |
| `hero`        | Space Grotesk Medium   | 22   | 32   | a screen's one big line (tracking −0.3)                          |
| `body`        | Space Grotesk Regular  | 16   | 23   | body text, row titles and names, buttons (sentence case)         |
| `bodyStrong`  | Space Grotesk SemiBold | 16   | 23   | emphasised `body`; page titles                                   |
| `meta`        | Space Grotesk Regular  | 13   | 19   | previews, captions, stamps, counts, eyebrows                     |
| `sectionHead` | Space Grotesk Medium   | 10   | 15   | section heads only (tracking 2, uppercase)                       |
| `sectionLabel` | Space Grotesk Medium | 12 | 17 | shared section labels (tracking 2, uppercase; rendered on the count line) |
| `sectionCount` | Space Grotesk Regular | 15 | 22 | shared section counts |
| `machine`     | IBM Plex Mono          | 13   | 19   | commands, paths, hashes, code, tool rows, byline tags and stamps |

Transcript prose uses `proseSize` 16 on `proseLineHeight` 23, the `body` role's own leading. Transcript cards use the same 16/23 body, with `machine`-size (13) kinds and paths (`transcriptCard`).

The transcript's day caption is the one caption exception: `sectionHead` in the `machine` face at `ledgerQuiet` (`THU 17 SEP`). The date also rides that day's first byline stamp when the day is not today.

**The Calm Lint.** `calm-lint.design.test.ts` scans every `sources/**/*.ts(x)` for raw `fontSize:` outside {22, 16, 15, 13, 12, 10}, `letterSpacing:` outside {−0.3, 0, 2}, and computed sizes (arithmetic or ternaries), and holds each file to its count in `apps/mobile/design/calm-baseline.json`. The grammar source (`ui/grammar.tsx`, `ui/grammar-root.tsx`) is not scanned; tokens live in `@beeline/design-tokens`. Counts only shrink; regenerate with `CALM_BASELINE_WRITE=1 npx vitest run sources/buzz/calm-lint`. `Typography.mono()` marks deliberate machine identifiers (allowlist in `components/buzz/Typography.test.ts`).

**The Mono Is For Machines Rule.** Space Grotesk carries names, rows, buttons, labels and bylines. Mono is for strings a machine produced, plus the byline's model tag and stamp.

Status text has fixed grammar roles: loading captions use `meta`, sign-in status uses `body`, and the shared empty state uses `body` for its title and `meta` for its description. Status copy cannot select headings or strong variants. `packages/scripts/mobile-visual-policy.mjs` owns these component roles and the approved concept-icon inventory: every row reads identity left, state right: a thread leads with `CornerDownRight` (↳) and a chat with its repository picture (`RepositoryMark`: the server's one stored icon, the icon file committed in the repository, else the repository homepage's site icon; never an owner avatar; the same picture in the list and on the chat and thread headers), or `Hash` (#) when it has none, and the state mark sits in one right-hand column at one size (`MARK`), centred on the name's line, with a section's count in the same column. The circle is the task and its fill is how far along (`WorkStateMark`): dashed ring Backlog, hollow ring idle, half working, three-quarter in review, a full disc in the ring Done; needs you is the `AtMark` (the Tasks tab's @ fitted to the ring), which a waiting thread's mark draws for every viewer whoever the wait names, unread is a dot (`StatusMark`). Every mark uses the `needsYou` colour. On a thread header the mark follows the name. Message actions retain `MessagesSquare`. Tasks puts a bare `Filter` glyph at the top right and the assignee avatar at a row's right, its column held when a task has none; Tasks and Chats thread rows use `meta`, a waiting thread's name `metaStrong` in ink. The grammar and UI lint enforce these rules without a legacy allowance; the retired corner and square Room marks cannot return.

## Layout

- **Spacing scale** (`space`): 4 · 8 · 16 · 24 · 32 · 48 (`xs`…`xxl`). `layout`: rows 64, sections 24 apart, screens start 24 below the header.
- **Transcript rhythm:** 12 between entries in a same-speaker run, 24 at a speaker change, by proximity alone; no turn dividers. Prose shares one left content edge; stamps hang in a right gutter.
- **Phone Room list:** each section is one card (`roomCard`: radius 14, inset 16, 8 between sections) with hairlines between rows inside it. Rows have a 68 px minimum height and a `meta` preview that may wrap to two lines on iOS and Android.
- **Desktop:** the Room list sits at the left edge. It defaults to 300 px and can be resized within 240–420 px as space allows. The app remembers a saved width. The Workspace switcher opens a 76 px overlay rail. Opening or creating a thread uses the primary view. Where space allows, the right work pane holds one opened artifact or live browser session at a time. An image pane starts at 400 px, caps at 480 px, and leaves at least 440 px for the chat. The chat remains at least as wide as the image pane. Phone and desktop contexts without an available pane use the full-screen viewer.
- **Touch targets:** 44 pt for every control (corners door, overflow, compose, reference chips, opened-corner links).

## Elevation & Depth

Flat by default. Depth is tonal and comes from the elevation ladder in Colors, one hairline, and type weight. Chrome carries no texture or shadow.

- **Lifted surfaces** (`HullSurface`, a faint scratch texture) are reserved for something that genuinely floats over the slab and does not repeat: modal sheets and the merge-approval panel.
- **Floating surfaces** (`HullDialog`, `HullActionSheet`) carry the one product-wide shadow (`dialogShadowColor` `#000`, radius 48, y-offset 18) at a per-theme `dialogShadowOpacity`: 0.55 on Obsidian, 0.14 on Bone, where the denser shadow reads as a grey smear.
- **No other shadow and no blur.** Prompts, toasts and hint panels sit flat on `bgRaised` with a hairline. The one exception is the listening mic's brass glow, which tracks voice volume (a live signal, not elevation).
- Transcript asks use `TranscriptCard`'s raised fill without texture; transcript records have no fill.

**The Flat Chrome Rule.** Headers, rails and lists use a hairline and type weight to separate themselves. The expandable thread header keeps its raised fill and bottom hairline. [Expandable thread header decision](https://github.com/lunchboxfortwo/beeline/commit/f2ec0bf3dcfd41620723219ea410b74050ef2052).

## Shapes

### Shape
- **House radius** `radius = 3`: inputs, buttons, poll plates, reference chips, identity plates.
- **Historical browser surfaces:** grammar radii `transcript` (10) and `viewer` (14) preserve the pre-redesign card and floating pill. `Btn viewerInset` keeps its 42 px inner face inside the existing 44 px border; use `Motion` and `TypedView` for animation and markdown.
- **Transcript card family:** radius 10 on a 1 px border, matching the composer. Code blocks inside a card use 8.
- **Phone Room-list cards:** radius 14 (`roomCard.cornerRadius`).
- The shared state-mark grammar for task state, notifications and counts.

A **box** (border + fill + radius) appears only around something the user must find and act on (an input, a button, a poll option), or a small number of distinct, non-repeating regions (the merge-approval panel, a safety notice, a grant card). A box never wraps an ordinary message, attachment, or avatar.

A **rule** is one edge, no fill, no radius. Hairlines divide an index (Room list, members, settings). In the transcript, code fences take a quiet 2 px left rule. An unterminated fence with no code renders its opening marker as text. Steps and repository-event disclosures carry no top rule; their type and chevron mark them, with a 44 px minimum tap height. Only separators between sibling rows remain; first children and standalone records have no upper boundary.

**Choice options are plates, not ledger rows.** A poll or question option is its own house-radius plate with a 1 px border, `space.sm` apart, a letter on a 26 px square, label in `body`, consequence in `meta` at `ledgerQuiet`.

## Components

### The ledger
Rooms and corners render one transcript primitive, `components/buzz/Ledger.tsx`, fed by one branch in `app/(app)/beeline/chat/_chat-surface.tsx`. A shape only one surface needs is a design fork, not a quiet second implementation.

- **One size.** Every message is Space Grotesk 16/23. A long agent turn's first line takes Medium at `textPrimary`; following paragraphs take Regular one step down. A human message is plain body text, never bolded or enlarged.
- **Byline.** Each run opens with `TranscriptLine` (`ui/screens/transcript/TranscriptLine.tsx`): a 28 px face at the top left of a 44 px gutter (the face's tap target, which also spaces the words from it), then the name in `metaStrong` ink and the stamp inline after it in `meta` secondary, on one baseline. Brass on the name marks the viewer. Follow-ups sit in the same column under an empty gutter. A human run's first entry carries the byline; every agent message carries its own (`buzz/ledger-attribution.ts`). The task sheet's Activity notes use the same byline.
- **Machine runs.** Agent tool work folds to one sans meta summary leading with concise provenance copy plus counts (`provenance · N steps · F failed · duration`), using `LedgerDisclosure`. Expanded runs fold consecutive read-only observations into an expandable `LedgerDisclosure` while keeping mutations, external sends, and real failures on their own `TranscriptNavigationRow` lines: a non-wrapping plain verb, machine object (with parent context for generic filenames), duration when known, and a trailing brass chevron when output is available. Failures use brass on line one and place the distilled failure reason on a wrapping `meta` line underneath; recovered harness startup warnings render as quiet notes without incrementing the failed count; a running call shows its live label and opens output on tap without a duplicate row spinner (`TurnProgressLine` carries the screen's single live turn spinner). Runs longer than three top-level rows show two children and an “N more” row. Long commands truncate in the middle. Opening a call shows redacted command/arguments above line-preserved head-plus-tail output in `ToolOutputSheet` (`buzz/tool-call-row.ts`, `buzz/tool-ledger.ts`, `components/buzz/ActivityTimeline.tsx`, `components/buzz/ToolOutputSheet.tsx`).
- **Machine noise.** A wall of git/CLI output an agent pastes into its narration is projected as a shared disclosure labelled “N lines of tool output” (`buzz/ledger-text.ts` `splitLedgerText`). The unit is a run of consecutive machine lines, not a blank-line block. Machine text appears only when expanded, without a left rule.
- **Fenced code.** A fence of up to four lines stays inline with Copy. A longer fence is one inscribed line (language · lines · bytes) plus a four-line peek, and opens the full-page `ArtifactViewer` route; Back re-centres the originating message. Copy copies the whole block. Plain labels (`text`, `md`, …) stay monochrome; others use Two Inks; very large bodies use the monochrome fallback (`CodeBlock.tsx`, `syntax-highlight.ts`, `CodeHighlighter.tsx`).
- **Provisional text.** A streaming draft renders as plain prose at `ledgerQuiet`, in the same face, size, leading and column as a settled turn, under the same byline. When the durable reply lands it cross-fades in over 220 ms; reduced motion settles instantly. A failed turn keeps the draft with the failure line beneath (`components/buzz/StreamingProse.tsx`, `Ledger.tsx`).
- **System lines.** One sentence, `<subject> <verb>[ <object>][ · <consequence>]`, rendered by `LedgerSystemLine` in `meta` at `ledgerQuiet`: no avatar, no rule, names in brass and tappable, stamp in the right gutter. Every system message keeps its own row and timestamp; long text previews two lines and expands through a muted right/down chevron. GitHub PR, issue, commit and check events are pills (`buzz/transcript-pills.ts`, `ui/screens/transcript/PillRow.tsx`) and fold with the agent pills around them into one run. Thread opening events (`corner-open`, `↳ Opened <name> ›`) and chat-originated backlog capture events (`backlog-added`, `↳ Added <name> · View backlog ›`) are explicit exceptions to pilling: they never enter `notificationLifecycleRun` or `pillRun`, anchor beneath their resident `sourceMessageId` when present (breaking surrounding pill runs), and render directly inline in the transcript as 1-tap `TranscriptNavigationRow` rows. The event's kind picks its ring: GitHub reports PRs, issues, commits and checks; Beeline reports system and non-exempt lifecycle events, so a Beeline event never shows the GitHub ring. A pill never prints event or message text: a lone event is its ring plus a ringed state mark (PR opened, merged, closed, check failed, issue opened or closed); a run shows its rings first (GitHub, then Beeline), then faces, and a meta count at `ledgerQuiet` (“5 messages · 13 events”, dropping an absent kind; a repeated webhook line for one PR event counts once). Its spoken label carries the full meaning (“Read 5 messages, 12 GitHub events and 1 Beeline event between Claude, Jellybean and Grunt, 21:11”). Opened, the run sits in the message column, as every opened pill does, and lists messages and events in send order. A single-source event-only run omits the redundant “ring · time” heading because the pill already identifies that source; mixed runs retain one “ring · time” heading per consecutive source group. Two formats, set by who wrote the entry: anything Beeline or GitHub reports (stops, Beeline notices, GitHub events, thread events) is a system line in `meta` at `ledgerQuiet` with names and #numbers in brass and a brass chevron when it opens something; anything an agent writes stays body 16. Headings and pill labels are meta at `ledgerQuiet`. An event opens its thread, or GitHub when it has none; inside its own thread a check or PR opens GitHub. A group of more than three events shows two and an “N more” row. In a dark theme a face whose plate would vanish on the pill fill (a picture or a person’s ink plate) gets a 1 px `strongStroke` edge inside its 22 px box. Payment and wallet runs keep their own lifecycle rows and never fold with pills. A corner marker or `backlog-added` marker with a resident source stays beneath that source message; without a resident source it renders in place as an inline `TranscriptNavigationRow`. The server posts a marker only for a requesting message in the command’s own transcript (DM, Room or parent corner); automatic wakes and private orders/reports without transcript messages get no call-site marker. The Room shows one static Opened record without private origin metadata, including for DM and source-free openings; a resident Room source anchors that same record without a duplicate. Room openings never settle into Merged or Closed; ordinary PR events report those outcomes. Room rows never identify a private call site. Chat, user-addressed cards, inline `corner-open` / `backlog-added` rows, payment runs and the exact unread boundary end the run. A card is only for what a tap must settle.
- **No corner status in the transcript.** A Room's one active-corner affordance is the corners door in its header; nothing pins a corner above the composer.
- **Turn line.** A question being answered shows one line above the composer: activity verb + elapsed seconds, `· received` when a steer lands, `· stopping` then `stopped` after a stop. The stop control (`■ STOP`, brass `sectionHead`) is offered to anyone who may act in the Room (`viewerMayStopTurn`); a stop keeps what was written.
- **Replies and quotes.** The `↳ author · preview` reference and the `FORWARDED FROM #room` caption read at `ledgerQuiet`. A reply to the message directly above shows no echo.
- **Header.** A corner's title and state mark follow the shared grammar above; a Room shows its linked repository as the subtitle. The Room header's trailing slot holds the corners door (brass `CornerGlyph` alone in a 44 pt box) beside the overflow dots. The Room and corner overflow sheets both carry Members with a live count.
- **Corner objective.** A thread's title block (`ThreadTitleBlock` in `ui/screens/thread/ThreadHeader.tsx`) shows the objective (≤3 lines) behind a 2 px brass rail with a brass "Read the brief" link that opens `BriefScreen`; the desktop work pane's `InspectorObjective` carries the same link. A live workflow run is a card in the thread.
- **Work title row.** `WorkTitleRow` (`ui/screens/thread/WorkTitleRow.tsx`) is the one title row for a piece of work, shared by `ThreadTitleBlock` and the task sheet's `OverlaySheet` `heading`: the sheet's tappable `#chat` in `meta` secondary above, the title with its state mark after the last run, and the assignee on the right as a bare 26 px face or the `Users` glyph in a quiet button whose hit slop gives it at least a 44 pt target. Tapping the assignee opens `WorkAssigneePicker`: plain `SheetRow`s with a check on the current choice and Unassigned last, inline in the task sheet and in its own sheet from the thread.

### Transcript cards

Grant approval cards carry their asking agent inside the card. While the ask is open, a byline row comes first: the 26 px face, the name in the agent's hue (`TintedName`, darker on light themes and brighter on dark ones), the machine and audience, and the time. Below it are the agent's short action as a wrapping title (never truncated), what the grant can do in plain `meta` text (never truncated), a Details row and the decision buttons. Details unfolds the full action-to-purpose sentence, the Runs, Touches and full Can facts and the Script disclosure. A settled card has a header row (face, wrapping title, time and chevron) that opens the same details, then its status line and View request. Existing requests without an action keep their action-to-purpose title, and their purpose folds into Details.
`TranscriptCard` is the one structured-card anatomy (grant, permission, merge summary, choice, notification): head with title, subline and stamp; rows; code block; footer verbs. Record tier (border, no fill) for facts and settled asks, ask tier (raised fill) only while a response is needed. Radius 10, 1 px border, 16 side padding. In the transcript a card sits on the prose column: its author's face is in the speaker gutter (28 px, like a message's), it counts as that author's entry in a same-speaker run, and the frame carries no identity of its own. Outside the transcript (Tasks, trays) the head keeps its 26 px identity.

### Buttons
- Labelled actions use `Button`; cards use `ButtonRow` for a wrapping set of actions. `HullDialogActions` is reserved for real dialogs and inline editors. The `danger` Button variant retains normal text contrast inside a danger-coloured outline. Failure notices use `ErrorBanner`, with an optional shared secondary action for dismissal. `sources/buzz/shared-controls.guard.test.ts` inventories raw text controls, retry notices and dialog-action rows; each retained structural control has an exact fingerprint and a reason in `design/shared-control-allowlist.json`.
- When migrating an existing approved control, `Button.appearance` preserves its exact control, label and pressed styles; it must not introduce new visual treatment. `iconPosition` preserves the original glyph order.
- **`Button`** (`components/buzz/Button.tsx`) is the one button: house radius, 44 tall, `body` label in Space Grotesk Medium, sentence case, a pressed state. Variants: `primary` (filled `buttonPrimaryFill`), `secondary` (1 px `borderStrong`), `brass` (1 px `accent`, brass label), `quiet` (unboxed dismissals: Later, Skip, Dismiss, Not now), `destructive` (unboxed `dialogDanger` explicit verb). `HullDialogActions` owns the trailing, wrapping decision row: Cancel/reject first, confirm last, gap 8. Retry uses a secondary Button beside separately readable error copy; dismissal uses `HullActionSheetCancel`.
- Question options on cards and in Tasks all use the same outline style. Other cards and tray decisions have one filled recommended choice. Every other choice (including No, Once, Deny and Cancel) is boxed `secondary`; only dismissals are `quiet`. Links use brass `Button size="inline"` at the start of the footer, outside `ButtonRow`. When space is tight the link wraps above the buttons, left aligned. Settled cards show the link on the left and one status line on the right, including scope: “Once · allowed by you · 11:27”.
- **Labels are words; marks are drawn.** No arrow, cross, check, plus, star or box character in a label, action or icon (`sources/buzz/label-glyph.guard.test.ts`, with a named allowlist for status marks in text). A control that navigates says where with `Button destination`, drawn after the label in the label's colour: `external` (`ExternalGlyph`, a box with an arrow out) when it leaves Beeline for the browser, `screen` (`ChevronGlyph`) when it opens another Beeline screen. Actions that stay put carry no mark. Row disclosures use `ChevronGlyph` at `CHEVRON_ROW_SIZE`.
- **`CloseButton`** (`components/buzz/CloseGlyph.tsx`) is every close and remove control: the drawn `CloseGlyph` cross, 16 pt, `steel`, in a quiet 44 pt button. `control` keeps an existing approved box (a chip corner, a composer remove target) around the same cross.
- Busy controls keep their label and use shared `loading`.
- **Busy:** the grammar `Spinner` (the one ring spinner) appears inside the labelled control.

### Index rows
- **`ChatRow`** (`ui/screens/chats/ChatTree.tsx`) renders phone chat entries. Names use `body` (SemiBold when unread). Previews use up to two `meta` lines on iOS and Android in `textSecondary` (`textPrimary` when unread), with attribution governed by `roomRowPreview` in `buzz/room-list-row.ts`. Room names carry a brass `#`. The trailing mark sits on the name's line after the age: a dot means new messages; the `AtMark` replaces it while the Room needs the viewer (an approval waiting, an unread mention, or a thread waiting on them that is not listed under it). Long press toggles a device-local pin.
- **`DesktopChatList`** (`ui/screens/chats/DesktopChatList.tsx`) shows Waiting on you when threads wait on the viewer, followed by Chats and Direct messages. Chat and DM rows use one line for the mark, name, age and state. Unread names use semibold. The selected row uses a rounded `bgHighlight` fill. The phone has no selected state.
- **Thread expansion.** Chat-list thread visibility and More follow [product behavior notes](product-notes.md).
- **Standalone corners list** (`corners/[roomId]`): `PageHeader` with the Room name as eyebrow; rows use `ThreadLine`: thread identity, title and state copy, with the shared state mark at the right.
- **Tray** (`TrayGlyph`, brass count compacting to `9+`): Approvals, then Questions (a single empty Needs you when both are empty), each under a `sectionHead` with a brass count. Each cell is plain text (`NeedsYouCell`): `<actor> <ask>` with the age at the right (brand mark after 24 h), the exact subject (`machine` for literals; a question is quoted behind a 2 pt rule), an approval's reason or a choice's options, then one `meta` line of `for <name>`, Room path and approval expiry when present. The verb names the kind, so there is no type label. Tapping opens the exact message; answering and clearing follow the [README](../README.md#get-started). Approvals expose inline decision buttons: Once/Always/Deny for grants, Approve/Deny for permissions, and the options/Skip for choices. Squire approvals open their own ceremony directly from the tray. Grant approvals show the reason and Runs/Touches/Can facts in full; on the DM card those facts sit behind Details. A choice option is its label only: options take no description, and an older card's stored one is not shown. Swipe right (phone) or hover (desktop) dismisses a question only.
- **Settings and profiles** use only `SettingsRow` rows under `sectionHead` headings, one hairline apart, with a reserved trailing column. `PageHeader` is the page title: a `meta` eyebrow naming the parent over a `bodyStrong` (or `hero`) title.
- **Compose** is a 44 pt brass `+` in the Room-list header that turns 45° into a close mark while the sheet is open.
- **Workspace rail.** The drawer marks selection with an edge bar, the mark's heavier frame, and receding tone for the others. On desktop, the Workspace switcher opens an overlay with framed Workspace marks and an icon-only Add. Settings lives in the sidebar.

### Workflows
- **Run page** (`app/(app)/beeline/workflow-run.tsx`, `WorkflowRunLine`, data from `buzz/workflow-graph.ts` `workflowRunLine`): a `hero` status line (`Running`/`Waiting on you`/terminal name, never the raw state), a `meta` line of who/when/how long, the saved ≤140-character `summary` (absent on legacy revisions) against a 2 pt `humanRail` rail in `meta`/`textSecondary` copy, then a `Steps` section head and one vertical line read like a GitHub Actions run — no step counter. Below the rail, every run page shows the same "Also running in this corner" section alike (symmetric) whenever the corner has another live saved-workflow run — any workflow, not only this one — one compact row each: `<workflow name> · <step>`, holder, elapsed. A tap `router.replace`s this page with that run's, so Back from any run page always lands on the corner, never on a previous run; the "All runs" link (this workflow's own history) stays separate. `workflowRunLine` draws every reached visit in execution order (every repeated loop visit its own row), then the contract's predicted path onward from a live current step — each state's first declared outcome, stopping at the first predicted terminal — so the rail always shows upcoming steps too, dimmed, never only what has already run.
- **Steps** use the shared state-mark grammar at 20 pt (`WorkflowStepCircle`, `WorkflowWorkingMark`), with an x inside the ring for failure. Current-step motion follows the [spinner rule](#motion). Connectors are 2 pt: brass where the run went, `borderStrong` ahead of or between pending steps. A pending row's copy (name, `does`, assignee, duration) sits at 45% opacity. A row with output or gate details starts expanded and can collapse to its description: its saved ≤140-character `does` sentence (legacy steps with none keep just their name), then — for the step in progress — the agent's latest output chunk in the same provisional tone a live draft already reads in elsewhere (`provisionalProseStyle`, `components/buzz/Ledger.tsx`), replaced as new chunks arrive; for a finished handoff or gate, its committed final reply in the same settled agent-prose tone (`settledAgentProseStyle`); for a gate, one line naming who it waits on or the answer and who gave it. No entered/left timestamps, outcome arrows, or delivered-field dumps. Gates are records, never controls; answering stays in the corner. A step's opened corners are plain links directly under it.
- **A corner's workflow run** (`use-corner-workflow-run.ts` `pickCornerWorkflowRun`/`liveSavedRuns`) names the corner's live, non-lifecycle run with the most recent activity — as `<workflow name> · <step>`, any workflow — not the first in list order, and opens that run's page on tap. A plain `+N running` indicator beside it (never a control) names how many other live saved-workflow runs the corner holds; find and switch to them from that run page's own "Also running" section.
- **Step assignee.** Each step with a role shows who holds or held it at the row's right, beside the duration: a 20 pt `IdentityMark` and the `@handle` in `meta`, in the identity's hue, brass when it is the viewer (`workflowStepAssignee`). The current step is the run's holder (the viewer when it waits on them), a reached visit whoever left it (the person who answered a gate), a pending step its bound role holder. Steps with no role carry no mark. Role names never appear on the page. A reached step's elapsed duration sums server entry/exit times and ticks while current; the terminal that ends the run reads by the clock it was reached instead.
- **Transcript lines.** A run's start, handoffs, gate answers and normal finish (`workflow-handoff` events) are hidden from chat and thread transcripts; the gate card and the run card already show them (`isHiddenSystemLine` in `buzz/transcript-pills.ts`). A run that ends `failed` or `abandoned` keeps its one system line, read from the projected `workflowRunEnd`. The gate card is a choice card, never a `workflow-handoff` event, and always renders.

### Identity
`components/buzz/IdentityMark.tsx` is the one identity component (a test bans any other `*Avatar*`). Faces come from `buzz/faces/`, hues from `buzz/identity-mark.ts`.

1. **Species is the face.** People and agents are one of Speakeasy's twelve creatures (fox, owl, pigeon, hare, stag, whale, moth, octopus, heron, bear, cat, bat). People can choose in Settings → Identity; the server assigns an agent's, together with its name. Without either, `defaultFaceForSeed` (FNV-1a) picks the same animal on every device.
2. **Plate polarity is the type.** A person is a coloured creature on an ink plate; an agent is the same creature in bone on a plate of its own hue.
3. **Colour is the memory.** Each identity has one deterministic hue from a curated, scrambled 16-hue palette (≥20° apart), used on the creature, the plate, and the byline name.
4. **The edge layer** (`recolorEdge`, `EDGE_GROW = 3`) draws a contrast copy behind shapes that would vanish on their plate.
5. **A gold ring means working** on roster and list surfaces outside the chat transcript: a live turn or corner, breathing on `HullLivePulse`, never presence alone. It never touches the identity colour. Inside a chat or thread transcript, `TurnProgressLine` is the sole live turn progress indicator so avatars stay still.

**Workspace plate.** Every Workspace mark is a 3×3 block/slot/cut/void plate in tones of one brass hue (`WORKSPACE_BRASS_HUE` ≈ 40°), drawn as greys of the same luminance under Stone; it goes solid below `CYPHER_MIN_SIZE` (24). Owners may set a Workspace picture, seated concentric inside its bezel (`buzz/workspace-tile.ts`).

**Pictures.** A person's mark is their first initial; Settings → You → Profile picture uploads a photo (stored durably at `/v1/person-avatars/`) that fills the same box, and Remove clears that uploaded picture. Agents have no photo override. The other images are Workspace pictures, server-generated agent portraits (`/v1/agent-avatars/`), and connector logos; a stored Google or GitHub sign-in photo fills a person's mark when no uploaded picture exists.

**Names and vocabulary.** An agent's name comes from its registered `displayName` via `resolveAgentDisplayIdentity`; the soul shapes personality, while the persisted identity owns artwork and the name. "Room," never "Channel." `Members` names the surface (`MEMBERS_LABEL`); its sections are `People N` and `Agents N`. Room and corner title sigils are added at render only (`displayRoomIndexTitle`, `displayCornerTitle`); list identities and state marks follow the shared grammar above.

### Motion
Primitives live in `components/buzz/MonoHull.tsx` with `motionTokens`: confirm 240 ms, new-message 140 ms fade+rise (`NewMessageMaterialize`), demote dip 90 ms, and one live clock `liveCycle` 1120 ms. All respect `ReduceMotion.System`; continuous ones stop when the app backgrounds. Nothing but the continuous loops exceeds ~240 ms.

- **Live breathes, never travels.** `HullLivePulse` (one opacity breath) is the only motion a live presence (an agent's ring) may have; work running right now turns the one spinner below. It is mounted only where something is genuinely live, so mount it conditionally, never `active={false}`. No sweeping bands, progress bars, or marching dashes for turns, corners or checks.
- **One spinner.** The grammar `Spinner` (a quiet ring and a turning quarter arc, `ui/grammar.tsx`) is every loading and working-now state: page and Room load gates (`SurfaceGlyphLoader`, `PageLoader`), the thinking line (`TurnProgressLine`, the sole live turn progress indicator on a chat screen), executing workflow steps and busy controls. A workflow gate, waiting step or human hold stays static; a hold by the viewer uses the Needs-you mark. Reduced motion holds it still. The Beeline mark is the brand only (`BootPaint` paints it once on splash), never a loader. `components/buzz/SurfaceGlyphLoader.test.tsx` asserts the rendered ring spinner in loading surfaces.
- **Exceptions:** the sender's own message appears without an entrance fade, including its optimistic-to-signed replacement; the provisional settle cross-fade (220 ms); a closed poll's still brass wash (magnitude, not progress).

### Agent and human profiles
Profiles reuse Settings typography, spacing and `SettingsRow`. Bylines open profiles; mentions and Message open DMs. Phone pushes a page; desktop opens an adjacent pane. Human profiles show identity, Workspace role (with explicit Edit/Save/Cancel when authorized) and the read-only grant ledger. Agent profiles show the mark or generated portrait, model, effort, owner, expandable soul and merged work. See [agent profiles](agent-profiles.md).

## Do's and Don'ts

### Do:
- **Do** read colours, type, radius and spacing from `@beeline/design-tokens` and the Tamagui grammar (`apps/mobile/sources/ui/grammar.tsx`: semantic tokens `canvas`, `raised`, `highlight`, `stroke`, `strongStroke`, `ink`, `secondary`, `needsYou`, `added`, `removed`, `primaryFill`, `primaryInk`) so Stone and Brass dark/light themes all work.
- **Do** use `<T v=…>` / `Copy` (or `typeRoles` from `@beeline/design-tokens`); never set a raw `fontSize`.
- **Do** encode every state redundantly: glyph, word, or shape alongside colour.
- **Do** keep content brighter than chrome, and `ledgerQuiet` at or above AA.
- **Do** give every control a 44 pt target and an accessible name.
- **Do** mount live motion only where something is live.

### Don't:
- **Don't** add a second accent hue or let brass fill an identity plate.
- **Don't** box ordinary messages, attachments or avatars, or add speaker rails.
- **Don't** style a human message differently from body text.
- **Don't** show live work with anything that travels or fills.
- **Don't** add another avatar component, button family, card frame or page header; extend `IdentityMark`, `Button`, `TranscriptCard` or `PageHeader`.
- **Don't** use IBM Plex Sans or Bricolage Grotesque in the app; the app loads neither.
- **Don't** write a colour literal, an off-scale spacing value or radius, or a shadow in a component.

## Enforcement

The rules above are held by the required TYPECHECK component-policy step and by lints in the mobile vitest suite, which CI's MOBILE SUITE runs on every change under `apps/mobile`:

- **The Shared Component Registry** (`packages/scripts/mobile-ui-policy.mjs`): the required TYPECHECK gate rejects unregistered files and UI component symbols under `sources/components/`, and new native text fields, styled touch buttons, rows, headers and dialog footers outside shared components. `apps/mobile/design/ui-component-registry.json` names approved shared files and symbols. Its exact legacy-control fingerprints grandfather current debt; PRs may only shrink those exceptions. Add a new shared component explicitly to `components` in that registry, or reuse `Button`, `SettingsRow`, `PageHeader` and the shared dialogs. Run `npm run lint:ui-components` locally; `node packages/scripts/check-mobile-ui-components.mjs --base origin/main` also verifies that legacy exceptions did not grow. Alignment rules extend `UI_CONTROL_RULES` in the same scanner.

- **The Calm Lint** (`buzz/calm-lint.design.test.ts`): type sizes, line heights and tracking (see Type), including raw values placed on the next line. A computed value (arithmetic, a ternary, parentheses or a call such as `Math.round(17)`) counts as raw.
- **The Design Lint** (`buzz/design-lint.design.test.ts`): colour literals outside the token source and named brand-mark files; padding, margin and gap off the spacing scale; radii outside {3, 8, 10, 14} (a circle is `size / 2`); shadows, including any nonzero Android `elevation`, outside `HullDialog`/`HullActionSheet`; IBM Plex Sans, Bricolage Grotesque and `SpaceGrotesk-Bold`; and the retired `MonoButton`, `BrassButton`, `OnboardingButton`, `RoundButton`, `MobileGlass` and `navigation/Header`. A spacing or radius value is traced to its literal, even across lines, through local constants (before trusting a theme alias), local tables, the module an imported constant comes from, parentheses, arithmetic and `Math.*`. Each branch of a ternary or fallback is checked, and so is a number beside a runtime value in `Math.max`/`Math.min`. A number added to a token or a runtime value (`space.sm + 2`, `insets.bottom + 40`) must itself be on the scale, and a radius token takes nothing added.

Each file is held to its per-rule count in `apps/mobile/design/design-baseline.json`; counts only shrink. Regenerate with `DESIGN_BASELINE_WRITE=1 npx vitest run sources/buzz/design-lint`. Every baseline row must carry the reason its geometry is not a scale step in `DESIGN_BASELINE_REASONS` (`buzz/design-lint.ts`), and an allowlist entry (`DESIGN_ALLOWLIST`) must name the decision that licenses it. The `beeline-review` skill checks UI changes against this file and these lints, and requires proof in both themes.

## Design inconsistencies

None open. The list recorded on 2026-10-03 was fixed in full; the lints in Enforcement keep those classes from returning. The off-scale geometry the design baseline still holds (the arrival halo's concentric radii, the Ledger marginalia column, the QR quiet zone, centring and border compensation, the turn line's pixel budget, the workflow rail column) is not spacing rhythm, and each file names its reason in `DESIGN_BASELINE_REASONS`. Record a newly found inconsistency here, with its file and line, until it is fixed.

Shared section headers use `sectionLabel` (12px, tracking 2) and `sectionCount` (15px) on a 22px line. Phone add actions occupy 44px targets at the screen inset; desktop keeps its existing compact mark within `tapLineHeight`. Icon-only `Button` controls opt into `iconOnly` for a 44px square without label padding.

### System log rows

`LedgerDisclosure` owns every expandable system row: steps, event runs, inline tool output and card scripts. Its 14px muted chevron points right when closed and down when open, on the text edge; the Space Grotesk meta label starts 22px from that edge. Targets are at least 44px tall with no top rule. `TranscriptNavigationRow` owns tool, check, payment and repository children: flush with the text edge, with a hairline only between siblings (never above the first or a standalone row), and a trailing brass chevron when they open a destination. Runs longer than three show two children and an “N more” row; reopening starts capped again. `LedgerLogGroup` adds no outer margins; transcript spacing stays unchanged. Single events have no header or card. Failures use brass; monospace is reserved for machine text such as commands, paths and durations. Room updates share system-line spacing and upright text; corner status links use sans text and a 44px target.

### Contextual actions

Inside a row, card, toast, strip or message line, use `Button size="inline"`: meta text, brass by default, no border or fill, with a 44-point touch target supplied by hit slop. Quiet and destructive variants recolour the text. Inline failures use `ErrorBanner inline`: red explanation followed by Retry and any secondary action on one wrapping line. Whole-page, list and media failures use the standard failed IndexRow (SettingsRow on page insets): a plain title, quiet recovery description and Retry as the trailing action, with the whole row tappable. On the phone Room list, use a flush IndexRow inside the Room-list gutter so it aligns with the cards. Passive media failures keep their explanation without adding Retry. Row-scoped settings failures belong in that row’s description with descriptionTone="danger". All failure copy uses sentence case. True empty data uses EmptyState; contextual feedback uses ErrorBanner inline, with no framed banner variant.

When a connection failure leaves no saved Room list, the shared PageHeader and a failed IndexRow present the explanation and existing Reconnect action. ConnectionStatus uses the same row while saved content remains visible. NetworkUnavailableState, RoomDeckUnavailableView and the separate pinned/search empty-state views are retired; compose IndexRow, ErrorBanner inline and EmptyState instead. Runtime recovery remains provider-free so it can render when the styling runtime fails.

The approved button-sizing mock retains main Send, Sign in, Allow, Connect and Reopen actions, file-viewer dock actions and live browser controls. Repository mode switches also retain their selection outlines. `inline-actions.design.test.ts` checks the mobile tree for framed primary/secondary contextual buttons.
