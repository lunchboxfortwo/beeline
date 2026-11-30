#!/usr/bin/env python3
"""Android header capture against a local server (see live-android.sh).

usage: capture-android.py <adb host:port> <serial> <package> <review secret> <light|dark> <out dir>

Signs in through beeline://review/<secret>, opens the 200-chat Workspace and
records the screen through each step. Every recorded frame is searched for the
first chat row (a crop of it taken at rest). A frame overlaps when that row is
visible with its top above the header's bottom: the resting header, or the open
search header while its filter chips are on screen. A step jumps when the row,
once at its final x, is ever drawn at another y.
Each adb call times out after 60 s. The night mode setting is restored on exit.
"""
import json, os, re, subprocess, sys, time
import xml.etree.ElementTree as ET
import cv2

hostport, serial, package, secret, scheme, out = sys.argv[1:7]
host, port = hostport.rsplit(':', 1)
ADB = ['/home/lunchbox/android-sdk/platform-tools/adb', '-H', host, '-P', port, '-s', serial]
os.makedirs(out, exist_ok=True)


def adb(*args, check=True, binary=False):
    result = subprocess.run(ADB + list(args), capture_output=True, timeout=60)
    if check and result.returncode != 0:
        raise RuntimeError(f'adb {args}: {result.stderr.decode(errors="replace")}')
    return result.stdout if binary else result.stdout.decode(errors='replace')


def dump():
    for _ in range(5):
        adb('shell', 'uiautomator', 'dump', '/sdcard/hdr-ui.xml', check=False)
        raw = adb('exec-out', 'cat', '/sdcard/hdr-ui.xml', check=False)
        if raw.strip().startswith('<?xml'):
            return ET.fromstring(raw)
        time.sleep(1)
    raise RuntimeError('uiautomator dump failed')


def bounds(node):
    x1, y1, x2, y2 = map(int, re.findall(r'\d+', node.get('bounds')))
    return x1, y1, x2, y2


def find(test, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        nodes = list(dump().iter('node'))
        for node in nodes:
            if test(node):
                return bounds(node)
        # A system permission prompt over the app: decline it.
        for node in nodes:
            if node.get('package') == 'com.google.android.permissioncontroller' and node.get('text') in ("Don\u2019t allow", "Don't allow", 'Deny'):
                tap(bounds(node))
        time.sleep(1)
    raise RuntimeError('node not found')


by_id = lambda rid: (lambda node: node.get('resource-id') == rid)
by_desc = lambda desc: (lambda node: node.get('content-desc') == desc)
ROW = re.compile(r'^room-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')


def tap(box):
    x1, y1, x2, y2 = box
    adb('shell', 'input', 'tap', str((x1 + x2) // 2), str((y1 + y2) // 2))


def screenshot(path):
    with open(path, 'wb') as f:
        f.write(adb('exec-out', 'screencap', '-p', binary=True))
    return cv2.imread(path)


def first_row(timeout=30):
    end = time.time() + timeout
    while True:
        rows = [bounds(n) for n in dump().iter('node') if ROW.match(n.get('resource-id') or '')]
        if rows or time.time() > end:
            return min(rows, key=lambda b: b[1])
        time.sleep(1)


night = adb('shell', 'cmd', 'uimode', 'night').strip()
try:
    adb('shell', 'cmd', 'uimode', 'night', 'yes' if scheme == 'dark' else 'no')
    adb('reverse', 'tcp:9180', 'tcp:9180')
    adb('shell', 'am', 'force-stop', package)
    adb('shell', 'pm', 'clear', package)
    # No permission prompt over the app during the capture.
    adb('shell', 'pm', 'grant', package, 'android.permission.POST_NOTIFICATIONS', check=False)
    adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', f'beeline://review/{secret}', package)
    tap(find(by_id('workspace-switcher'), 120))
    tap(find(by_desc('Latency Rig 200')))
    find(lambda n: (n.get('text') or '').endswith('Rig room 001'), 60)
    time.sleep(3)

    header = find(by_id('shared-tab-header'))
    rest_bottom = header[3]
    row = first_row()
    rest = screenshot(f'{out}/0-chats.png')
    x1, y1, x2, y2 = row
    template = rest[y1:y2, x1:x1 + (x2 - x1) * 2 // 5]
    cv2.imwrite(f'{out}/row-template.png', template)

    # The open search header's chip row and bottom, read once.
    tap(find(by_id('room-search-open')))
    time.sleep(1.5)
    search_bottom = find(by_id('shared-tab-header'))[3]
    cx1, cy1, cx2, cy2 = find(by_id('room-filter-unread'))
    chips = screenshot(f'{out}/search-reference.png')[cy1:cy2, cx1:cx2]
    tap(find(by_id('room-search-close')))
    time.sleep(1.5)

    def record(name, action, seconds=6):
        remote = f'/sdcard/hdr-{name}.mp4'
        rec = subprocess.Popen(ADB + ['shell', 'screenrecord', '--bit-rate', '24000000', '--time-limit', str(seconds), remote])
        time.sleep(1.0)
        action()
        rec.wait(timeout=seconds + 30)
        local = f'{out}/{name}.mp4'
        with open(local, 'wb') as f:
            f.write(adb('exec-out', 'cat', remote, binary=True))
        adb('shell', 'rm', remote, check=False)
        frames = f'{out}/{name}-frames'
        os.makedirs(frames, exist_ok=True)
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-y', '-i', local, '-vsync', '0', f'{frames}/%04d.png'], check=True, timeout=300)
        states = []
        for index, file in enumerate(sorted(os.listdir(frames))):
            frame = cv2.imread(f'{frames}/{file}')
            score, (rx, ry) = cv2.minMaxLoc(cv2.matchTemplate(frame, template, cv2.TM_CCOEFF_NORMED))[1:4:2]
            cscore = cv2.minMaxLoc(cv2.matchTemplate(frame[:search_bottom + 20], chips, cv2.TM_CCOEFF_NORMED))[1]
            searching = cscore > 0.8
            bottom = search_bottom if searching else rest_bottom
            visible = score > 0.75
            states.append({'frame': index, 'row': [rx, ry] if visible else None, 'score': round(score, 3),
                           'search': searching, 'headerBottom': bottom, 'overlap': visible and ry < bottom})
        seen = [s for s in states if s['row']]
        final = seen[-1]['row'] if seen else None
        at_final_x = [s['row'][1] for s in seen if final and abs(s['row'][0] - final[0]) <= 3]
        result = {'name': name, 'frames': len(states), 'overlapFrames': sum(s['overlap'] for s in states),
                  'rowYs': sorted(set(at_final_x)), 'jumped': len(set(at_final_x)) > 1, 'states': states}
        print(name, 'frames', result['frames'], 'overlap', result['overlapFrames'], 'rowYs', result['rowYs'], flush=True)
        return result

    results = []
    results.append(record('1-search-open', (lambda box=find(by_id('room-search-open')): tap(box))))
    results.append(record('2-search-close', (lambda box=find(by_id('room-search-close')): tap(box))))
    results.append(record('3-team', (lambda box=find(by_id('tab-people')): tap(box))))
    results.append(record('4-chats', (lambda box=find(by_id('tab-chats')): tap(box))))
    results.append(record('5-scroll-under-header', lambda: adb('shell', 'input', 'swipe', '540', '1600', '540', '900', '400')))
    time.sleep(1)
    screenshot(f'{out}/5-scrolled.png')
    results.append(record('6-scroll-top', lambda: adb('shell', 'input', 'swipe', '540', '700', '540', '2000', '150')))
    time.sleep(1)
    for name, back in [('back-key', lambda: adb('shell', 'input', 'keyevent', '4')),
                       ('back-button', (lambda box=find(by_id('chat-back')): tap(box))),
                       ('back-swipe', lambda: adb('shell', 'input', 'swipe', '2', '1200', '760', '1200', '250'))]:
        tap(first_row())
        find(by_id('chat-back'), 30)
        time.sleep(1.5)
        if name == 'back-button':
            box = find(by_id('chat-back'))
            results.append(record(f'7-{name}', lambda box=box: tap(box)))
        else:
            results.append(record(f'7-{name}', back))
        time.sleep(1)
        # Make sure each back-out ends on Chats before the next.
        find(by_id('workspace-switcher'), 20)
    with open(f'{out}/results.json', 'w') as f:
        json.dump({'restHeaderBottom': rest_bottom, 'searchHeaderBottom': search_bottom, 'firstRow': row, 'steps': results}, f, indent=1)
finally:
    mode = 'yes' if 'yes' in night else 'no' if 'no' in night else 'auto'
    adb('shell', 'cmd', 'uimode', 'night', mode, check=False)
