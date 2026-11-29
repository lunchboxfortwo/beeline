#!/bin/bash
# usage: ui.sh "<text>" -> prints "x y", the center of the first view whose text
# or content description contains <text>, read from a UIAutomator dump.
adb=(adb -H 127.0.0.1 -P 5037 -s emulator-5554)
"${adb[@]}" shell uiautomator dump /sdcard/tdnd.xml >/dev/null 2>&1
"${adb[@]}" exec-out cat /sdcard/tdnd.xml > /tmp/tdnd.xml
python3 -I - "$1" <<'PY'
import re, sys
xml = open('/tmp/tdnd.xml').read()
for match in re.finditer(r'<node [^>]*>', xml):
    node = match.group(0)
    text = re.search(r' text="([^"]*)"', node).group(1)
    desc = re.search(r'content-desc="([^"]*)"', node).group(1)
    if sys.argv[1] in text or sys.argv[1] in desc:
        b = list(map(int, re.findall(r'\d+', re.search(r'bounds="([^"]*)"', node).group(1))))
        print((b[0] + b[2]) // 2, (b[1] + b[3]) // 2)
        break
PY
