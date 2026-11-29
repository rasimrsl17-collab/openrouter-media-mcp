// Sound effects for animate_scene.
//
// Library (all free for commercial use):
//   assets/sfx/step_*, hit_*, thud_*   Kenney "Impact Sounds" (CC0)
//   assets/sfx/whoosh, boing, pop       synthesized with ffmpeg (ours)
//   assets/sfx/animals/*.mp3            BigSoundBank (CC0), downloaded at image build time
//                                       by deploy/fetch-animal-sfx.mjs; missing ones are skipped.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SFX_DIR = process.env.SFX_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'sfx');

// name -> BigSoundBank sound id (bigsoundbank.com/UPLOAD/mp3/<id>.mp3)
export const ANIMAL_SOURCES = {
  rooster: '0283',
  dog: '2954',
  dogs_pack: '2953',
  cow: '0546',
  cat: '1890',
  cat_purr: '1010',
  horse: '0863',
  horse_gallop: '0611',
  duck: '0276',
  chicken: '0978',
  goat: '0279',
  sheep: '2343',
  donkey: '1551',
  pig: '1659',
  frog: '0998',
  crow: '0956',
  owl: '1764',
  bee: '1000',
  cricket: '1020',
  birds: '0999',
};
export const ANIMALS = Object.keys(ANIMAL_SOURCES);
export const GROUNDS = ['grass', 'wood'];

const file = (name) => {
  const p = path.join(SFX_DIR, name);
  return fs.existsSync(p) ? p : null;
};
export const animalFile = (name) => file(path.join('animals', `${name}.mp3`));
export const availableAnimals = () => ANIMALS.filter((a) => animalFile(a));

const pick = (base, n, k) => file(`${base}_${String(k % n).padStart(3, '0')}.ogg`);

/**
 * Turn the scene's motions into timed sound events.
 * characters: [{ motion, start, animal?, animal_at? }]  (same timing rules as animate.pose)
 * returns [{ file, at, volume, maxSeconds }]
 */
export function sceneEvents({ characters = [], seconds, impactAt = [], ground = 'grass' }) {
  const ev = [];
  const add = (f, at, volume = 0.9, maxSeconds = 2.5) => {
    if (f && at >= 0 && at < seconds - 0.05) ev.push({ file: f, at, volume, maxSeconds });
  };
  const steps = (from, to, rate, volume) => {
    let k = 0;
    for (let t = from; t < to && k < 40; t += 1 / rate, k++) add(pick(`step_${ground}`, 5, k), t, volume, 0.6);
  };
  characters.forEach((c, ci) => {
    const s0 = c.start ?? 0;
    const dur = seconds - s0;
    switch (c.motion) {
      case 'walk_in_from_left':
      case 'walk_in_from_right': {
        const T = Math.min(2.4, dur * 0.65);
        steps(s0 + 0.1, s0 + T, 2.2, 0.55);
        break;
      }
      case 'walk_out_to_left':
      case 'walk_out_to_right': {
        const T = Math.min(2.6, dur * 0.8);
        const st = Math.max(0, dur - T - 0.2);
        steps(s0 + st + 0.1, s0 + st + T, 2.2, 0.55);
        break;
      }
      case 'run_left_to_right':
      case 'run_right_to_left':
        add(file('whoosh.ogg'), s0 + Math.max(0, dur / 2 - 0.3), 0.8);
        steps(s0, s0 + dur, 4.2, 0.45);
        break;
      case 'fly_left_to_right':
      case 'fly_right_to_left':
        add(file('whoosh.ogg'), s0 + Math.max(0, dur / 2 - 0.3), 0.9);
        break;
      case 'jump':
        add(file('boing.ogg'), s0 + 0.33, 0.7);
        add(pick('thud', 3, ci), s0 + 1.1, 0.6);
        break;
      case 'fall':
        add(file('whoosh.ogg'), s0 + 0.35, 0.6);
        add(pick('thud', 3, ci + 1), s0 + 0.78, 1.0);
        break;
      case 'pop_in':
        add(file('pop.ogg'), s0, 0.8);
        break;
      default:
        break;
    }
    if (c.animal) add(animalFile(c.animal), s0 + (c.animal_at ?? 0.3), 0.85, 3.5);
  });
  impactAt.forEach((t, i) => add(pick('hit', 3, i), t, 1.0));
  return ev.sort((a, b) => a.at - b.at).slice(0, 48);
}

/** ffmpeg args that put the events (or silence) under a silent video file. */
export function muxArgs({ videoFile, events, seconds, outFile }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', videoFile, '-f', 'lavfi', '-t', seconds.toFixed(2), '-i', 'anullsrc=r=44100:cl=stereo'];
  const parts = [];
  const labels = ['[1:a]'];
  events.forEach((e, k) => {
    args.push('-i', e.file);
    const ms = Math.round(e.at * 1000);
    parts.push(
      `[${k + 2}:a]aresample=44100,aformat=channel_layouts=stereo,atrim=0:${e.maxSeconds},` +
        `afade=t=out:st=${Math.max(0, e.maxSeconds - 0.3)}:d=0.3,volume=${e.volume},adelay=${ms}:all=1[e${k}]`,
    );
    labels.push(`[e${k}]`);
  });
  const graph = (parts.length ? parts.join(';') + ';' : '') + `${labels.join('')}amix=inputs=${labels.length}:duration=first:normalize=0,alimiter=limit=0.95[a]`;
  args.push('-filter_complex', graph, '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-t', seconds.toFixed(2), '-movflags', '+faststart', outFile);
  return args;
}
