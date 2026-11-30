#!/bin/bash
# usage: capture.sh before|after shotsdir — the shared emulator's foreground changes
# under other sessions, so keep only a frame taken while this app stayed on top.
A="adb -H 127.0.0.1 -P 5037 -s emulator-5554"
P=work.beeline.proof.workingline
top() { $A shell dumpsys activity activities | grep -m1 topResumedActivity; }
for try in $(seq 1 15); do
  $A shell am force-stop $P; $A shell am start -n $P/app.usebeeline.MainActivity >/dev/null 2>&1
  sleep 6
  t1=$(top); $A exec-out screencap -p > "$2/$1-android-bone.png"; t2=$(top)
  if [[ $t1 == *$P* && $t2 == *$P* ]]; then echo "captured on try $try"; exit 0; fi
  echo "try $try: ${t1##* u0 } / ${t2##* u0 }"
done
exit 1
