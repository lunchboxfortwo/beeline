#!/usr/bin/env bash
# Screenshots the Android fixture (app.usebeeline.glyphproof) through its deep link.
# usage: android-shots.sh <out dir>
set -euo pipefail
out=$1; mkdir -p "$out"
adb_() { adb -H 127.0.0.1 -P 5037 -s emulator-5554 "$@"; }
adb_ reverse tcp:8113 tcp:8113 >/dev/null
shot() { # name query wait
  adb_ shell am force-stop app.usebeeline.glyphproof
  adb_ shell am start -a android.intent.action.VIEW -d "'beeline://proof?$2'" app.usebeeline.glyphproof >/dev/null
  sleep "$3"; adb_ exec-out screencap -p > "$out/$1.png"
}
for t in "stone light stone-light" "stone dark stone-dark" "brass light bone" "brass dark obsidian"; do
  read -r palette theme l <<< "$t"; q="palette=$palette&theme=$theme"
  shot "android-pdf-$l" "view=pdf&$q" 8
  shot "android-pdf-stall-$l" "view=pdf-stall&$q" 36
  shot "android-game-$l" "view=game&$q" 8
  shot "android-image-$l" "view=image&$q" 8
  shot "android-code-$l" "view=code&$q" 6
  shot "android-browser-$l" "view=browser&$q" 10
  # Tap the keyboard button: bottom right, 12 + 22 dp from the edges at 420 dpi.
  adb_ shell input tap 1006 2246; sleep 3; adb_ exec-out screencap -p > "$out/android-browser-keyboard-$l.png"
  for w in reply files both; do shot "android-composer-$w-$l" "view=composer&with=$w&$q" 6; done
done
adb_ shell am force-stop app.usebeeline.glyphproof
