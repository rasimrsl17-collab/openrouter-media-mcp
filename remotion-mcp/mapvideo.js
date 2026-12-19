// Animated historical border maps (tools make_map_video and map_lookup).
// The drawing is done by mapvideo/render.py (Python: numpy, scipy, Pillow) from real border data that the Docker
// image downloads at build time (historical-basemaps, GPL-3.0, and Natural Earth); FFmpeg encodes the MP4.
// The video has no sound, so it can be used as a scene in make_video (which adds music / voice-over).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EditError } from './editor.js';

const RENDER = path.join(path.dirname(new URL(import.meta.url).pathname), 'mapvideo', 'render.py');
const PYTHON = process.env.MAP_PYTHON || 'python3';
// frame workers per video; the server runs EDIT_PARALLEL jobs at once, so keep this small on a 4-core server
const WORKERS = Math.max(1, Number(process.env.MAP_WORKERS || 2));
export const MAP_DATA_DIR = process.env.MAP_DATA_DIR || '/opt/mapdata';

/**
 * Run render.py. Exit code 2 = a problem the caller can fix (bad name, year, ...): EditError with its message.
 * The renderer starts its own worker processes and FFmpeg, so it runs in its own process group and a stop
 * (signal) or timeout kills the whole group.
 */
export function runRenderer(args, { signal, onProgress, timeoutMs = 0, script = RENDER, what = 'map' } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new EditError('cancelled'));
    const child = spawn(PYTHON, [script, ...args], {
      env: { ...process.env, MAP_DATA_DIR, MAP_WORKERS: String(WORKERS), MOTION_WORKERS: String(WORKERS), PYTHONDONTWRITEBYTECODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    let out = '';
    let err = '';
    let result = null;
    let stopped = null;
    const kill = (why) => {
      stopped ??= why;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    };
    const onAbort = () => kill('cancelled');
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = timeoutMs ? setTimeout(() => kill(`the ${what} took too long to make`), timeoutMs) : null;
    child.stdout.on('data', (d) => {
      out += d;
      let i;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i).trim();
        out = out.slice(i + 1);
        if (line.startsWith('PROGRESS ')) onProgress?.(Math.min(99, Number(line.slice(9)) || 0));
        else if (line.startsWith('RESULT ')) {
          try {
            result = JSON.parse(line.slice(7));
          } catch {}
        }
      }
    });
    child.stderr.on('data', (d) => {
      err = (err + d).slice(-8000);
    });
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new Error(`${what} renderer could not start: ${e.message}`));
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (stopped) return reject(new EditError(stopped));
      if (code === 0 && result) return resolve(result);
      const last = err.trim().split('\n').pop() || '';
      if (code === 2 && last.startsWith('ERROR: ')) return reject(new EditError(last.slice(7)));
      reject(new Error(`${what} renderer failed (exit ${code}): ${err.trim().split('\n').slice(-5).join(' | ')}`));
    });
  });
}

/** Years in the border data, and the states whose name matches `query` (for make_map_video's match/stages). */
export function lookup(q, signal) {
  return runRenderer(['--info', JSON.stringify(q)], { signal, timeoutMs: 90_000 });
}

/** Render the map video described by `spec` into `out` (w x h). Resolves to { seconds, data_years, warnings }. */
export async function render(spec, { out, w, h, work, signal, onProgress, timeoutMs }) {
  fs.mkdirSync(work, { recursive: true });
  const specFile = path.join(work, 'spec.json');
  fs.writeFileSync(specFile, JSON.stringify(spec));
  const part = path.join(work, 'map.mp4'); // made in the work folder (same disk), moved in place when complete
  try {
    const r = await runRenderer(['--spec', specFile, '--out', part, '--width', String(w), '--height', String(h)], { signal, onProgress, timeoutMs });
    fs.renameSync(part, out);
    return r;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Rough render time in seconds on the 4-core server (for the queue estimate). */
export function estimateSeconds(seconds, w, h) {
  const px = (w * h) / (1920 * 1080);
  return Math.round(10 + seconds * 30 * (0.03 + 0.08 * px) * (2 / WORKERS));
}
