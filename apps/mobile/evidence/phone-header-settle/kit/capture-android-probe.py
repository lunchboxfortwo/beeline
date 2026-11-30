#!/usr/bin/env python3
"""Android per-frame header proof from an instrumented build.

usage: capture-android-probe.py <adb host:port> <serial> <package> <scheme> <review secret> <light|dark> <out dir>

The build carries kit/probe (never committed). On every animation frame it
measures, in window coordinates, the shell's header overlay (h), the tab root's
reserved header space (s), the first chat row (r) and whether that space holds
the page's copy of the header (c). It logs a HDRPROBE line when any of them
changes. This script marks each step in logcat (tag HDRSTEP), drives the app
through uiautomator and adb input, and reads the log back.

A frame overlaps when the first row's top is above the bottom of the header
being shown (the overlay, else the page's copy) while the list is at rest.
During a back-out step, a frame is bare when neither header is shown while
the Chats page is mounted (it may still be under the chat on that frame). A step jumps when the row's top changes after the overlay is back.
The build uses its own URL scheme, so its sign-in link cannot open in another
Beeline build on a shared emulator. Each adb call times out after 60 s.
"""
import json, os, re, subprocess, sys, time
import xml.etree.ElementTree as ET

hostport, serial, package, scheme_name, secret, theme, out = sys.argv[1:8]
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
            return list(ET.fromstring(raw).iter('node'))
        time.sleep(1)
    raise RuntimeError('uiautomator dump failed')


def bounds(node):
    return tuple(map(int, re.findall(r'\d+', node.get('bounds'))))


def tap(box):
    adb('shell', 'input', 'tap', str((box[0] + box[2]) // 2), str((box[1] + box[3]) // 2))


def find(test, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        nodes = dump()
        for node in nodes:
            if test(node):
                return bounds(node)
        for node in nodes:
            if node.get('package') == 'com.google.android.permissioncontroller' and node.get('text') in ('Don’t allow', "Don't allow", 'Deny'):
                tap(bounds(node))
        time.sleep(1)
    with open(f'{out}/not-found.png', 'wb') as f:
        f.write(adb('exec-out', 'screencap', '-p', binary=True))
    raise RuntimeError('node not found')


by_id = lambda rid: (lambda node: node.get('resource-id') == rid)


def mark(name):
    adb('shell', 'log', '-t', 'HDRSTEP', name)


def screenshot(name):
    with open(f'{out}/{name}.png', 'wb') as f:
        f.write(adb('exec-out', 'screencap', '-p', binary=True))


night = adb('shell', 'cmd', 'uimode', 'night').strip()
try:
    adb('shell', 'cmd', 'uimode', 'night', 'yes' if theme == 'dark' else 'no')
    adb('reverse', 'tcp:9180', 'tcp:9180')
    adb('shell', 'am', 'force-stop', package)
    adb('shell', 'pm', 'clear', package)
    adb('shell', 'pm', 'grant', package, 'android.permission.POST_NOTIFICATIONS', check=False)
    adb('logcat', '-c')
    mark('0-deep-link-launch')
    # Cold deep-link launch. If the review page reports a failure, go back to
    # sign in and open the same link once more on the running app.
    adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', f'{scheme_name}://review/{secret}', package)
    find(lambda n: n.get('resource-id') == 'workspace-switcher' or n.get('text') == 'Return to sign in', 120)
    cold_launch = not any(n.get('text') == 'Return to sign in' for n in dump())
    if not cold_launch:
        print('cold review link failed; opening it again warm', flush=True)
        tap(find(lambda n: n.get('text') == 'Return to sign in'))
        time.sleep(2)
        adb('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', f'{scheme_name}://review/{secret}', package)
    tap(find(by_id('workspace-switcher')))
    screenshot('0-launched')
    mark('setup-switch-workspace')
    tap(find(lambda n: n.get('content-desc') == 'Latency Rig 200'))
    find(lambda n: (n.get('text') or '').endswith('Rig room 001'), 60)
    time.sleep(3)
    screenshot('1-chats')
    chunks_setup = adb('logcat', '-d', '-v', 'raw', '-s', 'HDRSTEP:I', 'ReactNativeJS:I')
    adb('logcat', '-c')

    chunks = [chunks_setup]

    def drain():
        # Read and clear the log after every step, so the ring buffer never wraps.
        chunks.append(adb('logcat', '-d', '-v', 'raw', '-s', 'HDRSTEP:I', 'ReactNativeJS:I'))
        adb('logcat', '-c')

    def step(name, action, wait=2.5):
        mark(name)
        action()
        time.sleep(wait)
        drain()

    # After setup the steps tap fixed places (1080x2400, 420 dpi) instead of
    # reading the screen: uiautomator cannot run beside another UI automation
    # client, and a Room with a running turn never goes idle for it.
    at = {'room-search-open': (876, 204), 'room-search-close': (992, 214), 'tab-chats': (134, 2244),
          'tab-tags': (404, 2244), 'tab-people': (674, 2244), 'tab-settings': (944, 2244)}
    for name, target in [('1-search-open', 'room-search-open'), ('2-search-close', 'room-search-close'),
                         ('3-search-reopen', 'room-search-open'), ('4-team-from-search', 'tab-people'),
                         ('5-chats', 'tab-chats'), ('6-tasks', 'tab-tags'), ('7-settings', 'tab-settings'),
                         ('8-chats', 'tab-chats')]:
        x, y = at[target]
        step(name, lambda x=x, y=y: tap((x, y, x, y)))
        if name == '1-search-open':
            screenshot('2-search-open')
    step('9-scroll-under-header', lambda: adb('shell', 'input', 'swipe', '540', '1600', '540', '1000', '400'), 1.5)
    screenshot('3-scrolled')
    step('10-scroll-top', lambda: adb('shell', 'input', 'swipe', '540', '700', '540', '2100', '200'), 3)
    backs = [('back-key', lambda: adb('shell', 'input', 'keyevent', '4')),
             ('back-button', lambda: tap((90, 244, 90, 244))),
             ('back-swipe', lambda: adb('shell', 'input', 'swipe', '2', '1200', '800', '1200', '300'))]
    for index, (name, back) in enumerate(backs):
        # The first row, Rig room 001, under the resting header.
        step(f'{11 + 2 * index}-open-chat', lambda: tap((500, 400, 500, 400)), 3)
        step(f'{12 + 2 * index}-{name}', back, 3)
        screenshot(f'4-after-{name}')
    mark('end')
    drain()
    log = ''.join(chunks)
finally:
    mode = 'yes' if 'yes' in night else 'no' if 'no' in night else 'auto'
    adb('shell', 'cmd', 'uimode', 'night', mode, check=False)

with open(f'{out}/logcat.txt', 'w') as f:
    f.write(log)
steps, current = [], None
for line in log.splitlines():
    line = line.strip()
    if 'HDRPROBE ' in line:
        if current is not None:
            current['states'].append(json.loads(line[line.index('{'):line.rindex('}') + 1]))
    elif line and not line.startswith('-') and re.match(r'^[\w-]+$', line):
        current = {'name': line, 'states': []}
        steps.append(current)


def bottom(state):
    if state['h']:
        return state['h'][1] + state['h'][3]
    if state.get('c') and state['s']:
        return state['s'][1] + state['s'][3]
    return None


results = []
previous = None
for item in steps:
    states = item['states']
    # Frames are numbered by the probe; a state lasts until the next one.
    span = lambda i: (states[i + 1]['f'] if i + 1 < len(states) else states[i]['f'] + 1) - states[i]['f']
    scroll = 'scroll' in item['name']
    back_step = '-back-' in item['name']
    overlap = bare = 0
    for i, state in enumerate(states):
        b = bottom(state)
        if state['r'] and b is not None and not scroll and state['r'][1] < b:
            overlap += span(i)
        if back_step and not state['h'] and not state.get('c') and state['s'] and state['r']:
            bare += span(i)
    landed = [s['r'][1] for s in states if s['h'] and s['r']]
    results.append({'name': item['name'], 'frames': (states[-1]['f'] - states[0]['f'] + 1) if states else 0,
                    'overlapFrames': overlap, 'bareFrames': bare,
                    'rowTopsAfterOverlay': sorted(set(landed)), 'jumped': len(set(landed)) > 1 and not scroll,
                    'states': states})
with open(f'{out}/results.json', 'w') as f:
    json.dump({'coldDeepLinkLaunch': cold_launch, 'steps': results}, f, indent=1)
print(theme, 'cold deep-link launch reached Chats:', cold_launch, flush=True)
for r in results:
    print(theme, r['name'], 'frames', r['frames'], 'overlap', r['overlapFrames'], 'bare', r['bareFrames'],
          'rowTops', r['rowTopsAfterOverlay'], 'jumped', r['jumped'], flush=True)
