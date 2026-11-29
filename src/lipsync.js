// Lip sync: mouth cues from a voiceover with Rhubarb Lip Sync (MIT, WebAssembly build, CPU only).
// Cue values: A/X = closed, B..H = open shapes (see the Rhubarb docs). We use open/closed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { run } from './studio.js';

const cache = new Map(); // audio file -> Promise<cues>
let chain = Promise.resolve(); // one recognition at a time (it is CPU heavy)
let rhubarb = null;

async function recognise(pcm) {
  if (!rhubarb) rhubarb = (await import('rhubarb-lip-sync-wasm')).Rhubarb;
  // the WebAssembly build prints debug lines for every call: keep the server log clean
  const { log, error, warn } = console;
  console.log = console.error = console.warn = () => {};
  try {
    return (await rhubarb.getLipSync(pcm)).mouthCues;
  } finally {
    Object.assign(console, { log, error, warn });
  }
}

/** Mouth cues [{start, end, value}] for an audio file (cached). */
export function mouthCues(audioFile) {
  let p = cache.get(audioFile);
  if (!p) {
    p = chain = chain.then(async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lips-'));
      try {
        const pcmFile = path.join(dir, 'a.pcm');
        await run(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-i', audioFile, '-ac', '1', '-ar', '16000', '-f', 's16le', pcmFile], 120_000);
        return await recognise(fs.readFileSync(pcmFile));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
    cache.set(audioFile, p);
    p.catch(() => cache.delete(audioFile));
    if (cache.size > 50) cache.delete(cache.keys().next().value);
  }
  return p;
}

/** Function t -> true when the mouth is open at t seconds of the audio. */
export function mouthOpenAt(cues, offset = 0) {
  return (t) => {
    const at = t + offset;
    const c = cues.find((x) => at >= x.start && at < x.end);
    return !!c && c.value !== 'A' && c.value !== 'X';
  };
}
