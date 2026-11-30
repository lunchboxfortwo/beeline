# Coherent Room Open — Frame-1 Before & After Proof (`R1`)

- **Human approval:** `3cc465b41fadb0b325f1ade9868be1f2744c9b16594ec71f2771f36674ccaf39`
- **Repro script:** `node apps/mobile/evidence/coherent-room-open/proof.mjs`
- **Real components under test:** `apps/mobile/sources/ui/screens/chat/ThreadsDropdown.tsx` and `apps/mobile/sources/buzz/room-message-records.ts` (HEAD `242d30d8` vs working tree) across Bone (`light_brass`) and Obsidian (`dark_brass`) on Phone (`390×844`, 2× DPR) and Web (`1440×900`, 1× DPR).

## Observations

- **Before (`HEAD`):** When `ChatListView` records newer message `#30` before a cached 29-message room (`#1..#29`) restores from disk (`stamp = 0`), `room-message-records.ts` keeps `gapBefore = #30` and strips `#1..#29` to paint a 1-row island (`1` Frame-1 row). Meanwhile `ThreadsDropdown` renders a bogus `Threads · 0 active` before corner summary hydration.
- **After (this branch):** `room-message-records.ts` stores sidebar previews in `deckLatestByRoom` without overwriting `tailIds` or planting `gapBefore`, preserving all `29` cached older rows together with `#30` (`30` Frame-1 rows) while keeping `tailNeedsCoverage = true` so `prefetchRoomOpen` starts the covering network read immediately on tap. `ThreadsDropdown` renders `Threads` when unhydrated (`summary === undefined`) and transitions cleanly without flashing `0 active`.

## Captures

| Variant | Phone (`390×844`) Bone | Phone (`390×844`) Obsidian | Web (`1440×900`) Bone | Web (`1440×900`) Obsidian |
| --- | --- | --- | --- | --- |
| Before | `before-phone-light_brass.png` | `before-phone-dark_brass.png` | `before-web-light_brass.png` | `before-web-dark_brass.png` |
| After | `after-phone-light_brass.png` | `after-phone-dark_brass.png` | `after-web-light_brass.png` | `after-web-dark_brass.png` |
