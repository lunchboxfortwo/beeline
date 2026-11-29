#!/bin/bash
# usage: capture.sh <main|pr> <theme> <outdir>
# Four moments per side and theme: over In progress, over closed Done,
# deep in Backlog with its name scrolled off, and the toast after a drop.
set -u
adb=(adb -H 127.0.0.1 -P 5037 -s emulator-5554)
pkg=work.beeline.proof.tasksdnd
here=$(cd "$(dirname "$0")" && pwd)
side=$1 theme=$2 out=$3
open() {
  "${adb[@]}" shell am start -a android.intent.action.VIEW \
    -d "beeline://proof?side=$side\\&theme=$theme\\&reset=1" "$pkg" >/dev/null 2>&1
  sleep 2.5
}
tap() {
  local x y
  read -r x y < <("$here/ui.sh" "$1")
  [ -n "${y:-}" ] && "${adb[@]}" shell input tap "$x" "$y"
  sleep 1
}
y_of() { "$here/ui.sh" "$1" | cut -d' ' -f2; }
up() { "${adb[@]}" shell input motionevent UP 1 1 >/dev/null 2>&1; sleep 1.2; }

# 1 and 4: a Backlog row over In progress, then drop and catch the toast.
open; tap "In progress"; tap "Backlog"
y=$(y_of "Retry failed uploads once"); t=$(y_of "Tasks drag and drop on Android")
"$here/drag.sh" 336 "$y" 336 "$t" "$out/$side-$theme-1-over-in-progress.png" 0.8 0
"${adb[@]}" shell input motionevent UP 336 "$t"; sleep 0.9
"${adb[@]}" exec-out screencap -p > "$out/$side-$theme-4-toast.png"
# 2: an In progress row over closed Done.
open; tap "In progress"
y=$(y_of "Rebuild the backlog sheet"); t=$(y_of "Done")
"$here/drag.sh" 336 "$y" 336 "$t" "$out/$side-$theme-2-over-closed-done.png" 0.8 0; up
# 3: a Done row dragged deep into a long Backlog whose name is scrolled off.
open; tap "Done"; tap "Backlog"
for _ in 1 2 3; do "${adb[@]}" shell input swipe 540 1900 540 500 150; sleep 0.8; done
sleep 1
y=$(y_of "Recover interrupted model calls")
"$here/drag.sh" 336 "$y" 336 $((y - 1000)) "$out/$side-$theme-3-deep-backlog.png" 0.8 0; up
