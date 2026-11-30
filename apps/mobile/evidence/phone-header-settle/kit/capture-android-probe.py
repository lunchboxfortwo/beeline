#!/usr/bin/env python3
"""Android per-frame header proof from an instrumented build.

usage: capture-android-probe.py <adb host:port> <serial> <package> <scheme> <review secret> <light|dark> <out dir>

The build carries kit/probe (never committed). On every animation frame it
measures, in window coordinates (dp), the shell's header overlay (h), the tab
root's reserved header space (s), the first chat row (r) and whether that space
holds the page's copy of the header (c), and logs a HDRPROBE line when any of
them changes. The build also paints a magenta band under the header overlay.

This script marks each step in logcat (tag HDRSTEP), drives the app with adb
input, and takes a screenshot after each step. Per step it reports:
- verified: the step's final probe state is the screen the action should reach
  (for example, Search open means a taller header; a back-out means the overlay
  is back at its resting height with the first row at its resting top). A step
  that logged no new state cannot pass, so an action that did nothing is caught.
- overlapFrames: frames where the first row's top is above the bottom of the
  header being shown (the overlay, else the page's copy), list at rest.
- bareFrames (back-outs): frames with neither header shown while the Chats
  page is mounted (it may still be under the chat on that frame).
- jumped (not Search or scroll steps, where the list is meant to move): the
  row's top changed after the overlay came back.
- magentaPixels: magenta pixels inside the header in the step's screenshot;
  any means the header is not opaque.
The build uses its own URL scheme, so its sign-in link cannot open in another
Beeline build on a shared emulator. Each adb call times out after 60 s.
Exits non-zero if any step is unverified.
"""
import hashlib, json, os, re, subprocess, sys, time
import xml.etree.ElementTree as ET
import cv2
import numpy as np

# `--analyze <light|dark> <out dir>` reruns the analysis on a saved run.
ANALYZE = sys.argv[1] == '--analyze'
if ANALYZE:
    theme, out = sys.argv[2:4]
    hostport = '127.0.0.1:0'
else:
    hostport, serial, package, scheme_name, secret, theme, out = sys.argv[1:8]
host, port = hostport.rsplit(':', 1)
ADB = [] if ANALYZE else ['/home/lunchbox/android-sdk/platform-tools/adb', '-H', host, '-P', port, '-s', serial]
os.makedirs(out, exist_ok=True)
# Brass canvases (packages/design-tokens: Bone light, Obsidian dark).
BRASS_CANVAS = {'light': '#F3EEE4', 'dark': '#14091A'}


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


if not ANALYZE:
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
        # Brass (Bone in light, Obsidian in dark): Settings, the Brass colour
        # set, back to Chats. Then the header's canvas must be Brass's before
        # any frame is collected.
        tap((944, 2244, 944, 2244))
        # Scroll until the Brass radio sits fully above the tab bar.
        for _ in range(8):
            radio = [bounds(n) for n in dump() if n.get('resource-id') == 'palette-brass']
            if radio and radio[0][3] > radio[0][1] and radio[0][3] < 2000:
                break
            adb('shell', 'input', 'swipe', '540', '1500', '540', '1000', '600')
            time.sleep(1)
        nodes = [n for n in dump() if 'palette-brass' in (n.get('resource-id') or '') or (n.get('text') or '') == 'Brass']
        with open(f'{out}/palette-nodes.txt', 'w') as f:
            f.write('\n'.join(f"{n.get('class')} {n.get('resource-id')} {n.get('text')!r} {n.get('bounds')} clickable={n.get('clickable')}" for n in nodes))
        tap(find(by_id('palette-brass')))
        time.sleep(1.5)
        screenshot('0-settings-brass')
        tap((134, 2244, 134, 2244))
        find(lambda n: (n.get('text') or '').endswith('Rig room 001'), 30)
        time.sleep(3)
        screenshot('1-chats')
        # An empty point of the header row, between the title and Search.
        b, g, r_ = cv2.imread(f'{out}/1-chats.png')[204, 640].tolist()
        canvas = f'#{r_:02X}{g:02X}{b:02X}'
        want = BRASS_CANVAS[theme]
        print(theme, 'header canvas', canvas, 'expected', want, flush=True)
        if canvas != want:
            raise RuntimeError(f'header canvas {canvas} is not Brass {want}; not collecting frames')
        chunks_setup = adb('logcat', '-d', '-v', 'raw', '-s', 'HDRSTEP:I', 'ReactNativeJS:I')
        adb('logcat', '-c')

        chunks = [chunks_setup]

        def drain():
            # Read and clear the log after every step, so the ring buffer never wraps.
            chunks.append(adb('logcat', '-d', '-v', 'raw', '-s', 'HDRSTEP:I', 'ReactNativeJS:I'))
            adb('logcat', '-c')

        os.makedirs(f'{out}/steps', exist_ok=True)

        def step(name, action, wait=2.5):
            mark(name)
            action()
            time.sleep(wait)
            drain()
            screenshot(f'steps/{name}')

        # After setup the steps tap fixed places (1080x2400, 420 dpi) instead of
        # reading the screen: uiautomator cannot run beside another UI automation
        # client, and a Room with a running turn never goes idle for it.
        at = {'room-search-open': (876, 204), 'room-search-close': (992, 214), 'tab-chats': (134, 2244),
              'tab-tags': (404, 2244), 'tab-people': (674, 2244), 'tab-settings': (944, 2244)}
        for name, target in [('1-search-open', 'room-search-open'), ('2-search-close', 'room-search-close'),
                             ('3-search-reopen', 'room-search-open'), ('4-team-from-search', 'tab-people'),
                             ('5-chats', 'tab-chats'), ('6-tasks', 'tab-tags'), ('7-chats', 'tab-chats'),
                             ('8-settings', 'tab-settings'), ('8b-chats', 'tab-chats')]:
            x, y = at[target]
            step(name, lambda x=x, y=y: tap((x, y, x, y)))
            if name == '1-search-open':
                screenshot('2-search-open')
        backs = [('back-key', lambda: adb('shell', 'input', 'keyevent', '4')),
                 ('back-button', lambda: tap((90, 244, 90, 244))),
                 ('back-swipe', lambda: adb('shell', 'input', 'swipe', '2', '1200', '800', '1200', '300'))]

        def probe_states(chunk):
            return [json.loads(l[l.index('{'):l.rindex('}') + 1]) for l in chunk.splitlines() if 'HDRPROBE ' in l]

        def chat_opened():
            # The overlay hides (h is null) once a chat route is on top.
            return any(state['h'] is None for state in probe_states(chunks[-1]))

        def open_chat(name):
            # Tap the middle of the first row, from its measured layout (the
            # overlay's top is the screen's top), until the chat is on top.
            mark(name)
            for attempt in range(3):
                state = probe_states(''.join(chunks))[-1]
                y = (state['r'][1] - state['h'][1] + state['r'][3] / 2) * density
                tap((540, int(y), 540, int(y)))
                time.sleep(2.5)
                drain()
                if chat_opened():
                    screenshot(f'steps/{name}')
                    return
                print(f'{name}: tap {attempt + 1} did not open the chat', flush=True)
            screenshot(f'steps/{name}')
            raise RuntimeError(f'{name}: the chat did not open; not pressing Back')

        density = int(re.findall(r'\d+', adb('shell', 'wm', 'density'))[-1]) / 160
        for index, (name, back) in enumerate(backs):
            open_chat(f'{11 + 2 * index}-open-chat')
            step(f'{12 + 2 * index}-{name}', back, 3)

        step('9-scroll-under-header', lambda: adb('shell', 'input', 'swipe', '540', '1600', '540', '1000', '400'), 1.5)
        screenshot('3-scrolled')
        step('10-scroll-top', lambda: adb('shell', 'input', 'swipe', '540', '700', '540', '2100', '200'), 3)

        # Deep-link starts on the signed-in app: cold into a chat, back out to
        # Chats (the header's display comes back on after a deep-link start), and
        # cold into Chats.
        room = hashlib.sha256(b'beeline-latency-rig:room-200-0').hexdigest()
        room = f'{room[:8]}-{room[8:12]}-4{room[13:16]}-8{room[17:20]}-{room[20:32]}'

        def cold(link):
            adb('shell', 'am', 'force-stop', package)
            adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', link, package)

        step('17-cold-chat-link', lambda: cold(f'{scheme_name}://beeline/chat/{room}'), 6)
        step('18-back-from-cold-chat', lambda: adb('shell', 'input', 'keyevent', '4'), 3)
        step('19-cold-chats-link', lambda: cold(f'{scheme_name}://beeline/channels'), 6)
        mark('end')
        drain()
        log = ''.join(chunks)
    finally:
        mode = 'yes' if 'yes' in night else 'no' if 'no' in night else 'auto'
        adb('shell', 'cmd', 'uimode', 'night', mode, check=False)

    with open(f'{out}/logcat.txt', 'w') as f:
        f.write(log)
    density = int(re.findall(r'\d+', adb('shell', 'wm', 'density'))[-1]) / 160
    with open(f'{out}/run.json', 'w') as f:
        json.dump({'coldDeepLinkLaunch': cold_launch, 'density': density}, f)
with open(f'{out}/run.json') as f:
    run = json.load(f)
cold_launch, density = run['coldDeepLinkLaunch'], run['density']
with open(f'{out}/logcat.txt') as f:
    log = f.read()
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


setup = [s for item in steps if item['name'].startswith(('0-', 'setup')) for s in item['states']]
rest = setup[-1]
rest_h, rest_row = rest['h'][3], rest['r'][1]


# The route each step must end on (the probe logs usePathname as p).
ROUTES = {'search': '/beeline/channels', 'chats': '/beeline/channels', 'team': '/beeline/people',
          'tasks': '/beeline/tray', 'settings': '/beeline/settings', 'chat': '/beeline/chat/'}


def on(f, route):
    path = f.get('p') or ''
    # The saved-session root `/` mounts Chats directly (tab-routes isTabRootPath).
    if ROUTES[route] == '/beeline/channels' and path == '/':
        return True
    return path.startswith(ROUTES[route])


def expected(name, f):
    if not f:
        return False
    h, r = f['h'], f['r']
    at_rest = bool(h) and h[3] == rest_h
    if 'search-open' in name or 'search-reopen' in name:
        return on(f, 'search') and bool(h) and h[3] > rest_h
    if 'search-close' in name or name.endswith('-chats') or 'scroll-top' in name or '-back-' in name:
        return on(f, 'chats') and at_rest and bool(r) and r[1] == rest_row
    if name.endswith('-team-from-search'):
        return on(f, 'team') and at_rest and r is None
    if name.endswith('-tasks'):
        return on(f, 'tasks') and at_rest and r is None
    if name.endswith('-settings'):
        return on(f, 'settings') and at_rest and r is None
    if 'scroll-under' in name:
        return on(f, 'chats') and at_rest and (r is None or r[1] < rest_row)
    if 'open-chat' in name or 'cold-chat-link' in name:
        return on(f, 'chat') and h is None
    if 'cold-chats-link' in name:
        return on(f, 'chats') and at_rest and bool(r)
    return False


def magenta(name, f):
    image = cv2.imread(f'{out}/steps/{name}.png')
    if image is None or not f or not f['h']:
        return None
    band = image[:int((f['h'][1] + f['h'][3]) * density)].astype(int)
    hit = (abs(band[:, :, 0] - 255) < 40) & (band[:, :, 1] < 60) & (abs(band[:, :, 2] - 255) < 40)
    return int(hit.sum())


results = []
last = rest
for item in steps:
    if item['name'].startswith(('0-', 'setup')) or item['name'] == 'end':
        continue
    new = item['states']
    # The state on screen when the step began carries over until the first new one.
    states = [dict(last, f=new[0]['f'] - 1 if new else last['f'], carried=True)] + new
    span = lambda i: (states[i + 1]['f'] - states[i]['f']) if i + 1 < len(states) else 1
    scroll = 'scroll' in item['name']
    back_step = '-back-' in item['name']
    overlap = bare = 0
    for i, state in enumerate(states):
        b = bottom(state)
        if state['r'] and b is not None and not scroll and state['r'][1] < b:
            overlap += span(i)
        if back_step and not state['h'] and not state.get('c') and state['s'] and state['r']:
            bare += span(i)
    final = states[-1]
    landed = [s['r'][1] for s in new if s['h'] and s['r']]
    results.append({'name': item['name'], 'newStates': len(new),
                    'frames': (new[-1]['f'] - new[0]['f'] + 1) if new else 0,
                    'verified': bool(new) and expected(item['name'], final),
                    'overlapFrames': overlap, 'bareFrames': bare,
                    'rowTopsAfterOverlay': sorted(set(landed)), 'jumped': len(set(landed)) > 1 and not scroll and 'search' not in item['name'],
                    'magentaPixels': magenta(item['name'], final), 'final': final, 'states': states})
    if new:
        last = new[-1]
unverified = [r['name'] for r in results if not r['verified']]
with open(f'{out}/results.json', 'w') as f:
    json.dump({'coldDeepLinkLaunch': cold_launch, 'restHeaderHeight': rest_h, 'restRowTop': rest_row,
               'density': density, 'unverified': unverified, 'steps': results}, f, indent=1)
print(theme, 'cold deep-link launch reached Chats:', cold_launch, flush=True)
for r in results:
    print(theme, r['name'], 'verified', r['verified'], 'frames', r['frames'], 'overlap', r['overlapFrames'],
          'bare', r['bareFrames'], 'rowTops', r['rowTopsAfterOverlay'], 'jumped', r['jumped'],
          'magenta', r['magentaPixels'], flush=True)
if unverified:
    sys.exit(f'unverified steps: {unverified}')
