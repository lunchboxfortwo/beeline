#!/bin/bash
# usage: drag.sh x0 y0 x1 y1 shot.png [hold_s] [release:1|0]
# Presses at (x0,y0), holds, moves in 8 steps to (x1,y1), screenshots mid-drag,
# then releases unless release is 0.
adb=(adb -H 127.0.0.1 -P 5037 -s emulator-5554)
x0=$1 y0=$2 x1=$3 y1=$4 shot=$5 hold=${6:-0.7} rel=${7:-1}
cmd="input motionevent DOWN $x0 $y0; sleep $hold;"
for step in 1 2 3 4 5 6 7 8; do
  cmd="$cmd input motionevent MOVE $(( x0 + (x1 - x0) * step / 8 )) $(( y0 + (y1 - y0) * step / 8 ));"
done
"${adb[@]}" shell "$cmd"
sleep 0.6
"${adb[@]}" exec-out screencap -p > "$shot"
if [ "$rel" = 1 ]; then "${adb[@]}" shell input motionevent UP "$x1" "$y1"; fi
