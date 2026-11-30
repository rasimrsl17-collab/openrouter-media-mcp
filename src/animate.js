// Cutout ("paper puppet") animation without any video model.
//
// One scene = a background image + up to 3 characters drawn on a flat green background.
// The green is keyed out, each character becomes a card that walks, runs, jumps, falls,
// floats or trembles over the background, with a contact shadow, and a moving camera
// (push-in, pan, impact shake). Rendered frame by frame with sharp, encoded with ffmpeg.
// Cost: CPU only.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { W, H, StudioError } from './studio.js';
import { config } from './config.js';

// --- rig service ---
// Skeleton animation (AnimatedDrawings) from the optional rig service: the character's arms, legs and
// body bend like a real cartoon. Frames come back transparent and are cached per picture/motion/length.
export const RIG_MOTIONS = ['walk', 'wave', 'jump', 'dab', 'jumping_jacks', 'dance'];
const rigCache = new Map();
export async function rigFrames(file, motion, seconds) {
  const key = `${file}|${motion}|${seconds.toFixed(2)}`;
  if (rigCache.has(key)) return rigCache.get(key);
  const res = await fetch(`${config.rigServiceUrl}/animate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: fs.readFileSync(file).toString('base64'), motion, seconds }),
    signal: AbortSignal.timeout(240_000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !Array.isArray(j.frames) || !j.frames.length) throw new Error(j.error || `rig service HTTP ${res.status}`);
  const frames = [];
  for (const b64 of j.frames) {
    const { data, info } = await sharp(Buffer.from(b64, 'base64')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    frames.push({ data, w: info.width, h: info.height });
  }
  const out = { fps: j.fps || 30, groundY: j.ground_y, charH: j.char_height || frames[0].h, frames };
  if (rigCache.size > 20) rigCache.delete(rigCache.keys().next().value);
  rigCache.set(key, out);
  return out;
}
// --- end rig service ---

const FPS = 30;
const PAD = 1.15; // the canvas is larger than the frame so the camera can move
const CW = Math.round(W * PAD);
const CH = Math.round(H * PAD);
const GROUND = 0.84; // feet line, fraction of canvas height

export const MOTIONS = [
  'idle',
  'talk',
  'walk_in_from_left',
  'walk_in_from_right',
  'walk_out_to_left',
  'walk_out_to_right',
  'run_left_to_right',
  'run_right_to_left',
  'jump',
  'fall',
  'tremble',
  'pop_in',
  'float',
  'fly_left_to_right',
  'fly_right_to_left',
];
export const CAMERAS = ['push_in', 'pull_out', 'pan_left', 'pan_right', 'static'];
const POSITIONS = { left: 0.28, center: 0.5, right: 0.72 };

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const easeOut = (t) => 1 - (1 - t) ** 3;
const easeIn = (t) => t * t * t;
const smooth = (t) => t * t * (3 - 2 * t);

/** Keys out a flat green background. Returns { data (RGBA), width, height } trimmed to the character. */
export async function keyCharacter(file) {
  const { data, info } = await sharp(file)
    .resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  // Background colour = median of the border pixels. Image models rarely give pure #00FF00:
  // mint, teal or dark green backgrounds are common, so key by distance to the real colour.
  const rs = [];
  const gs = [];
  const bs = [];
  const step = Math.max(1, Math.floor((width + height) / 400));
  const sample = (x, y) => {
    const i = (y * width + x) * 4;
    rs.push(data[i]);
    gs.push(data[i + 1]);
    bs.push(data[i + 2]);
  };
  for (let x = 0; x < width; x += step) {
    sample(x, 0);
    sample(x, height - 1);
  }
  for (let y = 0; y < height; y += step) {
    sample(0, y);
    sample(width - 1, y);
  }
  const med = (a) => a.sort((p, q) => p - q)[a.length >> 1];
  const br = med(rs);
  const bg = med(gs);
  const bb = med(bs);
  const greenBg = bg - Math.max(br, bb) > 25;
  let keyed = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const dist = Math.sqrt((r - br) ** 2 + (g - bg) ** 2 + (b - bb) ** 2);
      let a = data[i + 3];
      // close to the background colour -> transparent; soft edge between 45 and 95
      const k = clamp((95 - dist) / 50, 0, 1);
      if (k > 0) {
        a = Math.round(a * (1 - k));
        if (k > 0.5) keyed++;
      }
      // remove green spill on the edges of the character
      if (greenBg && a > 0 && g > Math.max(r, b)) data[i + 1] = Math.max(r, b) + Math.round((g - Math.max(r, b)) * 0.25);
      data[i + 3] = a;
      if (a > 24) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (keyed < width * height * 0.12) {
    throw new StudioError(
      'A character image has no plain flat background. Generate each character alone, full body, on a plain bright green (#00FF00) background.',
    );
  }
  if (maxX < minX || maxY < minY) throw new StudioError('A character image is empty after removing the green background.');
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) data.copy(out, y * w * 4, ((minY + y) * width + minX) * 4, ((minY + y) * width + maxX + 1) * 4);
  // where the figure sits in the picture (quality checks: a body cut off at an edge, a tiny figure)
  return { data: out, width: w, height: h, box: { minX, minY, maxX, maxY, width, height } };
}

/** Where a character is (foot point), how it is turned and squashed, at local time t. */
function pose(motion, t, dur, baseX, h) {
  let x = baseX;
  let lift = 0; // pixels above the ground
  let angle = 0; // degrees, clockwise, pivot at the feet
  let sx = 1;
  let sy = 1;
  let scale = 1;
  let visible = t >= 0;
  let gait = 0; // steps per second while the legs move (0 = standing)
  let talking = false;
  const breathe = () => {
    sy *= 1 + 0.012 * Math.sin((2 * Math.PI * t) / 2.2);
    angle += 1.2 * Math.sin((2 * Math.PI * t) / 3.1);
  };
  const stride = (freq, bob, tilt) => {
    gait = freq;
    lift += Math.abs(Math.sin(Math.PI * freq * t)) * bob * h;
    angle += tilt * Math.sin(Math.PI * freq * t);
  };
  const off = 0.62 * CW;
  switch (motion) {
    case 'talk':
      talking = true;
      breathe();
      lift += Math.abs(Math.sin(2 * Math.PI * 2.4 * t)) * 0.012 * h;
      angle += 1.5 * Math.sin(2 * Math.PI * 1.2 * t);
      break;
    case 'walk_in_from_left':
    case 'walk_in_from_right': {
      const dir = motion.endsWith('left') ? -1 : 1;
      const T = Math.min(2.4, dur * 0.65);
      const p = clamp(t / T, 0, 1);
      x = baseX + dir * off * (1 - easeOut(p));
      if (p < 1) stride(2.2, 0.035, 3);
      else breathe();
      break;
    }
    case 'walk_out_to_left':
    case 'walk_out_to_right': {
      const dir = motion.endsWith('left') ? -1 : 1;
      const T = Math.min(2.6, dur * 0.8);
      const start = Math.max(0, dur - T - 0.2);
      const p = clamp((t - start) / T, 0, 1);
      x = baseX + dir * off * easeIn(p);
      if (p > 0) stride(2.2, 0.035, 3);
      else breathe();
      break;
    }
    case 'run_left_to_right':
    case 'run_right_to_left': {
      const dir = motion === 'run_left_to_right' ? 1 : -1;
      const p = clamp(t / dur, 0, 1);
      x = CW / 2 + dir * (p - 0.5) * (CW + 0.9 * h);
      stride(4.2, 0.06, 2);
      angle += dir * 8;
      break;
    }
    case 'fly_left_to_right':
    case 'fly_right_to_left': {
      const dir = motion === 'fly_left_to_right' ? 1 : -1;
      const p = clamp(t / dur, 0, 1);
      x = CW / 2 + dir * (p - 0.5) * (CW + 0.9 * h);
      lift += 0.3 * CH + 0.03 * CH * Math.sin(2 * Math.PI * 0.8 * t);
      angle += dir * 6 + 3 * Math.sin(2 * Math.PI * 0.8 * t);
      break;
    }
    case 'jump': {
      const t0 = 0.35;
      const T = 0.75;
      if (t > t0 - 0.15 && t < t0) sy *= 0.9; // crouch
      const p = (t - t0) / T;
      if (p >= 0 && p <= 1) {
        lift += 4 * p * (1 - p) * 0.3 * h;
        sy *= 1.06;
      } else if (p > 1 && p < 1.25) sy *= 0.93; // landing squash
      else breathe();
      break;
    }
    case 'fall': {
      const t0 = 0.4;
      const p = clamp((t - t0) / 0.38, 0, 1);
      if (p === 0) breathe();
      angle += 86 * easeIn(p);
      break;
    }
    case 'tremble':
      x += 0.007 * CW * Math.sin(2 * Math.PI * 11 * t);
      angle += 1.5 * Math.sin(2 * Math.PI * 9 * t);
      break;
    case 'pop_in': {
      const p = clamp(t / 0.38, 0, 1);
      scale = p < 1 ? Math.max(0.01, easeOut(p) * (1 + 0.12 * Math.sin(Math.PI * p))) : 1;
      if (p >= 1) breathe();
      break;
    }
    case 'float':
      lift += 0.05 * h + 0.03 * h * Math.sin((2 * Math.PI * t) / 2);
      angle += 2.5 * Math.sin((2 * Math.PI * t) / 2.6);
      break;
    default: // idle
      breathe();
  }
  // leg phase -1..1: one leg forward, then the other
  const legs = gait ? Math.sin(Math.PI * gait * t) : 0;
  // overlapping action: the head follows the body a little late; talking adds small nods
  let head = 0;
  if (gait) head = Math.sin(Math.PI * gait * t - 0.9);
  else if (talking) head = 0.7 * Math.sin(2 * Math.PI * 1.7 * t) * Math.sin(2 * Math.PI * 0.45 * t);
  else head = 0.25 * Math.sin((2 * Math.PI * t) / 2.6);
  return { x, lift, angle, sx: sx * scale, sy: sy * scale, visible, gait, legs, talking, head };
}

/**
 * Paper-puppet legs: the lower part of the card is split in a left and a right half that swing
 * from the hip in opposite directions (amount = horizontal shift per pixel below the hip).
 */
function swingLegs(data, w, h, amount) {
  const hip = Math.round(h * 0.58);
  const pad = Math.ceil(Math.abs(amount) * (h - hip)) + 1;
  const ow = w + 2 * pad;
  const out = Buffer.alloc(ow * h * 4);
  const put = (x, y, si) => {
    if (x < 0 || x >= ow) return;
    const di = (y * ow + x) * 4;
    const a = data[si + 3];
    if (a === 0) return;
    if (a === 255 || out[di + 3] === 0) data.copy(out, di, si, si + 4);
    else {
      const k = a / 255;
      for (let c = 0; c < 3; c++) out[di + c] = out[di + c] + (data[si + c] - out[di + c]) * k;
      out[di + 3] = Math.max(out[di + 3], a);
    }
  };
  for (let y = 0; y < hip; y++) data.copy(out, (y * ow + pad) * 4, y * w * 4, (y + 1) * w * 4);
  const mid = w >> 1;
  // back leg first, front leg on top
  for (const half of amount >= 0 ? [1, 0] : [0, 1]) {
    for (let y = hip; y < h; y++) {
      const d = Math.round(amount * (y - hip)) * (half === 0 ? 1 : -1);
      const x0 = half === 0 ? 0 : mid;
      const x1 = half === 0 ? mid : w;
      for (let x = x0; x < x1; x++) put(x + pad + d, y, (y * w + x) * 4);
    }
  }
  return { data: out, width: ow, height: h };
}

/** Shifts the head (top of the card) sideways by dx px, blending smoothly into the neck. */
function swayHead(img, dx) {
  const { data, width: w, height: h } = img;
  const pad = Math.ceil(Math.abs(dx)) + 1;
  const ow = w + 2 * pad;
  const out = Buffer.alloc(ow * h * 4);
  const neck0 = Math.round(h * 0.26);
  const neck1 = Math.round(h * 0.4);
  for (let y = 0; y < h; y++) {
    const k = y <= neck0 ? 1 : y >= neck1 ? 0 : 1 - (y - neck0) / (neck1 - neck0);
    const d = Math.round(dx * k);
    data.copy(out, (y * ow + pad + d) * 4, y * w * 4, (y + 1) * w * 4);
  }
  return { data: out, width: ow, height: h };
}

/** Alpha-blends an RGBA image into the RGB canvas at (left, top), clipped to the canvas. */
function blend(canvas, img, iw, ih, left, top, opacity = 1) {
  const x0 = Math.max(0, left);
  const y0 = Math.max(0, top);
  const x1 = Math.min(CW, left + iw);
  const y1 = Math.min(CH, top + ih);
  for (let y = y0; y < y1; y++) {
    let si = ((y - top) * iw + (x0 - left)) * 4;
    let di = (y * CW + x0) * 3;
    for (let x = x0; x < x1; x++, si += 4, di += 3) {
      const a = (img[si + 3] * opacity) / 255;
      if (a <= 0) continue;
      if (a >= 1) {
        canvas[di] = img[si];
        canvas[di + 1] = img[si + 1];
        canvas[di + 2] = img[si + 2];
      } else {
        canvas[di] += (img[si] - canvas[di]) * a;
        canvas[di + 1] += (img[si + 1] - canvas[di + 1]) * a;
        canvas[di + 2] += (img[si + 2] - canvas[di + 2]) * a;
      }
    }
  }
}

async function shadowImage(w) {
  const sw = Math.max(8, Math.round(w));
  const sh = Math.max(4, Math.round(w * 0.16));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${sw}" height="${sh}"><defs><filter id="f"><feGaussianBlur stdDeviation="${(sh / 7).toFixed(1)}"/></filter></defs><ellipse cx="${sw / 2}" cy="${sh / 2}" rx="${sw * 0.42}" ry="${sh * 0.3}" fill="rgb(25,12,35)" fill-opacity="0.42" filter="url(#f)"/></svg>`;
  const { data, info } = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

function cameraView(camera, t, dur, shakes) {
  const p = smooth(clamp(t / dur, 0, 1));
  let zoom = 1; // 1 = the 1080x1920 frame
  let cx = CW / 2;
  let cy = CH / 2;
  const room = (CW - W) / 2 - 4;
  if (camera === 'push_in') zoom = 1 + 0.12 * p;
  else if (camera === 'pull_out') zoom = 1.12 - 0.12 * p;
  else if (camera === 'pan_left') cx = CW / 2 + room * (1 - 2 * p);
  else if (camera === 'pan_right') cx = CW / 2 - room * (1 - 2 * p);
  else zoom = 1 + 0.035 * p; // "static" still creeps in a little
  const vw = W / zoom;
  const vh = H / zoom;
  if (zoom > 1) cy = CH / 2 - (CH - vh) * 0.08; // push toward the upper middle (faces)
  // impact shakes: flip sign every frame, decay over 7 frames
  for (const s of shakes) {
    const f = Math.round((t - s) * FPS);
    if (f >= 0 && f < 7) {
      const amp = 22 * (1 - f / 7);
      cx += (f % 2 ? -1 : 1) * amp;
      cy += (f % 2 ? 1 : -1) * amp * 0.6;
    }
  }
  const left = Math.round(clamp(cx - vw / 2, 0, CW - vw));
  const top = Math.round(clamp(cy - vh / 2, 0, CH - vh));
  return { left, top, width: Math.round(vw), height: Math.round(vh) };
}


// ---------- Revideo render service --------------------------------------------------
// The puppet is cut into head, torso and two legs here (with soft edges so the joints do not show);
// the service animates the parts (legs rotate from the hip, the head follows late) with Revideo.

/** Fades the alpha of rows [y0, y1) linearly from a0 to a1. */
function featherRows(buf, w, y0, y1, a0, a1) {
  for (let y = Math.max(0, y0); y < y1; y++) {
    const k = a0 + ((a1 - a0) * (y - y0)) / Math.max(1, y1 - y0);
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4 + 3;
      buf[i] = Math.round(buf[i] * k);
    }
  }
}

async function partPng(data, w, h, left, top, pw, ph, feather = [], keep = null) {
  const buf = Buffer.alloc(pw * ph * 4);
  for (let y = 0; y < ph; y++) data.copy(buf, y * pw * 4, ((top + y) * w + left) * 4, ((top + y) * w + left + pw) * 4);
  for (const [y0, y1, a0, a1] of feather) featherRows(buf, pw, y0, y1, a0, a1);
  // keep(x, y) in source coordinates: 0..1 opacity factor
  if (keep) {
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const k = keep(left + x, top + y);
        if (k < 1) buf[(y * pw + x) * 4 + 3] = Math.round(buf[(y * pw + x) * 4 + 3] * k);
      }
    }
  }
  return sharp(buf, { raw: { width: pw, height: ph, channels: 4 } }).png().toBuffer();
}

/** Scaled RGBA of a keyed drawing at height h (optionally mirrored). */
async function scaledCharacter(file, h, flip, width) {
  const k = await keyCharacter(file);
  const w = width ?? Math.max(2, Math.round(k.width * (h / k.height)));
  let img = sharp(k.data, { raw: { width: k.width, height: k.height, channels: 4 } }).resize(w, h, { fit: 'fill' });
  if (flip) img = img.flop();
  return { data: await img.raw().toBuffer(), w, h };
}

async function renderWithRevideo({ backgroundFile, characters, seconds, camera, impactAt, outFile, mouthOpen }) {
  const files = {};
  const put = (name, buf) => {
    files[name] = buf.toString('base64');
    return name;
  };
  put('bg.png', await sharp(backgroundFile).resize(CW, CH, { fit: 'cover' }).removeAlpha().png().toBuffer());
  const frames = Math.round(seconds * FPS) + 2;
  const chars = [];
  for (const [n, c] of characters.entries()) {
    const h = Math.round(clamp(c.height ?? 0.42, 0.15, 0.85) * H * PAD);
    const base = await scaledCharacter(c.file, h, c.flip);
    const { data, w } = base;
    const hip = Math.round(h * 0.56);
    const headBottom = Math.round(h * 0.34);
    const torsoTop = Math.round(h * 0.26);
    const torsoBottom = Math.round(h * 0.62);
    // find the legs from the pixels (lower legs: rows 78-96 % of the height) and the gap between them
    const cols = new Array(w).fill(0);
    for (let y = Math.round(h * 0.78); y < Math.round(h * 0.96); y++) {
      for (let x = 0; x < w; x++) if (data[(y * w + x) * 4 + 3] > 128) cols[x]++;
    }
    let legMin = cols.findIndex((v) => v > 0);
    let legMax = w - 1 - [...cols].reverse().findIndex((v) => v > 0);
    if (legMin < 0) {
      legMin = 0;
      legMax = w - 1;
    }
    let half = Math.round((legMin + legMax) / 2);
    let best = Infinity;
    for (let x = Math.round(legMin + (legMax - legMin) * 0.3); x <= Math.round(legMax - (legMax - legMin) * 0.3); x++) {
      const v = cols[x] + Math.abs(x - (legMin + legMax) / 2) * 0.01; // prefer the middle on ties
      if (v < best) {
        best = v;
        half = x;
      }
    }
    half = clamp(half, 1, w - 1);
    const legTop = Math.round(h * 0.53); // legs reach a little above the hip (hidden by the torso); they pivot at the hip
    const legH = h - legTop;
    // hands hang beside the hips: the outer columns down to armBottom belong to the torso, the
    // middle columns to the legs (with a soft edge between them)
    const armBottom = Math.round(h * 0.72);
    const inner0 = legMin;
    const inner1 = legMax;
    // a hard edge: every pixel belongs to exactly one part (half-transparent copies show as ghosts)
    const soft = 1;
    const middle = (x) => clamp(Math.min(x - inner0, inner1 - x) / soft + 0.5, 0, 1); // 1 inside, 0 outside
    const tBottom = armBottom;
    const tH = tBottom - torsoTop;
    const parts = {
      head: put(`c${n}head.png`, await partPng(data, w, h, 0, 0, w, headBottom, [[headBottom - Math.round(h * 0.05), headBottom, 1, 0]])),
      torso: put(
        `c${n}torso.png`,
        await partPng(data, w, h, 0, torsoTop, w, tH, [[0, Math.round(h * 0.03), 0, 1]], (x, y) => {
          if (y < torsoBottom - h * 0.025) return 1;
          if (y < torsoBottom) return Math.max(1 - middle(x), (torsoBottom - y) / (h * 0.025)); // soft waist
          return 1 - middle(x); // below the waist only the hands at the sides
        }),
      ),
      legL: put(`c${n}legl.png`, await partPng(data, w, h, 0, legTop, half, legH, [], (x, y) => (y < armBottom ? middle(x) : 1))),
      legR: put(`c${n}legr.png`, await partPng(data, w, h, half, legTop, w - half, legH, [], (x, y) => (y < armBottom ? middle(x) : 1))),
    };
    if (c.talkFile) {
      const t = await scaledCharacter(c.talkFile, h, c.flip, w);
      parts.talkHead = put(`c${n}talk.png`, await partPng(t.data, w, h, 0, 0, w, headBottom, [[headBottom - Math.round(h * 0.05), headBottom, 1, 0]]));
    }
    const steps = [];
    for (const [i, f] of (c.stepFiles ?? []).entries()) {
      const s = await scaledCharacter(f, h, c.flip);
      steps.push({
        file: put(`c${n}step${i}.png`, await sharp(s.data, { raw: { width: s.w, height: s.h, channels: 4 } }).png().toBuffer()),
        w: s.w,
      });
    }
    let mouth;
    if (mouthOpen) {
      mouth = '';
      for (let f = 0; f < frames; f++) mouth += mouthOpen(f / FPS) ? '1' : '0';
    }
    chars.push({
      motion: c.motion ?? 'idle',
      start: c.start ?? 0,
      x: (typeof c.position === 'number' ? clamp(c.position, 0, 1) : (POSITIONS[c.position] ?? 0.5)) * CW,
      w,
      h,
      hip,
      legTop,
      legLW: half,
      legRW: w - half,
      legLX: half / 2 - w / 2,
      legRX: half + (w - half) / 2 - w / 2,
      headBottom,
      torsoTop,
      torsoBottom: tBottom,
      parts,
      steps,
      mouth,
    });
  }
  const spec = { seconds, camera, impactAt, bg: 'bg.png', chars };
  const res = await fetch(`${config.revideoUrl}/render`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(config.revideoToken ? { 'x-render-token': config.revideoToken } : {}) },
    body: JSON.stringify({ spec, files }),
    signal: AbortSignal.timeout(15 * 60_000),
  });
  if (!res.ok) throw new Error(`render service HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  fs.writeFileSync(outFile, Buffer.from(await res.arrayBuffer()));
}

/**
 * Renders one animated scene to an mp4 (no audio).
 * characters: [{ file, motion, position, height, start, flip }]
 */
export async function renderScene({ backgroundFile, characters = [], seconds, camera = 'push_in', impactAt = [], outFile, mouthOpen = null }) {
  if (config.revideoUrl && !characters.some((c) => c.rig && config.rigServiceUrl)) {
    try {
      await renderWithRevideo({ backgroundFile, characters, seconds, camera, impactAt, outFile, mouthOpen });
      return;
    } catch (err) {
      console.warn(`[revideo] render failed, using the built-in renderer: ${err?.message || err}`);
    }
  }
  const bg = await sharp(backgroundFile)
    .resize(CW, CH, { fit: 'cover' })
    .removeAlpha()
    .raw()
    .toBuffer();

  const cast = [];
  for (const c of characters) {
    const k = await keyCharacter(c.file);
    const targetH = clamp(c.height ?? 0.42, 0.15, 0.85) * H * PAD;
    const s = targetH / k.height;
    const w = Math.max(2, Math.round(k.width * s));
    const h = Math.max(2, Math.round(targetH));
    let img = sharp(k.data, { raw: { width: k.width, height: k.height, channels: 4 } }).resize(w, h);
    if (c.flip) img = img.flop();
    const data = await img.raw().toBuffer();
    // extra drawings of the same character: walking steps and an open-mouth talking frame
    const loadPose = async (file) => {
      const pk = await keyCharacter(file);
      const pw = Math.max(2, Math.round(pk.width * (h / pk.height)));
      let pi = sharp(pk.data, { raw: { width: pk.width, height: pk.height, channels: 4 } }).resize(pw, h);
      if (c.flip) pi = pi.flop();
      return { data: await pi.raw().toBuffer(), w: pw, h };
    };
    const steps = [];
    for (const f of c.stepFiles ?? []) steps.push(await loadPose(f));
    const talkFrame = c.talkFile ? await loadPose(c.talkFile) : null;
    // --- rig service ---
    let rig = null;
    if (c.rig && config.rigServiceUrl) {
      try {
        const r = await rigFrames(c.file, c.rig, Math.max(0.5, seconds - (c.start ?? 0)));
        const s2 = h / r.charH;
        const scaled = [];
        for (const f of r.frames) {
          const fw = Math.max(2, Math.round(f.w * s2));
          const fh = Math.max(2, Math.round(f.h * s2));
          let fi = sharp(f.data, { raw: { width: f.w, height: f.h, channels: 4 } }).resize(fw, fh, { fit: 'fill' });
          if (c.flip) fi = fi.flop();
          scaled.push({ data: await fi.raw().toBuffer(), w: fw, h: fh });
        }
        rig = { fps: r.fps, ground: r.groundY * s2, frames: scaled };
      } catch (err) {
        console.warn(`[rig] ${c.rig} failed, using the normal motion: ${err?.message || err}`);
      }
    }
    // --- end rig service ---
    cast.push({
      ...c,
      data,
      w,
      h,
      baseX: (typeof c.position === 'number' ? clamp(c.position, 0, 1) : (POSITIONS[c.position] ?? 0.5)) * CW,
      shadow: await shadowImage(w * 0.85),
      cache: new Map(),
      steps,
      talkFrame,
      legCache: new Map(),
      rig, // --- rig service ---
    });
  }
  const groundY = GROUND * CH;
  const frames = Math.max(1, Math.round(seconds * FPS));

  const ff = spawn(
    'ffmpeg',
    [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-r', String(FPS), '-i', 'pipe:0',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      outFile,
    ],
    { stdio: ['pipe', 'ignore', 'pipe'] },
  );
  let ffErr = '';
  ff.stderr.on('data', (d) => (ffErr = (ffErr + d).slice(-2000)));
  const done = new Promise((resolve, reject) => {
    ff.on('error', (e) => reject(new StudioError(`ffmpeg could not start: ${e.message}`)));
    ff.on('close', (code) => (code === 0 ? resolve() : reject(new StudioError(`ffmpeg failed (exit ${code}): ${ffErr}`))));
  });
  let pipeErr = null;
  ff.stdin.on('error', (e) => (pipeErr = e));
  const write = (buf) =>
    new Promise((resolve, reject) => {
      if (pipeErr) return reject(new StudioError(`ffmpeg stopped: ${ffErr || pipeErr.message}`));
      if (ff.stdin.write(buf)) resolve();
      else ff.stdin.once('drain', resolve);
    });

  try {
    const canvas = Buffer.alloc(bg.length);
    for (let f = 0; f < frames; f++) {
      const t = f / FPS;
      bg.copy(canvas);
      const v = cameraView(camera, t, seconds, impactAt);
      // parallax: characters are closer than the background, so they slide a bit more with the camera
      const par = -Math.round((v.left + v.width / 2 - CW / 2) * 0.3);
      for (const c of cast) {
        const lt = t - (c.start ?? 0);
        if (lt < 0) continue;
        const ps = pose(c.motion || 'idle', lt, seconds - (c.start ?? 0), c.baseX, c.h);
        // contact shadow stays on the ground, shrinks when the character is in the air
        const fade = clamp(1 - ps.lift / (0.6 * c.h), 0.25, 1);
        const sh = c.shadow;
        blend(canvas, sh.data, sh.width, sh.height, Math.round(ps.x + par - sh.width / 2), Math.round(groundY - sh.height / 2), fade);
        // --- rig service ---: skeleton-animated frame, feet on the ground line
        if (c.rig) {
          const fr = c.rig.frames[Math.floor(lt * c.rig.fps) % c.rig.frames.length];
          blend(canvas, fr.data, fr.w, fr.h, Math.round(ps.x + par - fr.w / 2), Math.round(groundY - ps.lift - c.rig.ground));
          continue;
        }
        // transformed character card
        // which drawing: a walking step, the talking frame, swinging legs, or the base drawing
        let src = { data: c.data, w: c.w, h: c.h };
        let variant = 'base';
        if (ps.gait && c.steps.length) {
          const i = Math.floor(lt * ps.gait * 2) % (c.steps.length + 1);
          if (i > 0) {
            src = c.steps[i - 1];
            variant = 'step' + i;
          }
        } else if (ps.gait) {
          const amt = Math.round(ps.legs * 6) / 6; // 13 leg positions, cached
          if (amt !== 0) {
            variant = 'legs' + amt;
            src = c.legCache.get(variant);
            if (!src) {
              const r = swingLegs(c.data, c.w, c.h, amt * 0.32);
              src = { data: r.data, w: r.width, h: r.height };
              c.legCache.set(variant, src);
            }
          }
        } else if (ps.talking && c.talkFrame && (mouthOpen ? mouthOpen(t) : Math.floor(lt * 7) % 2 === 1)) {
          src = c.talkFrame;
          variant = 'talk';
        }
        const headDx = Math.round(ps.head * 0.035 * c.h / 2) * 2; // px, even steps for the cache
        if (headDx !== 0) {
          const hv = variant + '|h' + headDx;
          let hs = c.legCache.get(hv);
          if (!hs) {
            const r = swayHead({ data: src.data, width: src.w, height: src.h }, headDx);
            hs = { data: r.data, w: r.width, h: r.height };
            if (c.legCache.size > 400) c.legCache.delete(c.legCache.keys().next().value);
            c.legCache.set(hv, hs);
          }
          src = hs;
          variant = hv;
        }
        const w = Math.max(2, Math.round(src.w * ps.sx));
        const h = Math.max(2, Math.round(src.h * ps.sy));
        // walk/idle cycles repeat the same few poses: transform each pose once and reuse it
        const angle = Math.round(ps.angle * 4) / 4;
        const key = `${variant}:${w}x${h}@${angle}`;
        let card = c.cache.get(key);
        if (!card) {
          let img = sharp(src.data, { raw: { width: src.w, height: src.h, channels: 4 } });
          if (w !== src.w || h !== src.h) img = img.resize(w, h, { fit: 'fill' });
          if (Math.abs(angle) > 0.05) img = img.rotate(angle, { background: { r: 0, g: 0, b: 0, alpha: 0 } });
          const r = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          card = { data: r.data, info: r.info };
          if (c.cache.size > 150) c.cache.delete(c.cache.keys().next().value);
          c.cache.set(key, card);
        }
        const { data, info } = card;
        // keep the feet on the anchor point while rotating around the card's centre
        const th = (angle * Math.PI) / 180;
        const footX = -(h / 2) * Math.sin(th);
        const footY = (h / 2) * Math.cos(th);
        const ax = ps.x + par;
        const ay = groundY - ps.lift;
        const left = Math.round(ax - footX - info.width / 2);
        const top = Math.round(ay - footY - info.height / 2);
        blend(canvas, data, info.width, info.height, left, top);
      }
      const frame = await sharp(canvas, { raw: { width: CW, height: CH, channels: 3 } })
        .extract(v)
        .resize(W, H, { kernel: 'linear' })
        .raw()
        .toBuffer();
      await write(frame);
    }
    ff.stdin.end();
    await done;
  } catch (err) {
    ff.stdin.destroy();
    ff.kill('SIGKILL');
    throw err;
  }
}

/** True for a character drawn on a green screen (an animate_scene input, not a finished scene). */
export async function isGreenScreen(file) {
  try {
    const { data, info } = await sharp(file).resize(32, 32, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let green = 0;
    let edge = 0;
    let edgeGreen = 0;
    for (let y = 0; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        const i = (y * info.width + x) * 3;
        const g = data[i + 1] - Math.max(data[i], data[i + 2]) > 40;
        if (g) green++;
        if (x === 0 || y === 0 || x === info.width - 1 || y === info.height - 1) {
          edge++;
          if (g) edgeGreen++;
        }
      }
    }
    return green / (info.width * info.height) > 0.3 && edgeGreen / edge > 0.7;
  } catch {
    return false;
  }
}

export function tmpVideo() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'anim-')), 'scene.mp4');
}
