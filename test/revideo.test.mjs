// End-to-end test of the Revideo render service (needs Chrome/Chromium; skipped without it).
// Run: node test/revideo.test.mjs
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

const chrome = ['/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
if (!chrome || !fs.existsSync('render-service/node_modules/@revideo/renderer')) {
  console.log('SKIPPED: Chrome or render-service/node_modules missing (run npm install in render-service)');
  process.exit(0);
}
const PORT = 3591;
const svc = spawn(process.execPath, ['server.mjs'], { cwd: 'render-service', env: { ...process.env, PORT: String(PORT), CHROME_PATH: chrome }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
svc.stdout.on('data', (d) => (log += d));
svc.stderr.on('data', (d) => (log += d));
for (let i = 0; i < 50 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
process.env.REVIDEO_URL = `http://127.0.0.1:${PORT}`;
const { renderScene } = await import('../src/animate.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rv-'));
try {
  // a simple stick figure on green: head, body, two legs apart
  const fig = (mouth) =>
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="800"><rect width="400" height="800" fill="#00ff00"/>
      <circle cx="200" cy="130" r="90" fill="#f2d0a4" stroke="#222" stroke-width="10"/>
      ${mouth ? '<ellipse cx="200" cy="170" rx="30" ry="22" fill="#300"/>' : '<line x1="170" y1="170" x2="230" y2="170" stroke="#222" stroke-width="8"/>'}
      <rect x="120" y="220" width="160" height="260" rx="30" fill="#3366cc" stroke="#222" stroke-width="10"/>
      <rect x="135" y="470" width="50" height="300" fill="#333"/><rect x="215" y="470" width="50" height="300" fill="#333"/></svg>`);
  const base = path.join(tmp, 'c.png');
  const talk = path.join(tmp, 't.png');
  const bg = path.join(tmp, 'bg.png');
  await sharp(fig(false)).png().toFile(base);
  await sharp(fig(true)).png().toFile(talk);
  await sharp({ create: { width: 1080, height: 1920, channels: 3, background: '#88bbee' } }).png().toFile(bg);
  const out = path.join(tmp, 'o.mp4');
  const t0 = Date.now();
  await renderScene({
    backgroundFile: bg,
    seconds: 2,
    camera: 'push_in',
    outFile: out,
    mouthOpen: (t) => Math.floor(t * 4) % 2 === 1,
    characters: [
      { file: base, motion: 'walk_in_from_left', position: 'left', height: 0.5 },
      { file: base, talkFile: talk, motion: 'talk', position: 'right', height: 0.5, flip: true },
    ],
  });
  assert.ok(log.includes('[render]'), 'the service rendered it (no fallback):\n' + log.slice(-800));
  const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString());
  assert.ok(Math.abs(dur - 2) < 0.2, 'duration ' + dur);
  // lip sync: mouth closed at 0.1 s, open at 0.35 s (dark mouth pixels on the right character's face)
  const dark = async (t) => {
    const f = path.join(tmp, `f${t}.png`);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-ss', String(t), '-i', out, '-frames:v', '1', f]);
    const { data, info } = await sharp(f).raw().toBuffer({ resolveWithObject: true });
    let n = 0;
    for (let y = 0; y < info.height; y++)
      for (let x = Math.round(info.width * 0.55); x < info.width; x++) {
        const i = (y * info.width + x) * info.channels;
        if (data[i] > 30 && data[i] < 90 && data[i + 1] < 25 && data[i + 2] < 25) n++;
      }
    return n;
  };
  const closed = await dark(0.1);
  const open = await dark(0.35);
  assert.ok(open > closed + 200, `mouth opens on the lip-sync frames (closed ${closed}, open ${open})`);
  console.log(`  ✓ Revideo service: 2 s scene with walking + lip-synced talking in ${Date.now() - t0} ms`);
  console.log('REVIDEO TEST PASSED');
} finally {
  svc.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
}
