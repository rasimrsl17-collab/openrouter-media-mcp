// Code animation (tool make_animation): flat motion-graphics / explainer videos drawn by motion/render.py (Pillow)
// and encoded with FFmpeg. No AI model and no stock media: everything is drawn from the JSON scene list.
// The video has no sound, so it can be used as a scene in make_video (which adds music / voice-over / sound effects).
import fs from 'node:fs';
import path from 'node:path';
import { runRenderer } from './mapvideo.js';

const SCRIPT = path.join(path.dirname(new URL(import.meta.url).pathname), 'motion', 'render.py');
const WORKERS = Math.max(1, Number(process.env.MAP_WORKERS || 2));

export const ICONS = ['radiator', 'floor_heat', 'house', 'thermometer', 'flame', 'snowflake', 'sun', 'drop', 'bolt', 'person', 'coin', 'money',
  'clock', 'check', 'cross', 'heart', 'star', 'phone', 'laptop', 'car', 'tree', 'factory', 'lightbulb', 'gear', 'wind', 'cloud',
  'plug', 'battery', 'chart', 'arrow', 'question', 'exclamation', 'window', 'globe'];

export function totalSeconds(spec) {
  return (spec.scenes || []).reduce((n, s) => n + (Number(s.seconds) || 0), 0);
}

/** Render `spec` into `out` (w x h). Resolves to { seconds, frames }; a spec problem rejects with EditError. */
export async function render(spec, { out, w, h, work, signal, onProgress, timeoutMs }) {
  fs.mkdirSync(work, { recursive: true });
  const specFile = path.join(work, 'spec.json');
  fs.writeFileSync(specFile, JSON.stringify(spec));
  const part = path.join(work, 'anim.mp4');
  try {
    const r = await runRenderer(['--spec', specFile, '--out', part, '--width', String(w), '--height', String(h)],
      { signal, onProgress, timeoutMs, script: SCRIPT, what: 'animation' });
    fs.renameSync(part, out);
    return r;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Rough render time in seconds on the 4-core server (measured: 15 s of 720x1280 in 15 s with 2 workers). */
export function estimateSeconds(seconds, w, h) {
  const px = (w * h) / (720 * 1280);
  return Math.round(5 + seconds * 1.1 * px * (2 / WORKERS));
}
