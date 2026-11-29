#!/usr/bin/env python3
"""Capture the backlog sheet proof app on a leased Android emulator.

Usage: capture-android.py --serial emulator-5554 --phase before|after --out DIR

Each colour set, mode and text size opens through a deep link. The driver then
captures the sheet collapsed, with State open, and with the assignee picker
open, then the thread title block and its assignee picker sheet. Controls are
found by their accessibility labels in a UIAutomator dump.
"""
import argparse
import re
import subprocess
import time
import xml.etree.ElementTree as ET

PACKAGE = 'app.usebeeline.backlogproof'
ACTIVITY = f'{PACKAGE}/app.usebeeline.MainActivity'
THEMES = [('stone-light', 'stone', 'light'), ('stone-dark', 'stone', 'dark'), ('bone', 'brass', 'light'), ('obsidian', 'brass', 'dark')]
SIZES = ['medium', 'large']


def adb(serial, *args, capture=False):
    command = ['adb', '-H', '127.0.0.1', '-P', '5037', '-s', serial, *args]
    if capture:
        return subprocess.run(command, check=True, capture_output=True).stdout
    subprocess.run(command, check=True)
    return b''


def open_view(serial, palette, mode, size, view):
    url = f'beeline://proof?palette={palette}&mode={mode}&size={size}&view={view}'
    adb(serial, 'shell', 'am', 'start', '-W', '-n', ACTIVITY, '-a', 'android.intent.action.VIEW', '-d', f"'{url}'", capture=True)
    time.sleep(2.5)


def shoot(serial, path):
    with open(path, 'wb') as handle:
        handle.write(adb(serial, 'exec-out', 'screencap', '-p', capture=True))
    print(path)


def tap_label(serial, pattern):
    adb(serial, 'shell', 'uiautomator', 'dump', '/sdcard/backlog-proof.xml', capture=True)
    tree = ET.fromstring(adb(serial, 'exec-out', 'cat', '/sdcard/backlog-proof.xml', capture=True))
    for node in tree.iter('node'):
        label = node.get('content-desc') or ''
        if re.fullmatch(pattern, label):
            left, top, right, bottom = map(int, re.findall(r'\d+', node.get('bounds')))
            adb(serial, 'shell', 'input', 'tap', str((left + right) // 2), str((top + bottom) // 2))
            time.sleep(1.5)
            return
    raise SystemExit(f'no control labelled {pattern!r}')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--serial', required=True)
    parser.add_argument('--phase', choices=['before', 'after'], required=True)
    parser.add_argument('--out', required=True)
    args = parser.parse_args()
    for name, palette, mode in THEMES:
        for size in SIZES:
            stem = f'{args.out}/{args.phase}-{name}-{size}'
            open_view(args.serial, palette, mode, size, 'sheet')
            shoot(args.serial, f'{stem}-1-sheet.png')
            # Before the change, State was an always-open segmented control.
            if args.phase == 'after':
                tap_label(args.serial, r'State')
            shoot(args.serial, f'{stem}-2-state.png')
            open_view(args.serial, palette, mode, size, 'sheet')
            tap_label(args.serial, r'(Change assignee.*|Assign.*)')
            shoot(args.serial, f'{stem}-3-assignee.png')
            open_view(args.serial, palette, mode, size, 'thread')
            shoot(args.serial, f'{stem}-4-thread.png')
            tap_label(args.serial, r'(Change assignee.*|Assign.*)')
            shoot(args.serial, f'{stem}-5-thread-picker.png')


if __name__ == '__main__':
    main()
