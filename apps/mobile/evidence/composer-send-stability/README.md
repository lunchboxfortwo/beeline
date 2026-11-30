# Composer send verification

Chromium ran the exported Beeline app against the local Room fixture with Bone and Obsidian selected. The phone viewport was (390 × 844) and the desktop viewport was (1280 × 850). The baseline is commit (`dbf25046d`).

Each run filled four lines, replaced them with a short line, then sent a multiline draft followed by a single-line draft. Each JSON trace samples the actual textarea, transcript and bottom chrome on animation frames. A WeakMap assigns an ID to each distinct textarea in that page. The duplicate column counts sampled frames with the first sent message in both the draft and transcript.

| Build | Viewport and theme | Textarea height after deletion (px) | Textarea IDs across sends | Duplicate frames | Desktop status height (px) |
| --- | --- | --- | --- | --- | --- |
| Before | [desktop-bone](before/desktop-bone.json) | 80 → 26 | 1, 2, 3 | 2 | 0, 19 |
| Before | [desktop-obsidian](before/desktop-obsidian.json) | 80 → 26 | 1, 2, 3 | 2 | 0, 19 |
| Before | [phone-bone](before/phone-bone.json) | 80 → 26 | 1, 2, 3 | 2 | — |
| Before | [phone-obsidian](before/phone-obsidian.json) | 80 → 26 | 1, 2, 3 | 2 | — |
| After | [desktop-bone](after/desktop-bone.json) | 80 → 26 | 1 | 0 | 33 |
| After | [desktop-obsidian](after/desktop-obsidian.json) | 80 → 26 | 1 | 0 | 33 |
| After | [phone-bone](after/phone-bone.json) | 80 → 26 | 1 | 0 | — |
| After | [phone-obsidian](after/phone-obsidian.json) | 80 → 26 | 1 | 0 | — |

The baseline also shrank in this fixture. Its source already measured at one-line height. The changed layout effect applies the measured height immediately, and the component regression test checks the result before the parent updates its height.

## Android

The isolated x86_64 release build used the same changed production sources and a disposable local Room. See the [screen recording](android/send.mp4), [before screenshot](android/before-send.png), [after screenshot](android/after-send.png) and [input-method snapshots](android/ime.json).

The last recorded frame with the three-line draft is at (0.549 s). The next recorded frame (0.650 s) shows the message in the transcript and the empty, single-line composer. The recorder leaves a gap of about (101 ms) between those frames.

Gboard stayed visible. Android reported the same native EditText, input connection, client sequence and last start-input entry across send. The field height changed from (161 px) to (69 px). Gboard switched from word suggestions to its empty-field toolbar and accepted the next draft, `Next`. The test APK was uninstalled and the original hardware-keyboard setting restored.

APK SHA-256 (`e529c4dc2fe2af455fd3269405bf1731b93b00cdfcaab9ddd24e6e788bdad898`). Bundled Hermes bytecode SHA-256 (`96d8c2e114525d07353d8da9b38ac803af9ce911fc8c8cce67214a8dceebc0c3`).


## Android after the native clear fix

The release APK used the production composer and native module from commit (213c83930), Android runtime (55), and a disposable local Room. The final word of each multiline message and the next draft, `Next`, were typed by tapping Gboard. The emulator reported the same served view, input connection and start-input sequence across each send. The field shrank from (161 px) to (69 px). Gboard remained visible and changed from word suggestions to its empty-field toolbar.

| Send | First recorded empty field | First recorded new row | Recording and IME snapshots |
| --- | --- | --- | --- |
| First message in the Room | 0.411 s | 1.105 s | [Video](android-review/send.mp4) · [IME](android-review/ime.json) |
| Next send in the same Room | 0.534 s | 0.807 s | [Video](android-warm/send.mp4) · [IME](android-warm/ime.json) |

Neither recording shows the sent draft duplicated in the transcript and composer. In both recordings the field cleared before the transcript visibly updated. These timestamps identify sampled frames and do not establish exact paint times between frames. The deterministic unit regression covers the IME edit between dispatch and native clear.
