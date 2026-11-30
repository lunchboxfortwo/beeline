# Empty Add people / Add agents sheet subtitle

Reproduction `add-members-empty-1`: when every workspace person or agent is already in a chat (and no more workspace people pages exist), `AddChatMembersSheet` omits the small muted picker subtitle (`People/Agents in <workspace> that are not in <chat> yet.`), leaving only the sheet title and the empty-state explanation copy.

## Human approval

- Original report (`lunchboxfortwo`, message `12b55226ec941d9ab53a5fe178423cdced97588acddd6c8a1d5db15a21a18ea4`, screenshot `32772.jpg` / `e2cb0d57-6e73-48a8-91da-c49acd2bb8be`):
  > @crayon 3 different fonts in one modal? Brave of you.
- Approval (`lunchboxfortwo`, message `a559b7a63a55d02454465f33f284fb441457140e9363ec352dd8a9c0580c7519`, replying to Crayon's proposed fix in `3d00368fd38a9ffed92efb600ace5b063c467a249bfa147d2bbc1db0d9c4217d`):
  > @crayon sure

## Proof sheets

Every sheet compares **Before (`main`)** on the left against **After (this branch)** on the right in both **Bone** (light) and **Obsidian** (dark) across three states:
1. Empty `Add people` (`candidates.length === 0 && !morePeople`)
2. Empty `Add agents` (`candidates.length === 0`)
3. Non-empty `Add people` with candidates (unchanged)

- `android-add-members.png`: built native Android (`emulator-5554`, Android 36, `1080×2400`) running Hermes-compiled bundles of `AddChatMembersSheet` from `origin/main` (before) and this branch (after) via a throwaway package (`app.usebeefix1`, uninstalled after capture).
- `web-phone-add-members.png`: built Expo web app at phone viewport (`390×844`, `2x`, Bone & Obsidian).
- `web-desktop-add-members.png`: built Expo web app at desktop viewport (`1280×800`, Bone & Obsidian).

## Measured results

- **Native Android (`emulator-5554`, `1080×2400`, UIAutomator text dump):**
  - Before (`origin/main`), empty `Add people` (Bone & Obsidian): `['Add people', 'People in Tubing Crew that are not in #beeline yet.', 'Every Tubing Crew person is already in #beeline. To invite someone new to the workspace, use the People tab.']`
  - After, empty `Add people` (Bone & Obsidian): `['Add people', 'Every Tubing Crew person is already in #beeline. To invite someone new to the workspace, use the People tab.']`
  - Before (`origin/main`), empty `Add agents` (Bone & Obsidian): `['Add agents', 'Agents in Tubing Crew that are not in #beeline yet.', 'Every Tubing Crew agent is already in #beeline. To invite an outside agent or create one, use People.']`
  - After, empty `Add agents` (Bone & Obsidian): `['Add agents', 'Every Tubing Crew agent is already in #beeline. To invite an outside agent or create one, use People.']`
  - Non-empty `Add people` (Bone & Obsidian): unchanged; `People in Tubing Crew that are not in #beeline yet.` remains above the candidate list and `Choose people to add` button.
- **Built Expo web (`390×844` phone and `1280×800` desktop, Bone & Obsidian):**
  - Empty `Add people` & `Add agents`: 3 text roles before (`188 px` phone / `180 px` desktop) → 2 text roles after (`157 px` phone / `149 px` desktop).
  - Non-empty `Add people`: unchanged (`310 px` phone / `334 px` desktop) with picker subtitle preserved.
