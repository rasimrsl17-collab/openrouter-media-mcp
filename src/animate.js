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
  return { data: out, width: w, height: h };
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
  const breathe = () => {
    sy *= 1 + 0.012 * Math.sin((2 * Math.PI * t) / 2.2);
    angle += 1.2 * Math.sin((2 * Math.PI * t) / 3.1);
  };
  const stride = (freq, bob, tilt) => {
    lift += Math.abs(Math.sin(Math.PI * freq * t)) * bob * h;
    angle += tilt * Math.sin(Math.PI * freq * t);
  };
  const off = 0.62 * CW;
  switch (motion) {
    case 'talk':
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
  return { x, lift, angle, sx: sx * scale, sy: sy * scale, visible };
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

/**
 * Renders one animated scene to an mp4 (no audio).
 * characters: [{ file, motion, position, height, start, flip }]
 */
export async function renderScene({ backgroundFile, characters = [], seconds, camera = 'push_in', impactAt = [], outFile }) {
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
    cast.push({
      ...c,
      data,
      w,
      h,
      baseX: (typeof c.position === 'number' ? clamp(c.position, 0, 1) : (POSITIONS[c.position] ?? 0.5)) * CW,
      shadow: await shadowImage(w * 0.85),
      cache: new Map(),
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
      for (const c of cast) {
        const lt = t - (c.start ?? 0);
        if (lt < 0) continue;
        const ps = pose(c.motion || 'idle', lt, seconds - (c.start ?? 0), c.baseX, c.h);
        // contact shadow stays on the ground, shrinks when the character is in the air
        const fade = clamp(1 - ps.lift / (0.6 * c.h), 0.25, 1);
        const sh = c.shadow;
        blend(canvas, sh.data, sh.width, sh.height, Math.round(ps.x - sh.width / 2), Math.round(groundY - sh.height / 2), fade);
        // transformed character card
        const w = Math.max(2, Math.round(c.w * ps.sx));
        const h = Math.max(2, Math.round(c.h * ps.sy));
        // walk/idle cycles repeat the same few poses: transform each pose once and reuse it
        const angle = Math.round(ps.angle * 4) / 4;
        const key = `${w}x${h}@${angle}`;
        let card = c.cache.get(key);
        if (!card) {
          let img = sharp(c.data, { raw: { width: c.w, height: c.h, channels: 4 } });
          if (w !== c.w || h !== c.h) img = img.resize(w, h, { fit: 'fill' });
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
        const ax = ps.x;
        const ay = groundY - ps.lift;
        const left = Math.round(ax - footX - info.width / 2);
        const top = Math.round(ay - footY - info.height / 2);
        blend(canvas, data, info.width, info.height, left, top);
      }
      const v = cameraView(camera, t, seconds, impactAt);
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
