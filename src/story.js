// make_story_video: the whole animated story is produced here, step by step, by code.
//
// The agent only writes the creative plan (characters, places, one line per scene). Everything else
// runs in a fixed order with a quality check after every step and automatic retries, so a long chain
// of tool calls can never drift, skip a step or lose a link:
//
//   1. characters      one drawing each on green; checked: can be cut out, full body, not cut off
//   2. talk drawings   mouth-open version for characters who speak; checked: same size/shape
//   3. backgrounds     one per place; checked: no green screen
//   4. voice           one recording per line, so every scene is exactly as long as its sentence
//   5. music           library track or generated; the video goes on without it if this fails
//   6. scenes          animated puppets; a failed scene is retried simpler, then a still image
//   7. assembly        captions, voice, music; checked: length and sound track
//
// Each step reuses the server's own tools (same model fallback, credit and quota rules).
// Job state lives in STATE_DIR/stories/<id>.json so get_story_video can report progress.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { localMediaPath, saveMediaFile } from './storage.js';
import { run, probe, probeSeconds } from './studio.js';
import { keyCharacter, isGreenScreen } from './animate.js';

const dir = () => path.join(config.stateDir, 'stories');
const live = new Map(); // id -> { job, waiters: Set<fn> }

const GAP = 0.3; // pause after each sentence
const LINK_RE = /(https?:\/\/[^\s"'<>)]+\/media\/[a-f0-9]{32}\.[a-z0-9]{2,4})/;
const DEFAULT_STYLE =
  'Colourful 2D cartoon illustration, clean bold dark outlines, flat bright colours with soft shading, friendly storybook style';

export const STAGES = ['characters', 'talk drawings', 'backgrounds', 'voice', 'music', 'scenes', 'assembly'];

// ---------- job state ----------------------------------------------------------

function file(id) {
  return path.join(dir(), `${id}.json`);
}

function save(job) {
  fs.mkdirSync(dir(), { recursive: true });
  const tmp = `${file(job.id)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 1));
  fs.renameSync(tmp, file(job.id));
  const l = live.get(job.id);
  if (l) for (const w of l.waiters) w();
}

export function readStory(id) {
  if (!/^[a-f0-9]{16}$/.test(String(id))) return null;
  const l = live.get(id);
  if (l) return l.job;
  try {
    return JSON.parse(fs.readFileSync(file(id), 'utf8'));
  } catch {
    return null;
  }
}

export function activeStoryFor(userId) {
  for (const { job } of live.values()) if (job.userId === userId && job.status === 'running') return job;
  return null;
}

/** Jobs that were running when the server stopped cannot continue: mark them failed. */
export function recoverStories(onFail) {
  let names = [];
  try {
    names = fs.readdirSync(dir()).filter((f) => f.endsWith('.json'));
  } catch {
    return;
  }
  for (const n of names) {
    try {
      const job = JSON.parse(fs.readFileSync(path.join(dir(), n), 'utf8'));
      if (job.status === 'running') {
        job.status = 'failed';
        job.error = 'The server restarted while this video was being made. Start it again with make_story_video.';
        save(job);
        onFail?.(job);
      }
    } catch {
      /* ignore broken files */
    }
  }
}

/** Waits until the job finishes or `seconds` pass (also wakes on progress after 20 s). */
export function waitStory(id, seconds, signal) {
  const l = live.get(id);
  if (!l || l.job.status !== 'running') return Promise.resolve(readStory(id));
  return new Promise((resolve) => {
    const start = Date.now();
    const done = () => {
      if (l.job.status !== 'running' || Date.now() - start > 20_000) finish();
    };
    const finish = () => {
      clearTimeout(t);
      l.waiters.delete(done);
      resolve(l.job);
    };
    const t = setTimeout(finish, seconds * 1000);
    l.waiters.add(done);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

// ---------- plan checks (before anything is paid) --------------------------------

/** Returns an error text for the agent, or null when the plan is usable. */
export function checkPlan(plan, { motions, cameras }) {
  const ids = new Set(plan.characters.map((c) => c.id));
  const places = new Set(plan.places.map((p) => p.id));
  if (ids.size !== plan.characters.length) return 'Every character needs a different id.';
  if (places.size !== plan.places.length) return 'Every place needs a different id.';
  const problems = [];
  plan.lines.forEach((l, i) => {
    const n = `Line ${i + 1}`;
    if (!places.has(l.place)) problems.push(`${n}: place "${l.place}" is not in places`);
    for (const k of ['actor', 'speaker']) if (l[k] && !ids.has(l[k])) problems.push(`${n}: ${k} "${l[k]}" is not in characters`);
    for (const w of l.with ?? []) if (!ids.has(w)) problems.push(`${n}: with "${w}" is not in characters`);
    if (l.action && !motions.includes(l.action)) problems.push(`${n}: action must be one of ${motions.join(', ')}`);
    if (l.camera && !cameras.includes(l.camera)) problems.push(`${n}: camera must be one of ${cameras.join(', ')}`);
    if (l.action && !l.actor && !l.speaker) problems.push(`${n}: an action needs an actor`);
  });
  const chars = plan.lines.reduce((a, l) => a + l.text.length, 0);
  const estSeconds = chars / 14 + plan.lines.length * GAP;
  if (estSeconds > config.maxShortSeconds) {
    problems.push(`the text is about ${Math.round(estSeconds)}s long when spoken; the limit is ${config.maxShortSeconds}s: shorten the lines`);
  }
  return problems.length ? `The story plan has problems: ${problems.join('; ')}. Fix them and call make_story_video again.` : null;
}

/** Rough cost before markup, for the credit check. */
export function estimateCost(plan) {
  const speakers = new Set(plan.lines.map((l) => l.speaker).filter(Boolean));
  const images = plan.characters.length + speakers.size + plan.places.length;
  const chars = plan.lines.reduce((a, l) => a + l.text.length, 0);
  return images * config.estimateImageUsd + (chars / 1000) * config.estimateTtsUsdPer1kChars + (plan.music === 'none' ? 0 : config.estimateMusicUsd);
}

// ---------- the pipeline -----------------------------------------------------------

/**
 * Starts a story job in the background. `tools.call(name, args)` runs one of this server's tools
 * for the user (same handlers the agent would call).
 */
export function startStory({ userId, plan, tools, onDone }) {
  const id = crypto.randomBytes(8).toString('hex');
  const job = {
    id,
    userId,
    title: plan.title,
    status: 'running',
    createdAt: new Date().toISOString(),
    stage: STAGES[0],
    progress: [],
    checks: [],
    result: null,
    error: null,
  };
  live.set(id, { job, waiters: new Set() });
  save(job);
  runStory(job, plan, tools)
    .then((result) => {
      job.status = 'done';
      job.result = result;
    })
    .catch((err) => {
      job.status = 'failed';
      job.error = String(err?.message || err).slice(0, 800);
      if (!(err instanceof StoryError)) console.error('[story]', err);
    })
    .finally(() => {
      job.finishedAt = new Date().toISOString();
      save(job);
      onDone?.(job);
      setTimeout(() => live.delete(id), 30 * 60_000).unref();
    });
  return job;
}

export class StoryError extends Error {}

const textOf = (res) => (res?.content || []).map((c) => c.text || '').join('\n');
const linkOf = (res) => textOf(res).match(LINK_RE)?.[1] || null;

async function runStory(job, plan, tools) {
  const style = (plan.style || DEFAULT_STYLE).trim();
  const step = (stage, note) => {
    job.stage = stage;
    if (note) job.progress.push(note);
    save(job);
  };
  const check = (ok, what) => {
    job.checks.push(`${ok ? '✓' : '⚠'} ${what}`);
    save(job);
  };

  /** Calls a tool and returns its first /media/ link and local file; throws with the tool's text. */
  const make = async (name, args) => {
    const res = await tools.call(name, args);
    const t = textOf(res);
    if (res?.isError) throw new StoryError(t.slice(0, 400) || `${name} failed`);
    const url = linkOf(res);
    const f = url && localMediaPath(url);
    if (!f) throw new StoryError(`${name} returned no usable file: ${t.slice(0, 200)}`);
    return { url, file: f, text: t };
  };

  /** Tries `attempt(i)` up to `times`; `verify` throws a reason when the result is not good enough. */
  const withRetries = async (label, times, attempt, verify) => {
    let last;
    for (let i = 0; i < times; i++) {
      try {
        const r = await attempt(i);
        await verify?.(r);
        if (i > 0) check(true, `${label}: good on try ${i + 1}`);
        return r;
      } catch (err) {
        last = err;
        // credit or daily limits will not get better by retrying
        if (/credit|limit reached|Not enough/i.test(String(err?.message))) break;
      }
    }
    throw new StoryError(`${label}: ${last?.message || last}`);
  };

  // 1. characters --------------------------------------------------------------------
  step('characters', `Drawing ${plan.characters.length} character(s)`);
  const cast = {};
  for (const c of plan.characters) {
    const strict = [
      '',
      ' The background must be ONE flat bright green colour with nothing else on it.',
      ' IMPORTANT: show the WHOLE body from the top of the head to the shoes, smaller in the frame, on a flat bright green background.',
    ];
    cast[c.id] = await withRetries(
      `character ${c.name}`,
      3,
      (i) =>
        make('generate_image', {
          prompt:
            `${style}. One single character: ${c.name}, ${c.look}. Full body from head to feet, standing, body turned three-quarters ` +
            'towards the viewer, legs slightly apart, arms relaxed at the sides, centred with empty space around the whole body. ' +
            `Plain flat bright green (#00FF00) background, no shadow, no ground, no props, no text. The character wears nothing green.${strict[i]}`,
          aspect_ratio: '9:16',
        }),
      async (r) => {
        const k = await keyCharacter(r.file);
        const b = k.box;
        const margin = Math.round(Math.min(b.width, b.height) * 0.01);
        if (b.minY <= margin || b.maxY >= b.height - 1 - margin) throw new Error('the body touches the top or bottom edge (cut off)');
        if (k.height < b.height * 0.35) throw new Error('the figure is too small');
        const ratio = k.width / k.height;
        if (ratio > 1.6) throw new Error('the figure is not a standing full body');
        r.ratio = ratio;
      },
    );
    check(true, `character ${c.name}: cut out cleanly, full body`);
  }

  // 2. talk drawings ---------------------------------------------------------------
  const speakers = [...new Set(plan.lines.map((l) => l.speaker).filter(Boolean))];
  step('talk drawings', speakers.length ? `Drawing talking faces for ${speakers.length} character(s)` : 'No speaking characters');
  const talk = {};
  for (const id of speakers) {
    const c = plan.characters.find((x) => x.id === id);
    try {
      talk[id] = await withRetries(
        `talking ${c.name}`,
        2,
        () =>
          make('generate_image', {
            prompt:
              `${style}. Exactly the same character as in the reference picture: ${c.name}, ${c.look}. Same pose, same size, same ` +
              'clothes and colours, but with the mouth wide open as if talking. Full body from head to feet, plain flat bright green ' +
              '(#00FF00) background, no text.',
            aspect_ratio: '9:16',
            reference_image_urls: [cast[id].url],
          }),
        async (r) => {
          const k = await keyCharacter(r.file);
          const ratio = k.width / k.height;
          if (Math.abs(ratio - cast[id].ratio) / cast[id].ratio > 0.3) throw new Error('the drawing does not match the character');
        },
      );
      check(true, `talking face for ${c.name}`);
    } catch (err) {
      // not fatal: the head still nods while the character talks
      check(false, `talking face for ${c.name} skipped (${String(err.message).slice(0, 120)})`);
    }
  }

  // 3. backgrounds -----------------------------------------------------------------
  step('backgrounds', `Painting ${plan.places.length} place(s)`);
  const bg = {};
  for (const p of plan.places) {
    bg[p.id] = await withRetries(
      `place ${p.id}`,
      2,
      () =>
        make('generate_image', {
          prompt:
            `${style}. Background scene: ${p.look}. Vertical 9:16 composition, wide view, open empty ground in the lower third ` +
            'where characters will stand. No people, no animals, no characters, no text, no letters, no signs.',
          aspect_ratio: '9:16',
        }),
      async (r) => {
        if (await isGreenScreen(r.file)) throw new Error('came out as a green screen');
      },
    );
    check(true, `place ${p.id}: background ok`);
  }

  // 4. voice: one recording per line -------------------------------------------------
  step('voice', `Recording ${plan.lines.length} line(s)`);
  const voice = [];
  for (const [i, l] of plan.lines.entries()) {
    const r = await withRetries(
      `voice line ${i + 1}`,
      2,
      () => make('generate_speech', { text: l.text, ...(plan.voice ? { voice: plan.voice } : {}), ...(plan.voice_style ? { instructions: plan.voice_style } : {}) }),
      async (x) => {
        const s = await probeSeconds(x.file);
        if (!(s > 0.3)) throw new Error('the recording is empty');
        x.seconds = s;
      },
    );
    voice.push(r);
  }
  // one voiceover: every line followed by a short pause, so scene i starts exactly at its line
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'story-'));
  let voiceUrl;
  const sceneSeconds = voice.map((v) => Math.round((v.seconds + GAP) * 100) / 100);
  try {
    const args = ['-hide_banner', '-loglevel', 'error', '-y'];
    voice.forEach((v) => args.push('-i', v.file));
    const parts = voice.map((v, i) => `[${i}:a]aresample=44100,aformat=channel_layouts=mono,apad=pad_dur=${GAP},atrim=0:${sceneSeconds[i]}[a${i}]`);
    const filter = `${parts.join(';')};${voice.map((_, i) => `[a${i}]`).join('')}concat=n=${voice.length}:v=0:a=1[out]`;
    const out = path.join(tmp, 'voice.mp3');
    args.push('-filter_complex', filter, '-map', '[out]', '-c:a', 'libmp3lame', '-b:a', '160k', out);
    await run(config.ffmpegPath, args, 120_000);
    voiceUrl = saveMediaFile(out, 'mp3').url;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const voiceTotal = sceneSeconds.reduce((a, b) => a + b, 0);
  check(true, `voice: ${plan.lines.length} lines, ${voiceTotal.toFixed(1)}s`);

  // 5. music -----------------------------------------------------------------------------
  step('music', plan.music === 'none' ? 'No music' : 'Adding music');
  let music = {};
  if (plan.music !== 'none') {
    const mood = plan.music || 'gentle playful storybook music';
    if (tools.musicLibrary?.length) {
      music = { music: mood };
      check(true, 'music: from the library');
    } else {
      try {
        const m = await make('generate_music', { prompt: `${mood}, instrumental background music for a short animated story, no vocals` });
        music = { music_url: m.url };
        check(true, 'music: generated');
      } catch (err) {
        check(false, `music skipped (${String(err.message).slice(0, 120)})`);
      }
    }
  }

  // 6. scenes ------------------------------------------------------------------------------
  step('scenes', `Animating ${plan.lines.length} scene(s)`);
  const camCycle = ['push_in', 'static', 'pan_right', 'pull_out', 'pan_left'];
  let camI = 0;
  const specs = plan.lines.map((l, i) => {
    const actor = l.actor || l.speaker || null;
    const action = l.action || (l.speaker && l.speaker === actor ? 'talk' : 'idle');
    const others = [...new Set([...(l.with || []), ...(l.speaker && l.speaker !== actor ? [l.speaker] : [])])].filter((x) => x !== actor).slice(0, 2);
    const people = [];
    const two = others.length > 0;
    if (actor) {
      people.push({
        id: actor,
        image_url: cast[actor].url,
        motion: action,
        position: two ? 'left' : 'center',
        height: two ? 0.5 : 0.56,
        ...(talk[actor] && (action === 'talk' || l.speaker === actor) ? { talk_image_url: talk[actor].url } : {}),
      });
    }
    others.forEach((o, j) => {
      const speaks = l.speaker === o;
      people.push({
        id: o,
        image_url: cast[o].url,
        motion: speaks ? 'talk' : 'idle',
        position: j === 0 ? 'right' : 'center',
        flip: true,
        height: 0.5,
        ...(speaks && talk[o] ? { talk_image_url: talk[o].url } : {}),
      });
    });
    let camera = l.camera;
    let impact = [];
    if (!camera) {
      if (['jump', 'fall', 'tremble'].includes(action)) camera = 'static';
      else if (action === 'talk') camera = 'push_in';
      else camera = camCycle[camI++ % camCycle.length];
    }
    if (action === 'jump') impact = [1.1];
    else if (action === 'fall') impact = [0.8];
    else if (action === 'tremble') impact = [0.3];
    const talking = people.some((p) => p.motion === 'talk' && p.talk_image_url);
    return {
      background_url: bg[l.place].url,
      seconds: sceneSeconds[i],
      camera,
      ...(impact.length ? { impact_at: impact.filter((x) => x < sceneSeconds[i]) } : {}),
      ...(talking ? { voiceover_url: voice[i].url, voice_start: 0 } : {}),
      characters: people.map(({ id: _id, ...p }) => p),
    };
  });

  const scenes = new Array(specs.length).fill(null);
  const res = await tools.call('animate_scenes', { scenes: specs });
  const t = textOf(res);
  for (const m of t.matchAll(/^(\d+)\. (https?:\/\/\S+\.mp4)$/gm)) scenes[Number(m[1]) - 1] = m[2];
  for (let i = 0; i < specs.length; i++) {
    if (scenes[i]) continue;
    // retry once with the simplest motion, then fall back to the still background
    const simple = { ...specs[i], characters: specs[i].characters.map((c) => ({ ...c, motion: 'idle', talk_image_url: undefined })) };
    try {
      scenes[i] = (await make('animate_scene', simple)).url;
      check(false, `scene ${i + 1}: animated with a simpler motion`);
    } catch {
      scenes[i] = specs[i].background_url;
      check(false, `scene ${i + 1}: shown as a still picture`);
    }
  }
  check(true, `scenes: ${specs.length} queued`);

  // 7. assembly (waits for the queued scenes) ----------------------------------------------
  step('assembly', 'Putting the video together');
  const assemble = async (captions) => {
    const args = {
      scenes: scenes.map((u, i) => ({ media_url: u, seconds: sceneSeconds[i] })),
      voiceover_url: voiceUrl,
      caption_style: captions,
      ...(plan.language ? { language: plan.language } : {}),
      ...(plan.title ? { title: plan.title } : {}),
      ...music,
    };
    const deadline = Date.now() + 25 * 60_000;
    for (;;) {
      const r = await tools.call('assemble_short', args);
      const txt = textOf(r);
      if (r?.isError) throw new StoryError(txt.slice(0, 400));
      if (/still rendering/i.test(txt) && Date.now() < deadline) continue;
      const url = txt.match(/(https?:\/\/\S+\.mp4)/)?.[1];
      const f = url && localMediaPath(url);
      if (!f) throw new StoryError(`assembly returned no video: ${txt.slice(0, 200)}`);
      return { url, file: f };
    }
  };
  let video;
  try {
    video = await assemble('words');
  } catch (err) {
    check(false, `assembly retried with simpler captions (${String(err.message).slice(0, 120)})`);
    video = await assemble('scene');
  }
  const info = await probe(video.file);
  const seconds = info.seconds;
  const okLen = Math.abs(seconds - voiceTotal) < 2.5;
  check(okLen, `final length ${seconds.toFixed(1)}s (voice ${voiceTotal.toFixed(1)}s)`);
  check(info.hasAudio, 'sound track present');
  if (!info.hasVideo || !(seconds > 1)) throw new StoryError('The finished file is not a playable video.');
  step('assembly', 'Done');
  return { url: video.url, seconds };
}
