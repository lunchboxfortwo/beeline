#!/usr/bin/env python3
"""Join raw Android captures into one labelled before/after sheet per theme and text size.

Usage: compose-android.py RAW_DIR OUT_DIR
"""
import sys
from PIL import Image, ImageDraw, ImageFont

THEMES = ['stone-light', 'stone-dark', 'bone', 'obsidian']
SIZES = ['medium', 'large']
STEPS = [('1-sheet', 'sheet'), ('2-state', 'State open'), ('3-assignee', 'assignee picker'), ('4-thread', 'thread title'), ('5-thread-picker', 'thread picker')]
SCALE = 3
LABEL = 40


def main(raw, out):
    font = ImageFont.load_default(size=22)
    for theme in THEMES:
        for size in SIZES:
            cells = {(phase, step): Image.open(f'{raw}/{phase}-{theme}-{size}-{step}.png').convert('RGB')
                     for phase in ('before', 'after') for step, _ in STEPS}
            width, height = (dimension // SCALE for dimension in next(iter(cells.values())).size)
            sheet = Image.new('RGB', (width * len(STEPS), (height + LABEL) * 2), 'white')
            draw = ImageDraw.Draw(sheet)
            for row, phase in enumerate(('before', 'after')):
                for column, (step, title) in enumerate(STEPS):
                    x, y = column * width, row * (height + LABEL)
                    draw.text((x + 8, y + 8), f'{phase}: {title}', fill='black', font=font)
                    sheet.paste(cells[(phase, step)].resize((width, height), Image.LANCZOS), (x, y + LABEL))
            path = f'{out}/android-{theme}-{size}.png'
            sheet.save(path, optimize=True)
            print(path)


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
