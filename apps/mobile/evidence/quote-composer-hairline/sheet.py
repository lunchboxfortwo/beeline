# Puts before and after composer shots side by side, one sheet per surface.
#   python3 -I sheet.py <before dir> <after dir> <out dir>
import sys
from PIL import Image, ImageDraw, ImageFont

before, after, out = sys.argv[1:4]
font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 22)
for surface in ('phone', 'desktop'):
    rows = []
    for theme in ('bone', 'obsidian'):
        for state in ('reply', 'both'):
            pair = [Image.open(f'{d}/{surface}-{state}-{theme}.png').convert('RGB') for d in (before, after)]
            rows.append((f'{theme}, {"reply" if state == "reply" else "reply + files"}', pair))
    width = max(p[0].width for _, p in rows)
    label_h, gap = 36, 16
    sheet = Image.new('RGB', (width * 2 + gap * 3, sum(p[0].height + label_h + gap for _, p in rows) + 40 + gap), 'white')
    draw = ImageDraw.Draw(sheet)
    draw.text((gap, 8), 'Before (main)', fill='black', font=font)
    draw.text((width + gap * 2, 8), 'After (hairline)', fill='black', font=font)
    y = 40 + gap
    for label, pair in rows:
        draw.text((gap, y), label, fill='#555', font=font)
        y += label_h
        for i, image in enumerate(pair):
            sheet.paste(image, (gap + i * (width + gap), y))
        y += pair[0].height + gap
    sheet.save(f'{out}/{surface}-composer.png')
