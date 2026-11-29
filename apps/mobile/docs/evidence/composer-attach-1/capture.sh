#!/bin/bash
# usage: capture.sh <main|pr> <outdir>
# Launches the proof app on one side, taps the real send button, and captures
# the composer before the tap, 0.8 s after it (upload still running), and
# after the 6 s upload. Prints the composer field text in each frame.
set -e
A="adb -H 127.0.0.1 -P 5037 -s emulator-5554"
APP=work.beeline.proof.composerattach
side=$1; out=$2
$A get-state
$A shell am force-stop $APP
$A shell am start -a android.intent.action.VIEW -d "beeline://proof?side=$side" $APP >/dev/null
sleep 6
dump() {
  $A shell uiautomator dump /sdcard/ca1.xml >/dev/null
  $A exec-out cat /sdcard/ca1.xml > "/tmp/ca1-$side-$1.xml"
  field=$(python3 -I -c "
import re,sys
x=open(sys.argv[1]).read()
m=re.search(r'<node [^>]*resource-id=\"chat-input\"[^>]*>', x)
t=re.search(r' text=\"([^\"]*)\"', m.group(0)).group(1) if m else '(no field)'
chips='chat-attachment-row' in x
loading='Loading' in x
print(f'field=\"{t}\" composer-chips={chips} loading-row={loading}')
" "/tmp/ca1-$side-$1.xml")
  echo "$side $1: $field"
}
$A exec-out screencap -p > "$out/android-bone-$side-1-ready.png"; dump 1-ready
bounds=$(grep -o 'resource-id="chat-send"[^>]*bounds="[^"]*"' "/tmp/ca1-$side-1-ready.xml" | grep -o 'bounds="[^"]*"' | grep -o '[0-9]\+' | tr '\n' ' ')
read -r x1 y1 x2 y2 <<< "$bounds"
$A shell input tap $(( (x1 + x2) / 2 )) $(( (y1 + y2) / 2 ))
sleep 0.8
$A exec-out screencap -p > "$out/android-bone-$side-2-sending.png"; dump 2-sending
sleep 7
$A exec-out screencap -p > "$out/android-bone-$side-3-sent.png"; dump 3-sent
