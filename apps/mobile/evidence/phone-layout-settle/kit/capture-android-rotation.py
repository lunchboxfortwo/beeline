"""Android TalkDock rotation check for the phone layout settle proof.

usage: python3 capture-android-rotation.py <adb host:port> <serial> <out dir>
Opens the compact TalkDock in the installed fixture (app.usebeeline.settleprf),
sends one message, types a multiline draft, then turns the screen to landscape
and back. Each state saves a screenshot and the composer field and transcript
bounds. The emulator's own rotation settings are restored at the end.
Each adb call times out after 60 s.
"""
import json, re, subprocess, sys, time, pathlib
hostport, serial, out = sys.argv[1:4]
out = pathlib.Path(out); out.mkdir(parents=True, exist_ok=True)
host, port = hostport.split(':')
ADB = ['/home/lunchbox/android-sdk/platform-tools/adb', '-H', host, '-P', port, '-s', serial]
PKG = 'app.usebeeline.settleprf'

def adb(*args):
    return subprocess.run([*ADB, *args], check=True, stdout=subprocess.PIPE, timeout=60).stdout
def nodes():
    adb('shell', 'uiautomator', 'dump', '/sdcard/settle-ui.xml')
    xml = adb('shell', 'cat', '/sdcard/settle-ui.xml').decode()
    return [dict(re.findall(r'([\w-]+)="([^"]*)"', n)) for n in re.findall(r'<node ([^>]*)>', xml)]
def box(n):
    return list(map(int, re.findall(r'\d+', n['bounds'])))
def tap(x, y):
    adb('shell', 'input', 'tap', str(x), str(y))
def state(name):
    time.sleep(3.5)
    (out / f'{name}.png').write_bytes(adb('exec-out', 'screencap', '-p'))
    all_nodes = nodes()
    field = next((box(n) for n in all_nodes if n.get('class') == 'android.widget.EditText'), None)
    heading = next((box(n) for n in all_nodes if n.get('text', '').startswith('Recent conversation')), None)
    texts = [box(n) for n in all_nodes if n.get('text') and box(n)[1] >= (heading or [0, 0])[1]
             and field and box(n)[3] <= field[1]]
    transcript_bottom = max((b[3] for b in texts), default=None)
    size = adb('shell', 'wm', 'size').decode().split()[-1]
    return {'name': name, 'screen': size, 'field': field, 'transcriptHeading': heading,
            'transcriptBottom': transcript_bottom,
            'gapToField': field[1] - transcript_bottom if field and transcript_bottom else None}

get = lambda key: adb('shell', 'settings', 'get', 'system', key).decode().strip()
saved = {'accelerometer_rotation': get('accelerometer_rotation'), 'user_rotation': get('user_rotation')}
def rotate(value):
    adb('shell', 'settings', 'put', 'system', 'accelerometer_rotation', '0')
    adb('shell', 'settings', 'put', 'system', 'user_rotation', str(value))
results = []
try:
    rotate(0)
    adb('shell', 'am', 'force-stop', PKG)
    adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', 'beeline:///buzz/talk', PKG)
    time.sleep(3)
    # The closed Talk glyph is the smallest box at the bottom right.
    glyph = min((box(n) for n in nodes() if box(n)[0] > 800 and box(n)[1] > 1800 and box(n)[2] - box(n)[0] < 200),
                key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
    tap((glyph[0] + glyph[2]) // 2, (glyph[1] + glyph[3]) // 2); time.sleep(1)
    y = (glyph[1] + glyph[3]) // 2
    tap(480, y); time.sleep(1)
    adb('shell', 'input', 'text', 'Find%sthe%sannual%sprice'); time.sleep(0.5)
    adb('shell', 'input', 'keyevent', '4'); time.sleep(1)
    tap(990, y); time.sleep(2)
    tap(480, y); time.sleep(1)
    adb('shell', 'input', 'text', 'Compare%sit%swith%sthe%smonthly%splan%sthen%slist%swhat%schanges%sfor%sa%steam%sof%sfive')
    results.append(state('rotate-1-portrait-keyboard'))
    rotate(1); results.append(state('rotate-2-landscape-keyboard'))
    adb('shell', 'input', 'keyevent', '4'); results.append(state('rotate-3-landscape'))
    rotate(0); results.append(state('rotate-4-portrait'))
    field = next(n for n in nodes() if n.get('class') == 'android.widget.EditText')
    b = box(field); tap((b[0] + b[2]) // 2, (b[1] + b[3]) // 2); results.append(state('rotate-5-portrait-keyboard'))
    adb('shell', 'input', 'keyevent', '4')
finally:
    for key, value in saved.items():
        adb('shell', 'settings', 'put', 'system', key, value)
(out / 'rotation.json').write_text(json.dumps(results, indent=2))
print(json.dumps([{k: r[k] for k in ('name', 'field', 'transcriptBottom', 'gapToField')} for r in results]))
