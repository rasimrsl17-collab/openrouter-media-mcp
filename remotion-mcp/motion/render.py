#!/usr/bin/env python3
"""Code animation (tool make_animation): flat motion-graphics / explainer videos drawn frame by frame with Pillow,
encoded with FFmpeg. No AI model is used. The agent describes scenes and items in JSON; this file draws them.

  render.py --spec spec.json --out out.mp4 --width W --height H     -> prints PROGRESS n and RESULT {json}
  render.py --check spec.json                                     -> RESULT {"seconds": ..} or ERROR
Errors the user can fix: exit code 2, last stderr line "ERROR: <message>".

Coordinates: x, y are 0..1 of the frame width/height (centre of the item). Sizes (size, w, h) are 0..1 of the
frame's SHORT side, so a design works in 9:16, 16:9 and 1:1. Times are seconds from the start of the scene.
"""
import argparse
import json
import math
import os
import random
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont

FPS = 30
SS = 2  # drawn at 2x and scaled down: smooth edges
FONT_BOLD = os.environ.get('MOTION_FONT_BOLD', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf')
FONT_REG = os.environ.get('MOTION_FONT', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')
MAX_SECONDS = 1800
MAX_SCENES = 60
MAX_ITEMS = 40


class UserError(Exception):
    pass


# ------------------------------------------------------------------ colours, easing

NAMED = {
    'red': '#ef4444', 'orange': '#f97316', 'amber': '#f59e0b', 'yellow': '#facc15', 'lime': '#84cc16', 'green': '#22c55e',
    'teal': '#14b8a6', 'cyan': '#06b6d4', 'sky': '#38bdf8', 'blue': '#3b82f6', 'indigo': '#6366f1', 'violet': '#8b5cf6',
    'purple': '#a855f7', 'pink': '#ec4899', 'white': '#ffffff', 'black': '#0b0f19', 'gray': '#9ca3af', 'grey': '#9ca3af',
    'dark': '#0f172a', 'navy': '#1e293b', 'brown': '#92400e', 'gold': '#eab308', 'silver': '#cbd5e1', 'cream': '#fef3c7',
}


def rgb(c, default='#ffffff'):
    c = (c or default)
    c = NAMED.get(str(c).lower(), c)
    c = str(c).lstrip('#')
    if len(c) == 3:
        c = ''.join(ch * 2 for ch in c)
    try:
        return tuple(int(c[i:i + 2], 16) for i in (0, 2, 4))
    except ValueError:
        raise UserError(f'colour "{c}" is not a #rrggbb colour or a known name')


def mixc(a, b, k):
    return tuple(int(round(a[i] + (b[i] - a[i]) * k)) for i in range(3))


def clamp(x, a=0.0, b=1.0):
    return a if x < a else b if x > b else x


def ease(k):  # ease in-out (smoothstep-ish, cubic)
    k = clamp(k)
    return 4 * k * k * k if k < 0.5 else 1 - (-2 * k + 2) ** 3 / 2


def ease_out_back(k):
    k = clamp(k)
    c1, c3 = 1.70158, 2.70158
    return 1 + c3 * (k - 1) ** 3 + c1 * (k - 1) ** 2


# ------------------------------------------------------------------ icons (drawn in a 100x100 box)

def _icon(d, name, box, col, sw):
    """Draws icon `name` into box (x0, y0, x1, y1) on ImageDraw d with colour col and stroke width sw."""
    x0, y0, x1, y1 = box
    W, H = x1 - x0, y1 - y0

    def P(x, y):
        return (x0 + W * x / 100, y0 + H * y / 100)

    def R(a, b, c, e):
        return [P(a, b), P(c, e)]

    dark = mixc(col, (0, 0, 0), 0.45)
    light = mixc(col, (255, 255, 255), 0.55)
    n = name
    if n == 'radiator':
        for i in range(6):
            xx = 12 + i * 13
            d.rounded_rectangle(R(xx, 18, xx + 10, 84), radius=W * 0.04, fill=col)
        d.rectangle(R(10, 30, 92, 36), fill=dark)
        d.rectangle(R(10, 70, 92, 76), fill=dark)
        d.rectangle(R(4, 88, 18, 94), fill=dark)
        d.rectangle(R(84, 88, 98, 94), fill=dark)
    elif n == 'floor_heat':
        d.rectangle(R(4, 70, 96, 96), fill=dark)
        pts = []
        for i in range(0, 101, 4):
            pts.append(P(8 + i * 0.84, 83 + 7 * math.sin(i / 100 * math.pi * 6)))
        d.line(pts, fill=col, width=int(sw * 1.4), joint='curve')
        d.rectangle(R(4, 64, 96, 70), fill=light)
    elif n == 'house':
        d.polygon([P(50, 8), P(94, 46), P(6, 46)], fill=dark)
        d.rectangle(R(16, 44, 84, 94), fill=col)
        d.rectangle(R(42, 64, 58, 94), fill=dark)
        d.rectangle(R(22, 54, 36, 68), fill=light)
        d.rectangle(R(64, 54, 78, 68), fill=light)
    elif n == 'thermometer':
        d.rounded_rectangle(R(40, 6, 60, 70), radius=W * 0.1, outline=col, width=int(sw))
        d.ellipse(R(30, 62, 70, 98), fill=col)
        d.rectangle(R(46, 30, 54, 70), fill=col)
    elif n == 'flame':
        d.polygon([P(50, 4), P(78, 44), P(84, 66), P(72, 90), P(50, 98), P(28, 90), P(16, 66), P(24, 44)], fill=col)
        d.polygon([P(50, 40), P(66, 66), P(62, 86), P(50, 92), P(38, 86), P(34, 66)], fill=light)
    elif n == 'snowflake':
        for a in range(0, 180, 60):
            r = math.radians(a)
            d.line([P(50 - 44 * math.cos(r), 50 - 44 * math.sin(r)), P(50 + 44 * math.cos(r), 50 + 44 * math.sin(r))], fill=col, width=int(sw))
        d.ellipse(R(42, 42, 58, 58), fill=col)
    elif n == 'sun':
        d.ellipse(R(28, 28, 72, 72), fill=col)
        for a in range(0, 360, 45):
            r = math.radians(a)
            d.line([P(50 + 30 * math.cos(r), 50 + 30 * math.sin(r)), P(50 + 46 * math.cos(r), 50 + 46 * math.sin(r))], fill=col, width=int(sw))
    elif n == 'drop':
        d.polygon([P(50, 6), P(78, 54), P(70, 82), P(50, 94), P(30, 82), P(22, 54)], fill=col)
        d.ellipse(R(22, 46, 78, 94), fill=col)
    elif n == 'bolt':
        d.polygon([P(58, 4), P(20, 56), P(46, 56), P(38, 96), P(80, 40), P(54, 40)], fill=col)
    elif n == 'person':
        d.ellipse(R(36, 6, 64, 34), fill=col)
        d.rounded_rectangle(R(26, 38, 74, 96), radius=W * 0.14, fill=col)
    elif n == 'coin':
        d.ellipse(R(8, 8, 92, 92), fill=col)
        d.ellipse(R(20, 20, 80, 80), outline=dark, width=int(sw))
        d.text(P(50, 50), '$', fill=dark, anchor='mm', font=_font(True, int(H * 0.42)))
    elif n == 'money':
        d.rounded_rectangle(R(4, 24, 96, 76), radius=W * 0.06, fill=col)
        d.ellipse(R(36, 34, 64, 66), outline=dark, width=int(sw))
    elif n == 'clock':
        d.ellipse(R(6, 6, 94, 94), outline=col, width=int(sw * 1.2))
        d.line([P(50, 50), P(50, 22)], fill=col, width=int(sw))
        d.line([P(50, 50), P(70, 60)], fill=col, width=int(sw))
    elif n == 'check':
        d.line([P(14, 54), P(40, 80), P(88, 22)], fill=col, width=int(sw * 1.6), joint='curve')
    elif n == 'cross':
        d.line([P(18, 18), P(82, 82)], fill=col, width=int(sw * 1.6))
        d.line([P(82, 18), P(18, 82)], fill=col, width=int(sw * 1.6))
    elif n == 'heart':
        d.ellipse(R(8, 14, 52, 58), fill=col)
        d.ellipse(R(48, 14, 92, 58), fill=col)
        d.polygon([P(10, 44), P(90, 44), P(50, 92)], fill=col)
    elif n == 'star':
        pts = []
        for i in range(10):
            r = 46 if i % 2 == 0 else 19
            a = math.radians(-90 + i * 36)
            pts.append(P(50 + r * math.cos(a), 52 + r * math.sin(a)))
        d.polygon(pts, fill=col)
    elif n == 'phone':
        d.rounded_rectangle(R(28, 4, 72, 96), radius=W * 0.08, fill=col)
        d.rectangle(R(33, 14, 67, 82), fill=dark)
    elif n == 'laptop':
        d.rounded_rectangle(R(16, 16, 84, 66), radius=W * 0.04, fill=col)
        d.rectangle(R(21, 21, 79, 61), fill=dark)
        d.polygon([P(6, 72), P(94, 72), P(86, 84), P(14, 84)], fill=col)
    elif n == 'car':
        d.rounded_rectangle(R(6, 44, 94, 76), radius=W * 0.08, fill=col)
        d.polygon([P(24, 46), P(34, 24), P(68, 24), P(80, 46)], fill=col)
        d.rectangle(R(36, 30, 66, 44), fill=light)
        d.ellipse(R(16, 64, 36, 84), fill=dark)
        d.ellipse(R(64, 64, 84, 84), fill=dark)
    elif n == 'tree':
        d.rectangle(R(44, 60, 56, 96), fill=(146, 64, 14))
        d.ellipse(R(16, 6, 84, 70), fill=col)
    elif n == 'factory':
        d.rectangle(R(6, 50, 94, 94), fill=col)
        d.polygon([P(6, 50), P(30, 34), P(30, 50), P(54, 34), P(54, 50)], fill=col)
        d.rectangle(R(70, 14, 82, 50), fill=dark)
    elif n == 'lightbulb':
        d.ellipse(R(22, 6, 78, 62), fill=col)
        d.rectangle(R(36, 56, 64, 78), fill=col)
        d.rectangle(R(38, 80, 62, 90), fill=dark)
    elif n == 'gear':
        for a in range(0, 360, 45):
            r = math.radians(a)
            cx, cy = 50 + 38 * math.cos(r), 50 + 38 * math.sin(r)
            d.ellipse(R(cx - 10, cy - 10, cx + 10, cy + 10), fill=col)
        d.ellipse(R(18, 18, 82, 82), fill=col)
        d.ellipse(R(38, 38, 62, 62), fill=dark)
    elif n == 'wind':
        for yy, ln in ((30, 70), (50, 86), (70, 60)):
            d.line([P(8, yy), P(8 + ln, yy)], fill=col, width=int(sw))
    elif n == 'cloud':
        d.ellipse(R(10, 40, 50, 80), fill=col)
        d.ellipse(R(30, 22, 74, 66), fill=col)
        d.ellipse(R(54, 40, 92, 80), fill=col)
        d.rectangle(R(30, 56, 74, 80), fill=col)
    elif n == 'plug':
        d.rounded_rectangle(R(28, 30, 72, 72), radius=W * 0.06, fill=col)
        d.rectangle(R(36, 10, 44, 30), fill=col)
        d.rectangle(R(56, 10, 64, 30), fill=col)
        d.rectangle(R(46, 72, 54, 96), fill=col)
    elif n == 'battery':
        d.rounded_rectangle(R(8, 26, 86, 74), radius=W * 0.05, outline=col, width=int(sw))
        d.rectangle(R(86, 40, 94, 60), fill=col)
        d.rectangle(R(16, 34, 60, 66), fill=col)
    elif n == 'chart':
        for i, hh in enumerate((40, 62, 30, 80)):
            d.rectangle(R(10 + i * 21, 92 - hh, 26 + i * 21, 92), fill=col)
        d.line([P(6, 94), P(96, 94)], fill=dark, width=int(sw * 0.6))
    elif n == 'arrow':
        d.line([P(8, 50), P(78, 50)], fill=col, width=int(sw * 1.4))
        d.polygon([P(96, 50), P(70, 30), P(70, 70)], fill=col)
    elif n == 'question':
        d.text(P(50, 52), '?', fill=col, anchor='mm', font=_font(True, int(H * 0.9)))
    elif n == 'exclamation':
        d.text(P(50, 52), '!', fill=col, anchor='mm', font=_font(True, int(H * 0.9)))
    elif n == 'window':
        d.rectangle(R(10, 10, 90, 90), outline=col, width=int(sw))
        d.line([P(50, 10), P(50, 90)], fill=col, width=int(sw * 0.7))
        d.line([P(10, 50), P(90, 50)], fill=col, width=int(sw * 0.7))
    elif n == 'globe':
        d.ellipse(R(6, 6, 94, 94), outline=col, width=int(sw))
        d.ellipse(R(30, 6, 70, 94), outline=col, width=int(sw * 0.7))
        d.line([P(6, 50), P(94, 50)], fill=col, width=int(sw * 0.7))
    else:
        raise UserError(f'unknown icon "{name}": use one of {", ".join(ICONS)}')


ICONS = ['radiator', 'floor_heat', 'house', 'thermometer', 'flame', 'snowflake', 'sun', 'drop', 'bolt', 'person', 'coin', 'money',
         'clock', 'check', 'cross', 'heart', 'star', 'phone', 'laptop', 'car', 'tree', 'factory', 'lightbulb', 'gear', 'wind', 'cloud',
         'plug', 'battery', 'chart', 'arrow', 'question', 'exclamation', 'window', 'globe']

ICON_COLORS = {
    'sun': '#facc15', 'cloud': '#e2e8f0', 'drop': '#3b82f6', 'snowflake': '#67e8f9', 'tree': '#22c55e', 'wind': '#94a3b8',
    'coin': '#eab308', 'money': '#22c55e', 'check': '#22c55e', 'cross': '#ef4444', 'heart': '#ef4444', 'star': '#facc15',
    'bolt': '#facc15', 'lightbulb': '#fde047', 'thermometer': '#ef4444', 'flame': '#f97316', 'radiator': '#f97316',
    'floor_heat': '#ef4444', 'house': '#60a5fa', 'person': '#a78bfa', 'phone': '#64748b', 'laptop': '#64748b', 'car': '#ef4444',
    'factory': '#94a3b8', 'gear': '#94a3b8', 'plug': '#64748b', 'battery': '#22c55e', 'chart': '#38bdf8', 'arrow': '#f97316',
    'globe': '#38bdf8', 'window': '#93c5fd', 'clock': '#f8fafc', 'question': '#facc15', 'exclamation': '#f97316',
}

_FONTS = {}


def _font(bold, px):
    px = max(6, int(px))
    k = (bold, px)
    if k not in _FONTS:
        _FONTS[k] = ImageFont.truetype(FONT_BOLD if bold else FONT_REG, px)
    return _FONTS[k]


# ------------------------------------------------------------------ spec checks

TYPES = {'text', 'shape', 'icon', 'heat', 'fill', 'bar', 'counter', 'arrow', 'emoji_row'}
ENTERS = {'none', 'fade', 'pop', 'slide_left', 'slide_right', 'slide_up', 'slide_down', 'draw', 'grow', 'typewriter'}
LOOPS = {None, 'pulse', 'float', 'spin', 'shake', 'wave', 'blink'}
SHAPES = {'rect', 'rounded', 'circle', 'ring', 'triangle', 'line', 'diamond'}


def num(v, name, lo=None, hi=None, default=None):
    if v is None:
        if default is None:
            raise UserError(f'{name} is required')
        return default
    try:
        v = float(v)
    except (TypeError, ValueError):
        raise UserError(f'{name} must be a number')
    if (lo is not None and v < lo) or (hi is not None and v > hi):
        raise UserError(f'{name} must be between {lo} and {hi}')
    return v


def check(spec):
    scenes = spec.get('scenes')
    if not isinstance(scenes, list) or not scenes:
        raise UserError('scenes: give at least one scene')
    if len(scenes) > MAX_SCENES:
        raise UserError(f'at most {MAX_SCENES} scenes')
    total = 0.0
    for si, s in enumerate(scenes):
        dur = num(s.get('seconds'), f'scene {si + 1} seconds', 0.5, 120)
        total += dur
        items = s.get('items') or []
        if len(items) > MAX_ITEMS:
            raise UserError(f'scene {si + 1}: at most {MAX_ITEMS} items')
        rgb(s.get('background') or spec.get('background') or '#0f172a')
        if s.get('background2'):
            rgb(s['background2'])
        for ii, it in enumerate(items):
            where = f'scene {si + 1} item {ii + 1}'
            t = it.get('type')
            if t not in TYPES:
                raise UserError(f'{where}: type must be one of {", ".join(sorted(TYPES))}')
            if it.get('enter', 'fade') not in ENTERS or it.get('exit', 'none') not in ENTERS:
                raise UserError(f'{where}: enter/exit must be one of {", ".join(sorted(ENTERS))}')
            if it.get('loop') not in LOOPS:
                raise UserError(f'{where}: loop must be one of pulse, float, spin, shake, wave, blink')
            for k in ('x', 'y'):
                if it.get(k) is not None:
                    num(it.get(k), f'{where} {k}', -0.5, 1.5)
            if t == 'text' and not str(it.get('text') or '').strip():
                raise UserError(f'{where}: text is empty')
            if t == 'icon' and it.get('name') not in ICONS:
                raise UserError(f'{where}: unknown icon "{it.get("name")}": use one of {", ".join(ICONS)}')
            if t == 'shape' and it.get('shape', 'rounded') not in SHAPES:
                raise UserError(f'{where}: shape must be one of {", ".join(sorted(SHAPES))}')
            if t == 'arrow':
                for k in ('x2', 'y2'):
                    num(it.get(k), f'{where} {k}', -0.5, 1.5)
            if t == 'emoji_row' and it.get('name') not in ICONS:
                raise UserError(f'{where}: emoji_row needs an icon name')
            for c in ('color', 'color2', 'stroke', 'box'):
                if it.get(c):
                    rgb(it[c])
            for kf in it.get('move') or []:
                num(kf.get('at'), f'{where} move.at', 0, 120)
    if total > MAX_SECONDS:
        raise UserError(f'the animation would be {total:.0f} s; the longest is {MAX_SECONDS} s')
    return total



# ------------------------------------------------------------------ automatic layout
# Items without x/y are placed by the renderer: top to bottom in the order given, icons next to each other share a row,
# heat sits on the icon before it, and if no item of the scene has `from`, they appear one after another.

def _est_h(it, W, H):
    """Rough height of an item as a fraction of the frame height."""
    s = min(W, H)
    t = it['type']
    if t == 'text' or t == 'counter':
        size = float(it.get('size', 0.07))
        chars = len(str(it.get('text') or 'x' * 8))
        per_line = max(4, int(float(it.get('max_width', 0.86)) * W / (size * s * 0.62)))
        lines = max(1, math.ceil(chars / per_line))
        return size * s * 1.3 * lines / H + (size * s * 0.9 / H if it.get('box') else 0)
    if t == 'icon':
        return float(it.get('size', 0.22)) * s / H
    if t == 'emoji_row':
        return float(it.get('size', 0.1)) * s / H
    if t == 'bar':
        return float(it.get('h', 0.07)) * s * 1.2 / H
    if t in ('fill', 'heat', 'shape'):
        return float(it.get('h', it.get('size', 0.3 if t != 'fill' else 0.5))) * s / H
    return 0.1


def _lum(c):
    r, g, b = (v / 255 for v in c)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def auto_colors(scene, spec):
    """Text without a colour is dark on a light background and white on a dark one (readable either way)."""
    c1 = rgb(scene.get('background') or spec.get('background') or '#0f172a')
    b2 = scene.get('background2') or spec.get('background2')
    lum = (_lum(c1) + _lum(rgb(b2))) / 2 if b2 else _lum(c1)
    if lum < 0.55:
        return
    for it in scene.get('items') or []:
        if it['type'] in ('text', 'counter') and not it.get('color') and not it.get('box'):
            it['color'] = '#0f172a'
        if it['type'] == 'bar' and not it.get('label_color'):
            it['label_color'] = '#0f172a'
        if it['type'] == 'arrow' and not it.get('color'):
            it['color'] = '#0f172a'


def auto_layout(scene, W, H):
    items = scene.get('items') or []
    free = [it for it in items if it.get('x') is None and it.get('y') is None and it['type'] != 'arrow']
    if not free:
        return
    rows = []  # each row: list of items side by side
    prev_icon_row = None
    for it in free:
        if it['type'] == 'heat' and prev_icon_row is not None:
            it['_on'] = prev_icon_row[-1]
            continue
        if it['type'] == 'icon' and rows and all(r['type'] == 'icon' for r in rows[-1]) and len(rows[-1]) < 3 and rows[-1] is prev_icon_row:
            rows[-1].append(it)
        else:
            rows.append([it])
        prev_icon_row = rows[-1] if it['type'] == 'icon' else None
    hs = [max(_est_h(it, W, H) for it in r) for r in rows]
    top, bottom = 0.1, 0.9
    gap = max(0.02, min(0.08, (bottom - top - sum(hs)) / max(1, len(rows) + 1)))
    total = sum(hs) + gap * (len(rows) - 1)
    if total > bottom - top:  # too much: shrink everything to fit
        k = (bottom - top) / total
        for r in rows:
            for it in r:
                for f in ('size', 'h', 'w'):
                    if it.get(f) is not None:
                        it[f] = float(it[f]) * k
                if it.get('size') is None and it['type'] in ('text', 'counter', 'icon', 'emoji_row'):
                    it['size'] = {'text': 0.07, 'counter': 0.07, 'icon': 0.22, 'emoji_row': 0.1}[it['type']] * k
        hs = [h * k for h in hs]
        gap *= k
        total = sum(hs) + gap * (len(rows) - 1)
    y = 0.5 - total / 2
    for r, h in zip(rows, hs):
        n = len(r)
        for i, it in enumerate(r):
            it['x'] = (i + 1) / (n + 1) if n > 1 else 0.5
            it['y'] = y + h / 2
        y += h + gap
    for it in free:
        on = it.pop('_on', None)
        if on is not None:
            s = min(W, H)
            isz = float(on.get('size', 0.22))
            it.setdefault('w', isz * 0.9)
            it.setdefault('h', isz * 1.0)
            it['x'] = on['x']
            it['y'] = on['y'] - isz * s / H * 0.3
    # one after another when the scene gives no timing
    if not any(it.get('from') is not None for it in items):
        dur = float(scene['seconds'])
        step = min(0.7, dur * 0.5 / max(1, len(items)))
        for i, it in enumerate(items):
            it['from'] = round(i * step, 2)
            if it['type'] == 'icon' and 'enter' not in it:
                it['enter'] = 'pop'

# ------------------------------------------------------------------ drawing

class Frame:
    def __init__(self, w, h):
        self.w, self.h = w * SS, h * SS
        self.s = min(self.w, self.h)


def background(fr, scene, spec):
    c1 = rgb(scene.get('background') or spec.get('background') or '#0f172a')
    c2 = rgb(scene.get('background2') or spec.get('background2')) if (scene.get('background2') or spec.get('background2')) else mixc(c1, (0, 0, 0), 0.35)
    img = Image.new('RGB', (1, 256))
    for y in range(256):
        img.putpixel((0, y), mixc(c1, c2, y / 255))
    return img.resize((fr.w, fr.h), Image.BILINEAR)


def item_state(it, t, dur):
    """Visibility and transform of an item at scene time t: dict(op, dx, dy, sc, rot, prog) or None."""
    t0 = float(it.get('from', 0))
    t1 = float(it.get('to', dur))
    if t < t0 or t > t1:
        return None
    din = float(it.get('enter_seconds', 0.6))
    dout = float(it.get('exit_seconds', 0.5))
    en, ex = it.get('enter', 'fade'), it.get('exit', 'none')
    st = {'op': 1.0, 'dx': 0.0, 'dy': 0.0, 'sc': 1.0, 'rot': 0.0, 'prog': 1.0}
    k = clamp((t - t0) / din) if din > 0 else 1.0
    if en != 'none' and k < 1:
        e = ease(k)
        if en == 'fade':
            st['op'] = e
        elif en == 'pop':
            st['sc'] = max(0.01, ease_out_back(k)); st['op'] = clamp(k * 3)
        elif en in ('slide_left', 'slide_right', 'slide_up', 'slide_down'):
            d = 1 - e
            st['dx'] = {'slide_left': 0.35, 'slide_right': -0.35}.get(en, 0) * d
            st['dy'] = {'slide_up': 0.35, 'slide_down': -0.35}.get(en, 0) * d
            st['op'] = clamp(k * 2)
        elif en in ('draw', 'grow', 'typewriter'):
            st['prog'] = e
    if ex != 'none' and t > t1 - dout:
        k2 = clamp((t1 - t) / dout)
        e = ease(k2)
        if ex == 'fade':
            st['op'] *= e
        elif ex == 'pop':
            st['sc'] *= max(0.01, e)
        elif ex in ('slide_left', 'slide_right', 'slide_up', 'slide_down'):
            d = 1 - e
            st['dx'] += {'slide_left': -0.35, 'slide_right': 0.35}.get(ex, 0) * d
            st['dy'] += {'slide_up': -0.35, 'slide_down': 0.35}.get(ex, 0) * d
            st['op'] *= e
        elif ex in ('draw', 'grow', 'typewriter'):
            st['prog'] *= e
    # keyframes: move: [{at, x, y, scale, rotate, opacity}] eased between neighbours
    base = {'x': float(it.get('x', 0.5)), 'y': float(it.get('y', 0.5)), 'scale': 1.0, 'rotate': float(it.get('rotate', 0)), 'opacity': 1.0}
    cur = dict(base)
    kfs = sorted(it.get('move') or [], key=lambda q: float(q['at']))
    if kfs:
        prev = {'at': t0, **base}
        for q in kfs:
            q = {**prev, **{k_: float(v) for k_, v in q.items() if k_ in ('at', 'x', 'y', 'scale', 'rotate', 'opacity')}}
            if t <= q['at']:
                span = max(1e-6, q['at'] - prev['at'])
                e = ease((t - prev['at']) / span)
                for k_ in ('x', 'y', 'scale', 'rotate', 'opacity'):
                    cur[k_] = prev[k_] + (q[k_] - prev[k_]) * e
                break
            prev = q
        else:
            cur = {k_: prev[k_] for k_ in cur}
    st['x'] = cur['x'] + st['dx']
    st['y'] = cur['y'] + st['dy']
    st['sc'] *= cur['scale']
    st['rot'] += cur['rotate']
    st['op'] *= clamp(cur['opacity'])
    lp = it.get('loop')
    if lp == 'pulse':
        st['sc'] *= 1 + 0.06 * math.sin(t * 2 * math.pi / 1.4)
    elif lp == 'float':
        st['y'] += 0.012 * math.sin(t * 2 * math.pi / 2.2)
    elif lp == 'spin':
        st['rot'] += t * 90
    elif lp == 'shake':
        st['x'] += 0.004 * math.sin(t * 40)
    elif lp == 'wave':
        st['rot'] += 6 * math.sin(t * 2 * math.pi / 1.6)
    elif lp == 'blink':
        st['op'] *= 0.35 + 0.65 * (0.5 + 0.5 * math.cos(t * 2 * math.pi / 1.2))
    return st


def layer_for(fr, size_px):
    n = int(max(8, size_px))
    return Image.new('RGBA', (n, n), (0, 0, 0, 0))


def paste(fr, img, layer, st, cx, cy):
    """Scale/rotate the item's own layer and alpha-composite it centred at (cx, cy) with opacity."""
    if st['op'] <= 0.003:
        return
    lw, lh = layer.size
    sc = st['sc']
    if abs(sc - 1) > 1e-3:
        layer = layer.resize((max(1, int(lw * sc)), max(1, int(lh * sc))), Image.BILINEAR)
    if abs(st['rot']) > 0.05:
        layer = layer.rotate(-st['rot'], resample=Image.BILINEAR, expand=True)
    if st['op'] < 0.999:
        a = layer.getchannel('A').point(lambda v: int(v * st['op']))
        layer.putalpha(a)
    lw, lh = layer.size
    img.alpha_composite(layer, (int(cx - lw / 2), int(cy - lh / 2)))


def draw_text(fr, it, st):
    txt = str(it['text'])
    size = float(it.get('size', 0.07)) * fr.s
    font = _font(it.get('bold', True), size)
    maxw = float(it.get('max_width', 0.86)) * fr.w
    # wrap words to max width
    words, lines, line = txt.split(), [], ''
    for wd in words:
        cand = (line + ' ' + wd).strip()
        if font.getlength(cand) <= maxw or not line:
            line = cand
        else:
            lines.append(line)
            line = wd
    if line:
        lines.append(line)
    if it.get('enter') == 'typewriter' and st['prog'] < 1:
        n = int(len(' '.join(lines)) * st['prog'])
        out, c = [], 0
        for ln in lines:
            out.append(ln[:max(0, n - c)])
            c += len(ln) + 1
        lines = out
    asc, desc = font.getmetrics()
    lh = (asc + desc) * 1.15
    tw = max([font.getlength(l) for l in lines] + [1])
    th = lh * len(lines)
    pad = size * 0.45 if it.get('box') else size * 0.1
    layer = Image.new('RGBA', (int(tw + pad * 2 + 4), int(th + pad * 2 + 4)), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    if it.get('box'):
        d.rounded_rectangle([0, 0, layer.size[0] - 1, layer.size[1] - 1], radius=size * 0.5, fill=rgb(it['box']) + (235,))
    col = rgb(it.get('color'), '#ffffff')
    for i, ln in enumerate(lines):
        y = pad + i * lh
        x = pad + (tw - font.getlength(ln)) / 2
        if not it.get('box') and _lum(col) > 0.5:
            d.text((x + size * 0.04, y + size * 0.05), ln, font=font, fill=(0, 0, 0, 110))
        d.text((x, y), ln, font=font, fill=col)
    return layer


def draw_shape(fr, it, st):
    w = float(it.get('w', it.get('size', 0.2))) * fr.s
    h = float(it.get('h', it.get('size', 0.2))) * fr.s
    kind = it.get('shape', 'rounded')
    col = rgb(it.get('color'), '#3b82f6')
    sw = max(2, float(it.get('stroke_width', 0.01)) * fr.s)
    pad = sw * 2
    layer = Image.new('RGBA', (int(w + pad * 2), int(h + pad * 2)), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    bx = [pad, pad, pad + w, pad + h]
    prog = st['prog']
    fill = col + (255,) if not it.get('outline') else None
    outline = rgb(it['stroke']) if it.get('stroke') else (col if it.get('outline') else None)
    if kind == 'rect':
        bx2 = [bx[0], bx[1], bx[0] + w * prog, bx[3]]
        d.rectangle(bx2, fill=fill, outline=outline, width=int(sw))
    elif kind == 'rounded':
        bx2 = [bx[0], bx[1], bx[0] + max(1, w * prog), bx[3]]
        d.rounded_rectangle(bx2, radius=min(w, h) * float(it.get('radius', 0.18)), fill=fill, outline=outline, width=int(sw))
    elif kind == 'circle':
        d.ellipse(bx, fill=fill, outline=outline, width=int(sw))
    elif kind == 'ring':
        d.arc(bx, -90, -90 + 360 * prog, fill=col, width=int(sw * 2))
    elif kind == 'triangle':
        d.polygon([(pad + w / 2, pad), (pad + w, pad + h), (pad, pad + h)], fill=fill, outline=outline)
    elif kind == 'diamond':
        d.polygon([(pad + w / 2, pad), (pad + w, pad + h / 2), (pad + w / 2, pad + h), (pad, pad + h / 2)], fill=fill, outline=outline)
    elif kind == 'line':
        d.line([(pad, pad + h / 2), (pad + w * prog, pad + h / 2)], fill=col, width=int(sw))
    return layer


def draw_icon(fr, it, st):
    size = float(it.get('size', 0.22)) * fr.s
    layer = layer_for(fr, size)
    d = ImageDraw.Draw(layer)
    col = rgb(it.get('color'), ICON_COLORS.get(it['name'], '#f97316'))
    if it.get('badge'):
        d.ellipse([0, 0, size - 1, size - 1], fill=rgb(it['badge']) + (255,))
        m = size * 0.2
        _icon(d, it['name'], (m, m, size - m, size - m), col, size * 0.045)
    else:
        _icon(d, it['name'], (0, 0, size, size), col, size * 0.06)
    if st['prog'] < 1:  # draw / grow: reveal from the bottom up
        a = layer.getchannel('A')
        cut = int(size * (1 - st['prog']))
        a.paste(0, (0, 0, layer.size[0], cut))
        layer.putalpha(a)
    return layer


def draw_heat(fr, it, st, t, seed):
    """Rising (or spreading) particles: warm air from a radiator, heat from a floor, steam, smoke."""
    w = float(it.get('w', 0.3)) * fr.s
    h = float(it.get('h', 0.4)) * fr.s
    layer = Image.new('RGBA', (int(w), int(h)), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    c1 = rgb(it.get('color'), '#f97316')
    c2 = rgb(it.get('color2'), '#facc15')
    n = int(clamp(float(it.get('intensity', 0.6)), 0.05, 1) * 70)
    direction = it.get('direction', 'up')
    rnd = random.Random(seed)
    speed = float(it.get('speed', 0.35))
    for i in range(n):
        ph = rnd.random()
        x0 = rnd.random()
        life = ((t * speed) + ph) % 1.0
        if direction == 'up':
            px = (x0 + 0.04 * math.sin((life * 6 + i) * 1.3)) * w
            py = (1 - life) * h
        elif direction == 'down':
            px = (x0 + 0.04 * math.sin((life * 6 + i) * 1.3)) * w
            py = life * h
        else:  # out: from the left edge to the right
            py = (x0 + 0.04 * math.sin((life * 6 + i) * 1.3)) * h
            px = life * w
        r = fr.s * (0.006 + 0.014 * (1 - life)) * float(it.get('particle', 1))
        alpha = int(255 * math.sin(math.pi * life) * st['prog'])
        col = mixc(c1, c2, life)
        d.ellipse([px - r, py - r, px + r, py + r], fill=col + (alpha,))
    return layer


def draw_fill(fr, it, st, t):
    """A box that fills with a colour gradient (heat in a room, water level, progress): level 0..1 animates to `level`."""
    w = float(it.get('w', 0.5)) * fr.s
    h = float(it.get('h', 0.5)) * fr.s
    layer = Image.new('RGBA', (int(w), int(h)), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    c1 = rgb(it.get('color'), '#ef4444')
    c2 = rgb(it.get('color2'), '#3b82f6')
    level = clamp(float(it.get('level', 1))) * st['prog']
    direction = it.get('direction', 'up')
    steps = 48
    for i in range(steps):
        k = i / (steps - 1)
        if k > level:
            break
        col = mixc(c1, c2, k)
        if direction == 'up':
            y1 = h * (1 - k)
            d.rectangle([0, y1 - h / steps - 1, w, y1], fill=col + (int(255 * float(it.get('alpha', 0.85))),))
        elif direction == 'down':
            y0 = h * k
            d.rectangle([0, y0, w, y0 + h / steps + 1], fill=col + (int(255 * float(it.get('alpha', 0.85))),))
        else:
            x0 = w * k
            d.rectangle([x0, 0, x0 + w / steps + 1, h], fill=col + (int(255 * float(it.get('alpha', 0.85))),))
    if it.get('stroke'):
        d.rectangle([0, 0, w - 1, h - 1], outline=rgb(it['stroke']), width=max(2, int(fr.s * 0.006)))
    return layer


def draw_bar(fr, it, st):
    w = float(it.get('w', 0.6)) * fr.s
    h = float(it.get('h', 0.07)) * fr.s
    val = clamp(float(it.get('value', 50)) / float(it.get('max', 100)))
    label = str(it.get('label') or '')
    font = _font(True, h * 0.55)
    lw = font.getlength(label) + h * 0.4 if label else 0
    w = min(w, fr.w * 0.92 - lw - h * 3)
    layer = Image.new('RGBA', (int(lw + w + h * 3), int(h * 1.2)), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    if label:
        d.text((0, h * 0.6), label, font=font, fill=rgb(it.get('label_color'), '#ffffff'), anchor='lm')
    d.rounded_rectangle([lw, 0, lw + w, h], radius=h / 2, fill=(255, 255, 255, 40))
    v = val * st['prog']
    if v > 0.01:
        d.rounded_rectangle([lw, 0, lw + max(h, w * v), h], radius=h / 2, fill=rgb(it.get('color'), '#22c55e'))
    if it.get('show_value', True):
        num_txt = f"{float(it.get('value', 50)) * st['prog']:.0f}{it.get('suffix', '')}"
        d.text((lw + w + h * 0.3, h * 0.6), num_txt, font=font, fill=rgb(it.get('label_color'), '#ffffff'), anchor='lm')
    return layer


def draw_counter(fr, it, st):
    a, b = float(it.get('start', 0)), float(it.get('end', 100))
    v = a + (b - a) * ease(st['prog_count'])
    dec = int(it.get('decimals', 0))
    txt = f"{it.get('prefix', '')}{v:,.{dec}f}{it.get('suffix', '')}"
    return draw_text(fr, {**it, 'text': txt, 'enter': 'none'}, {**st, 'prog': 1})


def draw_arrow(fr, img, it, st):
    x1, y1 = float(it.get('x', 0.3)) * fr.w, float(it.get('y', 0.5)) * fr.h
    x2, y2 = float(it['x2']) * fr.w, float(it['y2']) * fr.h
    k = st['prog']
    xe, ye = x1 + (x2 - x1) * k, y1 + (y2 - y1) * k
    col = rgb(it.get('color'), '#ffffff')
    sw = max(3, float(it.get('stroke_width', 0.012)) * fr.s)
    layer = Image.new('RGBA', (fr.w, fr.h), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    if it.get('dashed'):
        L = math.hypot(xe - x1, ye - y1)
        seg = sw * 3
        i = 0
        while i * seg < L:
            a0, a1 = i * seg / max(L, 1), min(1, (i * seg + seg * 0.6) / max(L, 1))
            d.line([(x1 + (xe - x1) * a0, y1 + (ye - y1) * a0), (x1 + (xe - x1) * a1, y1 + (ye - y1) * a1)], fill=col, width=int(sw))
            i += 1
    else:
        d.line([(x1, y1), (xe, ye)], fill=col, width=int(sw))
    if k > 0.05:
        ang = math.atan2(ye - y1, xe - x1)
        hl = sw * 3.2
        pts = [(xe, ye), (xe - hl * math.cos(ang - 0.45), ye - hl * math.sin(ang - 0.45)), (xe - hl * math.cos(ang + 0.45), ye - hl * math.sin(ang + 0.45))]
        d.polygon(pts, fill=col)
    if st['op'] < 0.999:
        layer.putalpha(layer.getchannel('A').point(lambda v: int(v * st['op'])))
    img.alpha_composite(layer)


def draw_emoji_row(fr, it, st):
    """A row of the same icon (e.g. 5 coins = cost): `count` of them, `filled` coloured, the rest grey."""
    size = float(it.get('size', 0.1)) * fr.s
    count = int(clamp(float(it.get('count', 5)), 1, 12))
    filled = float(it.get('filled', count))
    gap = size * 0.25
    layer = Image.new('RGBA', (int(count * size + (count - 1) * gap), int(size)), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    shown = count * st['prog']
    for i in range(count):
        if i >= shown:
            break
        col = rgb(it.get('color'), '#facc15') if i < filled else (75, 85, 99)
        x0 = i * (size + gap)
        _icon(d, it['name'], (x0, 0, x0 + size, size), col, size * 0.06)
    return layer


def render_scene_frame(fr, spec, scene, si, t, bg):
    img = bg.convert('RGBA')
    dur = float(scene['seconds'])
    for ii, it in enumerate(scene.get('items') or []):
        st = item_state(it, t, dur)
        if not st or st['op'] <= 0.003:
            continue
        typ = it['type']
        cx, cy = st['x'] * fr.w, st['y'] * fr.h
        if typ == 'arrow':
            draw_arrow(fr, img, it, st)
            continue
        if typ == 'text':
            layer = draw_text(fr, it, st)
        elif typ == 'shape':
            layer = draw_shape(fr, it, st)
        elif typ == 'icon':
            layer = draw_icon(fr, it, st)
        elif typ == 'heat':
            layer = draw_heat(fr, it, st, t, si * 1000 + ii)
        elif typ == 'fill':
            layer = draw_fill(fr, it, st, t)
        elif typ == 'bar':
            layer = draw_bar(fr, it, st)
        elif typ == 'counter':
            t0 = float(it.get('from', 0))
            st['prog_count'] = clamp((t - t0) / max(0.1, float(it.get('count_seconds', 1.5))))
            layer = draw_counter(fr, it, st)
        elif typ == 'emoji_row':
            layer = draw_emoji_row(fr, it, st)
        else:
            continue
        paste(fr, img, layer, st, cx, cy)
    return img


_G = {}


def _frame(f):
    """One output frame (rgb24 bytes). Pure function of the frame number: safe in worker processes."""
    spec, fr, scenes, bgs, starts, w, h = (_G[k] for k in ('spec', 'fr', 'scenes', 'bgs', 'starts', 'w', 'h'))
    tt = f / FPS
    si = max(i for i, s0 in enumerate(starts) if s0 <= tt + 1e-9)
    t = tt - starts[si]
    img = render_scene_frame(fr, spec, scenes[si], si, t, bgs[si])
    tr = float(scenes[si].get('transition_seconds', 0.4))
    if si > 0 and scenes[si].get('transition', 'fade') == 'fade' and t < tr:
        prev = render_scene_frame(fr, spec, scenes[si - 1], si - 1, float(scenes[si - 1]['seconds']) - 1e-3, bgs[si - 1])
        img = Image.blend(prev, img, ease(t / tr))
    return img.convert('RGB').resize((w, h), Image.LANCZOS).tobytes()


def render(spec, out, w, h, workers=2):
    total = check(spec)
    fr = Frame(w, h)
    scenes = spec['scenes']
    for sc in scenes:
        auto_layout(sc, w, h)
        auto_colors(sc, spec)
    starts, acc = [], 0.0
    for s in scenes:
        starts.append(acc)
        acc += float(s['seconds'])
    _G.update(spec=spec, fr=fr, scenes=scenes, bgs=[background(fr, s, spec) for s in scenes], starts=starts, w=w, h=h)
    nframes = int(round(total * FPS))
    ff = subprocess.Popen(['ffmpeg', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}', '-r', str(FPS),
                           '-i', '-', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
                           '-f', 'mp4', out], stdin=subprocess.PIPE)
    last = -1

    def emit(i, buf):
        nonlocal last
        ff.stdin.write(buf)
        p = int(100 * (i + 1) / nframes)
        if p != last:
            print(f'PROGRESS {p}', flush=True)
            last = p
    try:
        if workers > 1:
            import multiprocessing as mp
            with mp.get_context('fork').Pool(workers) as pool:
                for i, buf in enumerate(pool.imap(_frame, range(nframes), chunksize=4)):
                    emit(i, buf)
        else:
            for i in range(nframes):
                emit(i, _frame(i))
        ff.stdin.close()
        if ff.wait() != 0:
            raise RuntimeError('ffmpeg failed')
    finally:
        if ff.poll() is None:
            ff.kill()
    return {'seconds': round(total, 2), 'frames': nframes}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--spec')
    ap.add_argument('--out')
    ap.add_argument('--width', type=int, default=1280)
    ap.add_argument('--height', type=int, default=720)
    ap.add_argument('--check')
    ap.add_argument('--workers', type=int, default=int(os.environ.get('MOTION_WORKERS', '2')))
    a = ap.parse_args()
    try:
        if a.check:
            spec = json.load(open(a.check, encoding='utf-8'))
            print('RESULT ' + json.dumps({'seconds': round(check(spec), 2)}), flush=True)
            return
        spec = json.load(open(a.spec, encoding='utf-8'))
        r = render(spec, a.out, a.width, a.height, max(1, a.workers))
        print('RESULT ' + json.dumps(r), flush=True)
    except UserError as e:
        print(f'ERROR: {e}', file=sys.stderr, flush=True)
        sys.exit(2)


if __name__ == '__main__':
    main()
