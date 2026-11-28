#!/bin/bash
# usage: capture.sh before|after outdir
set -e
A="adb -H 127.0.0.1 -P 5037 -s emulator-5554"
$A get-state
$A install -r "$HOME/qwl-build/$1.apk" | tail -1
$A shell am force-stop work.beeline.proof.quietlines
$A shell am start -n work.beeline.proof.quietlines/app.usebeeline.MainActivity >/dev/null
sleep 6
$A exec-out screencap -p > "$2/$1-android-bone.png"
$A shell uiautomator dump /sdcard/qwl.xml >/dev/null; $A exec-out cat /sdcard/qwl.xml > "/tmp/qwl-$1-bone.xml"
sleep 8
sleep 4
$A exec-out screencap -p > "$2/$1-android-obsidian.png"
$A shell uiautomator dump /sdcard/qwl.xml >/dev/null; $A exec-out cat /sdcard/qwl.xml > "/tmp/qwl-$1-obsidian.xml"
for t in bone obsidian; do
  for s in "· Obsidian" "· Bone" "started workflow" "picked start_all" "handed off done" "Start both of today" "went to failed"; do
    grep -q "$s" "/tmp/qwl-$1-$t.xml" && echo "$1 $t: shows '$s'" || echo "$1 $t: no '$s'"
  done
done
