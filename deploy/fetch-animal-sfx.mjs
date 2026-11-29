// Downloads the CC0 animal sounds from BigSoundBank (bigsoundbank.com, CC0 / public domain) at image build time
// and trims each to a short, clean clip. Never fails the build: missing sounds are just skipped.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ANIMAL_SOURCES, SFX_DIR } from '../src/sfx.js';

const dir = path.join(SFX_DIR, 'animals');
fs.mkdirSync(dir, { recursive: true });
let ok = 0;
for (const [name, id] of Object.entries(ANIMAL_SOURCES)) {
  const out = path.join(dir, `${name}.mp3`);
  if (fs.existsSync(out)) { ok++; continue; }
  const raw = path.join(dir, `${name}.raw.mp3`);
  try {
    const r = await fetch(`https://bigsoundbank.com/UPLOAD/mp3/${id}.mp3`, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    fs.writeFileSync(raw, Buffer.from(await r.arrayBuffer()));
    // skip leading silence, keep 4 s, fade out, normalise loudness
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', raw,
      '-af', 'silenceremove=start_periods=1:start_threshold=-45dB,atrim=0:4,afade=t=out:st=3.4:d=0.6,loudnorm=I=-16:TP=-1.5',
      '-ar', '44100', '-ac', '2', '-b:a', '128k', out]);
    ok++;
  } catch (e) {
    console.warn(`[sfx] ${name}: ${e.message}`);
  } finally {
    fs.rmSync(raw, { force: true });
  }
}
console.log(`[sfx] animal sounds ready: ${ok}/${Object.keys(ANIMAL_SOURCES).length}`);
