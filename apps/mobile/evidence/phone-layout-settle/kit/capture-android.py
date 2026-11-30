"""Android capture for the phone layout settle proof.

usage: python3 capture-android.py <adb host:port> <serial> <out dir>
Drives the installed fixture (app.usebeeline.settleprf), saves screenshots and a
screen recording per scene, and keeps the fixture's SETTLE layout lines: each is
one layout of a watched region, so a region that settles logs a second line
with a different position or size.
"""
import json, re, subprocess, sys, time, pathlib
hostport, serial, out = sys.argv[1:4]
out = pathlib.Path(out); out.mkdir(parents=True, exist_ok=True)
host, port = hostport.split(':')
ADB = ['/home/lunchbox/android-sdk/platform-tools/adb', '-H', host, '-P', port, '-s', serial]
PKG = 'app.usebeeline.settleprf'

def adb(*args, **kw):
    return subprocess.run([*ADB, *args], check=True, stdout=subprocess.PIPE, **kw).stdout
def shot(name):
    (out / f'{name}.png').write_bytes(adb('exec-out', 'screencap', '-p'))
def nodes():
    adb('shell', 'uiautomator', 'dump', '/sdcard/settle-ui.xml')
    xml = adb('shell', 'cat', '/sdcard/settle-ui.xml').decode()
    return [dict(re.findall(r'([\w-]+)="([^"]*)"', n)) for n in re.findall(r'<node ([^>]*)>', xml)]
def tap(label, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        for n in nodes():
            if label in (n.get('content-desc'), n.get('text')):
                x1, y1, x2, y2 = map(int, re.findall(r'\d+', n['bounds']))
                adb('shell', 'input', 'tap', str((x1 + x2) // 2), str((y1 + y2) // 2)); return
        time.sleep(0.5)
    raise SystemExit(f'not found: {label}')
def tap_send():
    # The send arrow ends the open pill, level with the collapse glyph.
    adb('shell', 'input', 'tap', '990', str(glyph_y[-1]))
def tap_corner_glyph():
    # The closed Talk glyph is the small square at the bottom right; Android's
    # dump does not name it.
    boxes = [tuple(map(int, re.findall(r'\d+', n['bounds']))) for n in nodes()]
    boxes = [b for b in boxes if b[0] > 800 and b[1] > 1800 and b[2] - b[0] < 200]
    if not boxes: raise SystemExit('Talk glyph not found')
    x1, y1, x2, y2 = min(boxes, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
    adb('shell', 'input', 'tap', str((x1 + x2) // 2), str((y1 + y2) // 2))
    return (y1 + y2) // 2
glyph_y = []
def tap_field():
    # Open, the field fills the pill to the right of the collapse glyph.
    adb('shell', 'input', 'tap', '480', str(glyph_y[-1]))
def settle_lines():
    log = adb('logcat', '-d', '-s', 'ReactNativeJS:I').decode()
    return [json.loads(m) for m in re.findall(r'SETTLE (\{.*\})', log)]
def scene(name, path, steps):
    adb('shell', 'am', 'force-stop', PKG); adb('logcat', '-c')
    record = subprocess.Popen([*ADB, 'shell', 'screenrecord', '--bit-rate', '8000000', f'/sdcard/settle-{name}.mp4'])
    time.sleep(1)
    adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', f'beeline://{path}', PKG)
    time.sleep(3)
    marks = []
    for step in steps:
        before = len(settle_lines()); step(); time.sleep(1.5)
        marks.append(before)
    record.terminate(); time.sleep(1.5); subprocess.run([*ADB, 'shell', 'pkill', '-INT', 'screenrecord']); time.sleep(1)
    adb('pull', f'/sdcard/settle-{name}.mp4', str(out / f'{name}.mp4'))
    return {'lines': settle_lines(), 'stepStarts': marks}

results = {}
results['tabs'] = scene('tabs', '/beeline/channels', [
    lambda: shot('tabs-1-launch'),
    lambda: (tap('Search'), time.sleep(1), shot('tabs-2-chats-search')),
    lambda: (tap('Team'), time.sleep(0.8), shot('tabs-3-team')),
    lambda: (tap('Chats'), time.sleep(0.8), shot('tabs-4-chats-collapsed')),
    lambda: (tap('Tasks'), time.sleep(0.8), shot('tabs-5-tasks')),
])
results['artifact'] = scene('artifact', '/buzz/artifact', [
    lambda: shot('artifact-2-failed'),
])
results['repo'] = scene('repo', '/buzz/repo', [
    lambda: (tap('Repository'), time.sleep(0.8), tap('Create'), time.sleep(0.8), shot('repo-1-create')),
    lambda: (tap('Owner settle-proof, change'), time.sleep(0.8), shot('repo-2-owner-menu')),
])
results['talk'] = scene('talk', '/buzz/talk', [
    lambda: shot('talk-1-closed'),
    lambda: (glyph_y.append(tap_corner_glyph()), time.sleep(0.8), shot('talk-2-open')),
    lambda: (tap_field(), time.sleep(1.2), shot('talk-3-keyboard')),
    lambda: (adb('shell', 'input', 'text', 'Find%sthe%sannual%sprice'), time.sleep(0.5), adb('shell', 'input', 'keyevent', '4'), time.sleep(1), tap_send(), time.sleep(1.5), shot('talk-4-sent'), tap_field(), time.sleep(1.2)),
    lambda: (adb('shell', 'input', 'text', 'Compare%sit%swith%sthe%smonthly%splan%sthen%slist%swhat%schanges%sfor%sa%steam%sof%sfive%sover%sa%syear'), time.sleep(1), shot('talk-5-multiline')),
])
(out / 'results.json').write_text(json.dumps(results, indent=2))

def distinct(lines, name):
    return [(l['y'], l['height']) for l in lines if l['name'] == name]
summary = {
    'launch Chats page layouts': distinct(results['tabs']['lines'][:results['tabs']['stepStarts'][1]], 'page-Chats'),
    'Team page layouts after search': distinct(results['tabs']['lines'], 'page-Team'),
    'Chats page layouts': distinct(results['tabs']['lines'], 'page-Chats'),
    'card layouts': distinct(results['artifact']['lines'], 'card'),
    'after-card layouts': distinct(results['artifact']['lines'], 'after-card'),
    'repo sheet row layouts': distinct(results['repo']['lines'], 'sheet-row'),
}
print(json.dumps(summary))
