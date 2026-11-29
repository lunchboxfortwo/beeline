import sys, os
from PIL import Image, ImageDraw, ImageFont
before, after, out = sys.argv[1:4]
themes = [('stone-light','Stone Light'),('stone-dark','Stone Dark'),('bone','Bone'),('obsidian','Obsidian')]
try: font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 17)
except Exception: font = ImageFont.load_default()
def load(d, name, crop=None, scale=1.0):
    im = Image.open(os.path.join(d, name + '.png')).convert('RGB')
    if crop == 'bottom': im = im.crop((0, im.height - (520 if im.height > 2000 else 360), im.width, im.height))
    if crop == 'top': im = im.crop((0, 0, im.width, 420 if im.height > 2000 else 300))
    return im.resize((int(im.width*scale), int(im.height*scale)))
def sheet(title, scenario, scale, crop=None, variants=None):
    rows = []
    for label, d in (('Before (main)', before), ('After', after)):
        for suffix in (variants or ['']):
            ims = []
            for key, _ in themes:
                name = f'{scenario}{suffix}-{key}'
                path = os.path.join(d, name + '.png')
                ims.append(load(d, name, crop, scale) if os.path.exists(path) else None)
            rows.append((f'{label}{(" " + suffix.strip("-")) if suffix else ""}', ims))
    cw = max(i.width for _, r in rows for i in r if i); ch = max(i.height for _, r in rows for i in r if i)
    pad, head, lab = 12, 46, 34
    W = pad + 4*(cw+pad); H = head + len(rows)*(lab+ch+pad)
    s = Image.new('RGB', (W, H), (255,255,255)); g = ImageDraw.Draw(s)
    g.text((pad, 10), title, fill=(20,20,20), font=font)
    y = head
    for label, ims in rows:
        for c,(im,(_,tn)) in enumerate(zip(ims, themes)):
            x = pad + c*(cw+pad)
            g.text((x, y+4), f'{tn} · {label}', fill=(60,60,60), font=font)
            if im: s.paste(im, (x, y+lab)); g.rectangle((x-1,y+lab-1,x+im.width,y+lab+im.height), outline=(200,200,200))
        y += lab+ch+pad
    s.save(os.path.join(out, scenario + ('-' + crop if crop else '') + '.png'), optimize=True)
P, D = 0.34, 0.42
sheet('Phone PDF viewer: header glyphs and Open in browser', 'phone-pdf', P, 'top')
sheet('Phone PDF that never finishes downloading (33 s): Loading forever before, failure state after', 'phone-pdf-stall', P)
sheet('Desktop pane: PDF header', 'desktop-pdf', D)
sheet('Desktop pane: PDF that never finishes downloading (33 s)', 'desktop-pdf-stall', D)
sheet('Phone interactive artifact: no Reopen, Talk to agent as a glyph', 'phone-game', P)
sheet('Desktop pane: interactive artifact, no Reopen', 'desktop-game', D)
sheet('Phone interactive artifact after it tries to open another page: no Reopen', 'phone-game-nav', P)
sheet('Desktop pane: interactive artifact after it tries to open another page, no Reopen', 'desktop-game-nav', D)
sheet('Phone image viewer: Copy, Download, Open in browser', 'phone-image', P)
sheet('Phone code viewer: Copy', 'phone-code', P, 'top')
sheet('Phone text viewer: Copy, Download, Open in browser', 'phone-text', P, 'top')
sheet('Desktop pane: image', 'desktop-image', D)
sheet('Phone live browser: keyboard button and Talk to agent (keyboard closed / open)', 'phone-browser', P, None, ['', '-keyboard'])
sheet('Desktop live browser: click the stream to type (ring), Esc twice releases', 'desktop-browser-typing', D, None, ['', '-released'])
sheet('Composer: reply, files, both', 'phone-composer', P, 'bottom', ['-reply', '-files', '-both'])
A = 0.3
if len(sys.argv) > 4:
    before, after = sys.argv[4], sys.argv[5]
    sheet('Android PDF viewer header', 'android-pdf', A, 'top')
    sheet('Android PDF that never finishes downloading (36 s)', 'android-pdf-stall', A)
    sheet('Android interactive artifact: no Reopen, Talk glyph', 'android-game', A)
    sheet('Android image viewer: Copy, Download, Open in browser', 'android-image', A)
    sheet('Android code viewer: Copy', 'android-code', A, 'top')
    sheet('Android live browser: keyboard closed and open (real keyboard)', 'android-browser', A, None, ['', '-keyboard'])
    sheet('Android composer: reply, files, both', 'android-composer', A, 'bottom', ['-reply', '-files', '-both'])
