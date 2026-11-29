# Chat invitations and phone sheets

The captures render the changed mobile source with synthetic workspace data. Android uses Expo Go (API 36) and system touch input. The web captures use Chromium at compact and desktop sizes.

## Android

The chat pickers show selectable workspace members and keep the confirmation button beneath the scrolling list. The People tab shows the workspace invite options. The member profile shows Message and Edit.

![Android invite flows in Bone and Obsidian](android.png)

Both chat pickers fit within the height cap (1,599 of 2,400 pixels). A short pull returned to rest. An upward swipe scrolled the rows, a downward swipe away from the top kept the sheet open, and a downward swipe at the top dismissed it. A separate grip swipe dismissed the agent picker. The action sheet also dismissed on a grip swipe and stayed open when backdrop dismissal was disabled. The email input and Send button stayed above the Android keyboard.

![Android touch dismissal and keyboard](android-touch.png)

The Android keyboard also left the New chat name, New task title and agent model search fields visible. The model choices scrolled within the capped model picker.

![Android input forms with the keyboard open](android-inputs.png)

## Web

The compact pickers fit within the same cap (562 of 844 pixels). Touch input scrolled the compact list and dismissed the sheet from the top. The desktop pickers rendered as centered panels with the confirmation button below the list (738 pixels tall on a 900-pixel viewport).

![Compact web in Bone and Obsidian](compact-web.png)

![Desktop web in Bone and Obsidian](desktop-web.png)
