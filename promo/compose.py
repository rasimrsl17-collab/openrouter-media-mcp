#!/usr/bin/env python3
"""Velorafy Studio promo: 720x1280, 30 fps, silent. Cards drawn with Pillow, real Studio clips framed in.
usage: compose.py lang.json out.mp4   (lang.json: texts + clip paths)"""
import json, os, subprocess, sys, tempfile, math
from PIL import Image, ImageDraw, ImageFont

W, H, FPS = 720, 1280, 30
BG = (17, 17, 17); FG = (245, 245, 245); MUTED = (160, 160, 160); LINE = (42, 42, 42)
ACC = (16, 163, 127); BUBBLE = (32, 32, 32)
HERE = os.path.dirname(os.path.abspath(__file__))
FONT = {k: os.path.join(HERE, 'fonts', f'Inter-{k}.ttf') for k in ('Regular', 'SemiBold', 'Bold')}
def F(w, s): return ImageFont.truetype(FONT[w], s)

def ease(t): t = max(0.0, min(1.0, t)); return 1 - (1 - t) ** 3

def wrap(d, text, font, width):
    out = []
    for para in text.split('\n'):
        line = ''
        for w in para.split(' '):
            t = (line + ' ' + w).strip()
            if d.textlength(t, font=font) <= width: line = t
            else:
                if line: out.append(line)
                line = w
        out.append(line)
    return out

def brand(d, y=70, alpha=1.0):
    c = tuple(int(BG[i] + (ACC[i] - BG[i]) * alpha) for i in range(3))
    f = tuple(int(BG[i] + (FG[i] - BG[i]) * alpha) for i in range(3))
    d.rounded_rectangle((60, y + 6, 80, y + 26), 4, fill=c)
    d.text((94, y), 'Velorafy Studio', font=F('Bold', 28), fill=f)

def mix(c, a): return tuple(int(BG[i] + (c[i] - BG[i]) * a) for i in range(3))

def label(d, num, text, y=150, a=1.0):
    d.text((60, y), num, font=F('Bold', 26), fill=mix(ACC, a))
    d.text((60 + d.textlength(num, font=F('Bold', 26)) + 16, y), text, font=F('SemiBold', 26), fill=mix(FG, a))

# ---------- card scenes: function(t, dur) -> Image ----------
def intro(T):
    def draw(t, dur):
        im = Image.new('RGB', (W, H), BG); d = ImageDraw.Draw(im)
        brand(d, alpha=ease(t / 0.4))
        f = F('Bold', 76); y = 430
        for i, ln in enumerate(T['intro_lines']):
            a = ease((t - 0.25 - i * 0.45) / 0.5)
            for j, row in enumerate(wrap(d, ln, f, W - 120)):
                d.text((60, y + (1 - a) * 30), row, font=f, fill=mix(FG if i == 0 else ACC, a)); y += 92
            y += 10
        a = ease((t - 1.3) / 0.5)
        for row in wrap(d, T['intro_sub'], F('Regular', 32), W - 120):
            d.text((60, y + 20), row, font=F('Regular', 32), fill=mix(MUTED, a)); y += 46
        return im
    return draw

def prompt(num, title, text, T):
    def draw(t, dur):
        im = Image.new('RGB', (W, H), BG); d = ImageDraw.Draw(im)
        brand(d); label(d, num, title, a=ease(t / 0.3))
        f = F('Regular', 36)
        n = int(len(text) * max(0, min(1, (t - 0.2) / (dur * 0.55))))
        shown = text[:n]
        lines = wrap(d, text, f, W - 220)          # final layout, so the bubble does not jump
        bh = 40 + 50 * len(lines); bw = max(d.textlength(l, font=f) for l in lines) + 56
        x1 = W - 60; x0 = x1 - bw; y0 = 470
        d.text((x1 - d.textlength(T['you'], font=F('SemiBold', 24)), y0 - 40), T['you'], font=F('SemiBold', 24), fill=MUTED)
        d.rounded_rectangle((x0, y0, x1, y0 + bh), 26, fill=BUBBLE)
        k = 0
        for i, l in enumerate(lines):
            part = shown[k:k + len(l)]; k += len(l) + 1
            d.text((x0 + 28, y0 + 20 + 50 * i), part, font=f, fill=FG)
        # Studio answer: typing dots after the prompt is written
        if t > dur * 0.62:
            ya = y0 + bh + 60
            d.rounded_rectangle((60, ya + 6, 80, ya + 26), 4, fill=ACC)
            d.text((94, ya), 'Studio', font=F('SemiBold', 26), fill=FG)
            for i in range(3):
                ph = (t * 3 - i * 0.35) % 1.0
                r = 7 + 3 * max(0, math.sin(ph * math.pi))
                cx = 104 + i * 30; cy = ya + 70
                d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=MUTED)
            d.text((60, ya + 100), T['working'], font=F('Regular', 28), fill=MUTED)
        return im
    return draw

def recap(T):
    def draw(t, dur):
        im = Image.new('RGB', (W, H), BG); d = ImageDraw.Draw(im)
        brand(d)
        d.text((60, 330), T['recap_title'], font=F('Bold', 56), fill=FG)
        y = 450
        for i, item in enumerate(T['recap']):
            a = ease((t - 0.2 - i * 0.22) / 0.4)
            d.line((60, y, W - 60, y), fill=mix(LINE, a), width=2)
            rows = wrap(d, item, F('SemiBold', 34), W - 160)
            d.ellipse((60, y + 34, 74, y + 48), fill=mix(ACC, a))
            for j, r in enumerate(rows):
                d.text((96 + (1 - a) * 20, y + 22 + j * 44), r, font=F('SemiBold', 34), fill=mix(FG, a))
            y += 40 + 44 * len(rows)
        d.line((60, y, W - 60, y), fill=LINE, width=2)
        return im
    return draw

def cta(T):
    def draw(t, dur):
        im = Image.new('RGB', (W, H), BG); d = ImageDraw.Draw(im)
        a = ease(t / 0.4)
        d.rounded_rectangle((W // 2 - 26, 420, W // 2 + 26, 472), 10, fill=mix(ACC, a))
        f = F('Bold', 84); s = 'velorafy.com'
        d.text(((W - d.textlength(s, font=f)) / 2, 520), s, font=f, fill=mix(FG, a))
        y = 650
        for r in wrap(d, T['cta_sub'], F('Regular', 32), W - 140):
            d.text(((W - d.textlength(r, font=F('Regular', 32))) / 2, y), r, font=F('Regular', 32), fill=mix(MUTED, a)); y += 46
        b = ease((t - 0.5) / 0.4); fb = F('Bold', 34); bt = T['cta_button']
        bw = d.textlength(bt, font=fb) + 80
        x0 = (W - bw) / 2; y0 = y + 50
        d.rounded_rectangle((x0, y0, x0 + bw, y0 + 84), 14, fill=mix((14, 140, 108), b))
        d.text((x0 + 40, y0 + 20), bt, font=fb, fill=mix((255, 255, 255), b))
        return im
    return draw

def render_card(fn, dur, out):
    p = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-',
                          '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', out], stdin=subprocess.PIPE)
    for i in range(int(round(dur * FPS))):
        p.stdin.write(fn(i / FPS, dur).tobytes())
    p.stdin.close(); assert p.wait() == 0

# ---------- framed Studio clip ----------
def render_clip(num, title, tag, src, start, dur, out, tmp):
    # frame: clip box 600 wide at 9:16 = 1067 high would not fit with the label; box 560x996
    bw, bh = 560, 996; bx = (W - bw) // 2; by = 214
    over = Image.new('RGBA', (W, H), BG + (255,)); d = ImageDraw.Draw(over)
    brand(d); label(d, num, title)
    mask = Image.new('L', (W, H), 255); ImageDraw.Draw(mask).rounded_rectangle((bx, by, bx + bw, by + bh), 28, fill=0)
    over.putalpha(mask)
    d = ImageDraw.Draw(over)
    d.rounded_rectangle((bx - 1, by - 1, bx + bw + 1, by + bh + 1), 29, outline=(60, 60, 60, 255), width=2)
    ft = F('SemiBold', 24); tw = d.textlength(tag, font=ft)
    ty = by + bh + 24
    d.ellipse((W / 2 - tw / 2 - 26, ty + 9, W / 2 - tw / 2 - 12, ty + 23), fill=ACC + (255,))
    d.text((W / 2 - tw / 2 + 2, ty), tag, font=ft, fill=MUTED + (255,))
    op = os.path.join(tmp, f'over{num}.png'); over.save(op)
    vf = (f'[0:v]trim=start={start}:duration={dur},setpts=PTS-STARTPTS,fps={FPS},'
          f'scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh},setsar=1[c];'
          f'color=c=0x111111:s={W}x{H}:r={FPS}:d={dur}[bg];[bg][c]overlay={bx}:{by}[v];[v][1:v]overlay=0:0,format=yuv420p')
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', src, '-loop', '1', '-i', op, '-filter_complex', vf, '-t', str(dur), '-an',
                    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-r', str(FPS), out], check=True)

def main():
    T = json.load(open(sys.argv[1])); out = sys.argv[2]
    tmp = tempfile.mkdtemp(prefix='promo-')
    parts = []
    def card(fn, dur):
        p = os.path.join(tmp, f'p{len(parts):02d}.mp4'); render_card(fn, dur, p); parts.append((p, dur))
    def clip(*a):
        p = os.path.join(tmp, f'p{len(parts):02d}.mp4'); render_clip(*a[:-1], p, tmp); parts.append((p, a[-1]))
    card(intro(T), 2.8)
    for i, s in enumerate(T['scenes']):
        num = f'0{i + 1}'
        card(prompt(num, s['title'], s['prompt'], T), s.get('prompt_seconds', 2.8))
        clip(num, s['title'], T['tag'], s['clip'], s.get('start', 0), s['seconds'], s['seconds'])
    card(recap(T), 3.2)
    card(cta(T), 3.0)
    # crossfades 0.3 s
    X = 0.3; args = []; fc = []; acc_len = parts[0][1]; prev = '0:v'
    for p, _ in parts: args += ['-i', p]
    for i in range(1, len(parts)):
        o = f'x{i}'; fc.append(f'[{prev}][{i}:v]xfade=transition=fade:duration={X}:offset={acc_len - X:.3f}[{o}]')
        acc_len += parts[i][1] - X; prev = o
    subprocess.run(['ffmpeg', '-v', 'error', '-y', *args, '-filter_complex', ';'.join(fc), '-map', f'[{prev}]',
                    '-c:v', 'libx264', '-preset', 'slow', '-crf', '26', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', out], check=True)
    # poster = first frame of the intro after text is in
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-ss', '2.2', '-i', out, '-frames:v', '1', '-q:v', '4', out.rsplit('.', 1)[0] + '-poster.jpg'], check=True)
    print(out, f'{acc_len:.1f}s', os.path.getsize(out) // 1024, 'KB')

if __name__ == '__main__':
    main()
