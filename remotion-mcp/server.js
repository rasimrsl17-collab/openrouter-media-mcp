// studio MCP: AI media (pictures, video clips, music, voice) through OpenRouter/LiteLLM, paid from each user's credit,
// video editing with FFmpeg (editor.js), and posting to the user's own social accounts (social.js).
// Transport: streamable HTTP at POST /mcp. Auth: X-API-Key (shared secret) + X-User-ID (LibreChat user).
// Each user's files are under DATA_DIR/users/<user-hash>/media and served at /files/<user-hash>/media/...

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CreditError, available, initBudget, pendingFor } from './budget.js';
import * as media from './media.js';
import { safeDownload } from './egress.js';
import * as social from './social.js';
import { EditError, FORMATS, extendAudio, makeVideo, probe } from './editor.js';
import { WebError, importMedia, readWebsite } from './web.js';
import * as stock from './stock.js';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const env = (k, d) => (process.env[k] ?? '').trim() || d;
const PORT = Number(env('PORT', '3700'));
const SECRET = env('MCP_SHARED_SECRET', '');
const DATA_DIR = path.resolve(env('DATA_DIR', '/data/remotion'));
const PUBLIC = env('PUBLIC_BASE_URL', `http://localhost:${PORT}`).replace(/\/+$/, '');
// one edit at a time uses all the CPU and finishes each video sooner than two sharing it
const EDIT_PARALLEL = Number(env('EDIT_PARALLEL', '1'));
const MAX_SECONDS = Number(env('EDIT_MAX_SECONDS', '600')); // longest edited video / extended music (10 minutes)
const MAX_SCENES = Number(env('EDIT_MAX_SCENES', '200'));
const MIN_FREE_MB = Number(env('MIN_FREE_MB', '600'));
const WAIT_MAX = 240;
const GUIDE = fs.readFileSync(path.join(HERE, 'guide.md'), 'utf8');
const RETENTION_DAYS = Number(env('RETENTION_DAYS', '14'));
const MEDIA_ALLOW_HOSTS = env('MEDIA_INFO_ALLOW_HOSTS', '').split(',').filter(Boolean); // tests only, e.g. 127.0.0.1:8766

if (!SECRET) {
  console.error('MCP_SHARED_SECRET is required');
  process.exit(1);
}
let FFMPEG_OK = false;
try {
  execFileSync(env('FFMPEG_BIN', 'ffmpeg'), ['-hide_banner', '-version'], { stdio: 'ignore' });
  FFMPEG_OK = true;
} catch {
  console.error('[ffmpeg] not found: make_video and extend_audio will fail');
}
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.chmodSync(DATA_DIR, 0o700);
fs.rmSync(path.join(DATA_DIR, 'tmp'), { recursive: true, force: true }); // work folders left by a stopped edit
initBudget(DATA_DIR);
for (const f of ['ledger.json', 'counts.json', 'videos.json', 'usage.jsonl']) {
  try {
    fs.chmodSync(path.join(DATA_DIR, f), 0o600);
  } catch {}
}
const FFMPEG = { bin: env('FFMPEG_BIN', 'ffmpeg'), args: [], cwd: DATA_DIR };

// ---------------------------------------------------------------- users, files

const userHash = (uid) => crypto.createHmac('sha256', SECRET).update(uid).digest('hex').slice(0, 24);
function userDir(uid) {
  const d = path.join(DATA_DIR, 'users', userHash(uid));
  fs.mkdirSync(path.join(d, 'media'), { recursive: true });
  return d;
}
const fileUrl = (uid, abs) =>
  `${PUBLIC}/files/${userHash(uid)}/${path.relative(userDir(uid), abs).split(path.sep).map(encodeURIComponent).join('/')}`;

const mediaDir = (uid) => path.join(userDir(uid), 'media');
/** Our own media link -> local file of this user (or null). */
function localFile(uid, url) {
  const prefix = `${PUBLIC}/files/${userHash(uid)}/media/`;
  if (!String(url).startsWith(prefix)) return null;
  const name = decodeURIComponent(String(url).slice(prefix.length));
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  const p = path.join(mediaDir(uid), name);
  return fs.existsSync(p) ? p : null;
}
const ownFile = (uid, url) => Boolean(localFile(uid, url));

class UserError extends Error {}

// ---------------------------------------------------------------- daily limits

const COUNTS = path.join(DATA_DIR, 'counts.json');
const LIMITS = {
  edit: Number(env('EDITS_PER_DAY', '30')),
  post: Number(env('POSTS_PER_DAY', '10')), // social posts per user (free for the user, paid by the site)
  web: Number(env('WEB_READS_PER_DAY', '100')), // pages read + files imported per user
  stock: Number(env('STOCK_SEARCHES_PER_DAY', '60')), // free stock searches per user (Pixabay allows 100 a minute per key)
};
/** Daily counters per user. delta 0: is there room today? 1: count one, -1: give one back. */
function take(uid, kind, delta) {
  const day = new Date().toISOString().slice(0, 10);
  let c = {};
  try {
    c = JSON.parse(fs.readFileSync(COUNTS, 'utf8'));
  } catch {}
  if (c.day !== day) c = { day, users: {} };
  const key = `${uid}\u0000${kind}`;
  const n = c.users[key] || 0;
  if (delta === 0) return n < LIMITS[kind];
  c.users[key] = Math.max(0, n + delta);
  fs.writeFileSync(COUNTS + '.tmp', JSON.stringify(c), { mode: 0o600 });
  fs.renameSync(COUNTS + '.tmp', COUNTS);
  return true;
}

// ---------------------------------------------------------------- jobs: edits (FFmpeg, queued) and AI media

const jobs = new Map(); // id -> job
let running = 0;
const queue = [];

/** Free memory in MB: the container limit (cgroup) if there is one, else the machine's. */
function freeMb() {
  try {
    const max = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (max !== 'max') {
      const cur = Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8'));
      // page cache (inactive_file) is given back when needed: do not count it as used
      const inactive = Number(/^inactive_file (\d+)/m.exec(fs.readFileSync('/sys/fs/cgroup/memory.stat', 'utf8'))?.[1] || 0);
      return (Number(max) - (cur - inactive)) / 1048576;
    }
  } catch {}
  try {
    const m = /MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Number(m[1]) / 1024;
  } catch {}
  return os.freemem() / 1048576;
}

function pump() {
  while (running < EDIT_PARALLEL && queue.length) {
    if (freeMb() < MIN_FREE_MB && running > 0) break; // wait for memory
    const job = queue.shift();
    if (job.state === 'cancelled') continue;
    running++;
    runEdit(job).finally(() => {
      running--;
      pump();
    });
  }
}
setInterval(pump, 3000).unref();

async function runEdit(job) {
  job.state = 'running';
  job.started = Date.now();
  try {
    const r = await job.task(job);
    job.result = r;
    job.state = 'done';
  } catch (err) {
    job.result = { ok: false, error: err.message };
    job.state = job.state === 'cancelled' ? 'cancelled' : 'failed';
    if (!(err instanceof EditError)) console.error('[edit]', job.id, err);
    if (job.onFail) job.onFail();
  }
  job.finished = Date.now();
}

function startEdit(uid, label, task) {
  const job = { id: crypto.randomBytes(6).toString('hex'), uid, spec: { mode: label }, task, abort: new AbortController(), state: 'queued', created: Date.now(), progress: 0 };
  jobs.set(job.id, job);
  queue.push(job);
  pump();
  return job;
}

// submitted AI videos are kept on disk until they finish, so a restart does not lose them (they are paid)
const VIDEOS = path.join(DATA_DIR, 'videos.json');
const videoStore = {
  read() {
    try {
      return JSON.parse(fs.readFileSync(VIDEOS, 'utf8'));
    } catch {
      return [];
    }
  },
  write(list) {
    fs.writeFileSync(VIDEOS + '.tmp', JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(VIDEOS + '.tmp', VIDEOS);
  },
  add(rec) {
    this.write([...this.read().filter((r) => r.jobId !== rec.jobId), rec]);
  },
  remove(rec) {
    this.write(this.read().filter((r) => r.jobId !== rec.jobId));
  },
};
const videoResult = (uid) => (r) => (r.ok ? { ok: true, url: fileUrl(uid, r.file), seconds: r.seconds, resolution: r.resolution } : r);

function startMediaJob(uid, label, task, finish, id) {
  const mine = [...jobs.values()].filter((j) => j.uid === uid && j.media && (j.state === 'queued' || j.state === 'running'));
  if (!id && mine.length >= 3) throw new UserError(`You already have ${mine.length} media jobs running. Wait for them with job_status.`);
  const job = { id: id || crypto.randomBytes(6).toString('hex'), uid, media: true, spec: { mode: label }, state: 'running', created: Date.now(), started: Date.now() };
  jobs.set(job.id, job);
  task(job)
    .then((r) => finish(r))
    .catch((err) => ({ ok: false, error: err.message }))
    .then((r) => {
      job.result = r;
      if (job.state !== 'cancelled') job.state = r.ok ? 'done' : 'failed';
      job.finished = Date.now();
    });
  return job;
}

function view(job) {
  const v = { job_id: job.id, kind: job.spec.mode, state: job.state };
  if (job.state === 'queued') v.queue_position = queue.indexOf(job) + 1;
  if (job.state === 'running' && job.stage) v.stage = job.stage;
  if (job.state === 'running' && !job.media) v.progress_percent = job.progress;
  if (job.state === 'queued' || job.state === 'running') {
    v.next = `Not finished. Call job_status with job_id ${job.id} now. Do not answer the user until it is done or failed.`;
  } else {
    v.result = job.result;
    if (job.spec.mode === 'edit') v.next = job.result?.ok ? 'Done. Now answer the user with result.url.' : 'Fix the problem named in the error and call make_video again.';
  }
  return v;
}

async function waitFor(job, seconds, signal) {
  const end = Date.now() + Math.max(0, Math.min(seconds, WAIT_MAX)) * 1000;
  while (Date.now() < end && (job.state === 'queued' || job.state === 'running') && !signal?.aborted) {
    await new Promise((r) => setTimeout(r, 1000));
  }
  return view(job);
}

// delete files not touched for RETENTION_DAYS (keeps the disk from filling up)
function cleanup() {
  if (!(RETENTION_DAYS > 0)) return;
  const cutoff = Date.now() - RETENTION_DAYS * 86400000;
  const root = path.join(DATA_DIR, 'users');
  if (!fs.existsSync(root)) return;
  const inUse = new Set([...jobs.values()].filter((j) => j.state === 'queued' || j.state === 'running').flatMap((j) => j.files || []));
  let removed = 0;
  for (const u of fs.readdirSync(root)) {
    for (const sub of ['projects', 'media']) {
      const d = path.join(root, u, sub);
      if (!fs.existsSync(d)) continue;
      for (const name of fs.readdirSync(d)) {
        const p = path.join(d, name);
        try {
          if (fs.statSync(p).mtimeMs < cutoff && !inUse.has(p)) {
            fs.rmSync(p, { recursive: true, force: true });
            removed++;
          }
        } catch {}
      }
    }
  }
  if (removed) console.log(`[cleanup] removed ${removed} old files (older than ${RETENTION_DAYS} days)`);
}
setTimeout(cleanup, Number(env('CLEANUP_DELAY_MS', '60000'))).unref();
setInterval(cleanup, 6 * 3600_000).unref();

// drop finished jobs after a day
setInterval(() => {
  for (const [id, j] of jobs) if (j.finished && Date.now() - j.finished > 86400000) jobs.delete(id);
}, 3600000).unref();

// ---------------------------------------------------------------- tools

/** Checks that a link is this user's own file and returns its path. */
function mine(uid, url, what) {
  const f = localFile(uid, url);
  if (!f) throw new UserError(`${what}: ${url} is not a file made in this chat (use the links the tools returned).`);
  return f;
}

const scene = z.object({
  url: z.string().url().optional().describe('picture or video link made in this chat; leave out for a plain colour'),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('background colour when there is no url, e.g. #0b1020'),
  seconds: z.number().min(0.5).max(600).optional().describe('length; default: pictures/colours 4 s, videos their full length'),
  start: z.number().min(0).max(3600).optional().describe('video only: start this many seconds into the clip'),
  text: z.string().max(300).optional().describe('words on screen (any language); keep it short'),
  text_position: z.enum(['top', 'center', 'bottom']).default('bottom'),
  zoom: z.boolean().default(true).describe('pictures: slow camera move'),
  keep_audio: z.boolean().default(true).describe('videos: keep the clip\'s own sound'),
});

const tools = {
  studio_guide: {
    description: 'How to make videos with this server (tools, order, limits). Read it once before the first video.',
    schema: z.object({}),
    run: async () => GUIDE,
  },

  make_video: {
    description:
      'Edit a video with FFmpeg (fast, no AI cost): scenes in order (pictures, AI clips, plain colours) with text on screen, ' +
      'fade between scenes, background music (looped to the full length) and a voice-over. Up to 10 minutes. ' +
      'Returns job_id: call job_status until done; the result has the mp4 link.',
    schema: z.object({
      scenes: z.array(scene).min(1).max(MAX_SCENES),
      format: z.enum(Object.keys(FORMATS)).default('9:16'),
      fade: z.boolean().default(true).describe('fade to black between scenes; false = hard cuts'),
      music_url: z.string().url().optional(),
      music_volume: z.number().min(0).max(2).optional().describe('default 0.25 with a voice-over, else 0.8'),
      voice_url: z.string().url().optional(),
      voice_start: z.number().min(0).max(600).default(0).describe('seconds from the start when the voice-over begins'),
      wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX),
    }),
    run: async (a, uid, signal) => {
      if (!take(uid, 'edit', 0)) throw new UserError(`Daily limit of edited videos reached (${LIMITS.edit}).`);
      const scenes = [];
      let total = 0;
      for (const [i, s] of a.scenes.entries()) {
        const sc = { ...s };
        if (s.url) {
          sc.file = mine(uid, s.url, `scene ${i + 1}`);
          if (/\.(mp4|mov|webm)$/i.test(sc.file)) {
            sc.info = await probe(sc.file);
            const left = Math.max(0.5, (sc.info.seconds || 4) - (s.start || 0));
            sc.seconds = Math.min(s.seconds ?? left, left);
          } else if (/\.(png|jpe?g|webp)$/i.test(sc.file)) sc.seconds = s.seconds ?? 4;
          else throw new UserError(`scene ${i + 1}: only pictures and videos can be scenes (not ${path.extname(sc.file)})`);
        } else sc.seconds = s.seconds ?? 4;
        total += sc.seconds;
        scenes.push(sc);
      }
      if (total > MAX_SECONDS) throw new UserError(`The video would be ${Math.round(total)} s; the longest is ${MAX_SECONDS} s.`);
      const music = a.music_url ? mine(uid, a.music_url, 'music_url') : null;
      const voice = a.voice_url ? mine(uid, a.voice_url, 'voice_url') : null;
      const out = path.join(mediaDir(uid), `edit-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.mp4`);
      take(uid, 'edit', 1);
      const job = startEdit(uid, 'edit', (job) =>
        makeVideo({
          scenes, format: a.format, fade: a.fade, music, musicVolume: a.music_volume, voice, voiceStart: a.voice_start, out,
          work: path.join(DATA_DIR, 'tmp', `edit-${job.id}`) /* same disk as the output */, signal: job.abort.signal, onProgress: (p) => (job.progress = p),
        }).then((r) => ({ ok: true, url: fileUrl(uid, r.file), seconds: r.seconds, size: `${r.width}x${r.height}` })),
      );
      job.files = [...scenes.map((s) => s.file).filter(Boolean), music, voice].filter(Boolean);
      job.onFail = () => take(uid, 'edit', -1);
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  extend_audio: {
    description:
      'Make a longer track from music made in this chat by repeating it with soft crossfades (no AI cost), up to 10 minutes. ' +
      'make_video already loops music by itself; use this when the user wants a long music file.',
    schema: z.object({ url: z.string().url(), seconds: z.number().min(5).max(600), wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX) }),
    run: async (a, uid, signal) => {
      const file = mine(uid, a.url, 'url');
      const out = path.join(mediaDir(uid), `long-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.mp3`);
      const job = startEdit(uid, 'audio', (job) =>
        extendAudio({ file, seconds: a.seconds, out, signal: job.abort.signal }).then((r) => ({ ok: true, url: fileUrl(uid, r.file), seconds: r.seconds })),
      );
      job.files = [file];
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  job_status: {
    description: 'State of a make_video / extend_audio / generate_video job; waits up to wait_seconds for it to finish.',
    schema: z.object({ job_id: z.string(), wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX) }),
    run: async (a, uid, signal) => {
      const job = jobs.get(a.job_id.trim());
      if (!job || job.uid !== uid) throw new UserError('No such job.');
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  cancel_job: {
    description: 'Stop a make_video / extend_audio job. (An AI video cannot be stopped: it is already paid.)',
    schema: z.object({ job_id: z.string() }),
    run: async (a, uid) => {
      const job = jobs.get(a.job_id.trim());
      if (!job || job.uid !== uid) throw new UserError('No such job.');
      if (job.media) throw new UserError('An AI video cannot be stopped once it is sent (it is already paid). Wait for it with job_status.');
      if (job.state === 'queued' || job.state === 'running') {
        const wasQueued = job.state === 'queued';
        job.state = 'cancelled';
        job.abort.abort();
        if (wasQueued) {
          job.result = { ok: false, error: 'cancelled' };
          job.finished = Date.now();
          const i = queue.indexOf(job);
          if (i >= 0) queue.splice(i, 1);
          if (job.onFail) job.onFail();
        }
      }
      return view(job);
    },
  },

  generate_image: {
    description:
      'Make a picture with AI (paid from the user\'s credit). Returns a link to use as a scene in make_video ' +
      'or as first_frame_url of generate_video. Write the prompt in English; ask for no text in the picture.',
    schema: z.object({
      prompt: z.string().min(3).max(4000),
      aspect_ratio: z.enum(['9:16', '16:9', '1:1', '4:5', '3:4', '4:3']).default('9:16'),
      model: z.enum([...media.IMAGE_LITELLM, ...media.IMAGE_DIRECT]).optional()
        .describe('Leave out: the cheapest model is used (with reference pictures: the cheapest that accepts them). Name one only if the user asked for it'),
      reference_image_urls: z.array(z.string().url()).max(4).optional()
        .describe('Earlier picture links to keep the same character/product/style (uses a model that accepts references)'),
    }),
    run: async (a, uid) => {
      const r = await media.generateImage(uid, mediaDir(uid), a, { localFile: (u) => localFile(uid, u), ffmpeg: FFMPEG });
      return { ok: true, url: fileUrl(uid, r.file) };
    },
  },

  generate_music: {
    description: 'Make background music with AI (paid). Describe genre, mood, instruments, tempo; say "instrumental". Returns an mp3 link (music_url of make_video). For long videos make_video loops it; extend_audio makes a longer track.',
    schema: z.object({
      prompt: z.string().min(3).max(2000),
      model: z.enum(media.MUSIC_LITELLM).optional()
        .describe('Leave out: the cheapest (a short clip, looped by make_video for long videos). A "pro" model only if the user asked for a full song'),
    }),
    run: async (a, uid) => {
      const r = await media.generateMusic(uid, mediaDir(uid), a);
      return { ok: true, url: fileUrl(uid, r.file), next: 'Use get_media_info for its length.' };
    },
  },

  generate_speech: {
    description: 'Read text aloud with an AI voice (paid). Any language. Returns an audio link (voice_url of make_video); use get_media_info for its length.',
    schema: z.object({
      text: z.string().min(1).max(12000).describe('long text (a long voice-over) is read in pieces and joined into one file'),
      voice: z.string().max(80).optional().describe('Leave out for the default voice. Only a voice name the model lists; an unknown name is replaced by the default'),
      model: z.enum(media.TTS_MODELS.length ? media.TTS_MODELS : ['none']).optional(),
    }),
    run: async (a, uid) => {
      const r = await media.generateSpeech(uid, mediaDir(uid), a);
      return { ok: true, url: fileUrl(uid, r.file), voice: r.voice, ...(r.note ? { note: r.note } : {}) };
    },
  },

  generate_video: {
    description:
      'Make an AI video clip with sound (paid; each model has its own longest clip, up to 15-30 s; takes 1-5 minutes). ' +
      'first_frame_url: a picture link to start from (e.g. from generate_image). Returns job_id: call job_status until done; ' +
      'the result has the mp4 link, usable as a scene in make_video. Longer videos = several clips joined with make_video.',
    schema: z.object({
      prompt: z.string().min(3).max(4000),
      first_frame_url: z.string().url().optional(),
      duration: z.number().int().min(2).max(30).optional(),
      aspect_ratio: z.enum(['9:16', '16:9', '1:1']).default('9:16'),
      resolution: z.enum(['360p', '480p', '720p', '1080p']).optional()
        .describe('leave out = the lowest (cheapest, 480p or lower); 720p/1080p only when the user asked for it'),
      model: z.enum(media.VIDEO_MODELS.length ? media.VIDEO_MODELS : ['none']).optional()
        .describe('leave out = the cheapest model that can do this request (start picture, aspect ratio, length, resolution); another one only when the user asked for it'),
      wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX),
    }),
    run: async (a, uid, signal) => {
      if (!media.VIDEO_MODELS.length) throw new UserError('Video is not set up on this server.');
      await available(uid).then((left) => {
        if (left <= 0) throw new UserError('Not enough credit for a video.');
      });
      const job = startMediaJob(
        uid,
        'video',
        media.videoTask(uid, mediaDir(uid), a, { localFile: (u) => localFile(uid, u), ffmpeg: FFMPEG, persist: videoStore }),
        videoResult(uid),
      );
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  ...(social.socialEnabled
    ? {
        social_accounts: {
          description: "The user's own connected social media accounts (id, platform, username). Use the ids in social_post.",
          schema: z.object({}),
          run: async (a, uid) => {
            const accounts = await social.listAccounts(userHash(uid));
            return { accounts, next: accounts.length ? undefined : 'No account connected yet: offer social_connect_account.' };
          },
        },
        social_connect_account: {
          description:
            'A link the user opens to connect one of THEIR OWN social accounts (log in on the platform). Give the link to the user; ' +
            'after they finish, call social_accounts.',
          schema: z.object({ platform: z.enum(social.PLATFORMS) }),
          run: async (a, uid) => ({ url: await social.connectUrl(userHash(uid), a.platform), next: 'Give this link to the user. When they say they are done, call social_accounts.' }),
        },
        social_post: {
          description:
            "Publish (or schedule) a post with the user's own video/pictures to the user's own connected accounts. " +
            'ALWAYS two calls: the first (no confirm_token) returns a preview and confirm_token; show the preview to the user and ' +
            'call again with the token ONLY after the user clearly says yes. Media must be links made in this chat (rendered video or AI media).',
          schema: z.object({
            caption: z.string().min(1).max(2200),
            media_urls: z.array(z.string().url()).min(1).max(10),
            account_ids: z.array(z.string().min(3).max(80)).min(1).max(10),
            title: z.string().max(100).optional().describe('YouTube title; default: first line of the caption'),
            scheduled_at: z.string().optional().describe('ISO 8601 time to publish later; empty = now'),
            ai_generated: z.boolean().default(true).describe('mark the content as AI-generated where the platform supports it'),
            confirm_token: z.string().max(40).optional(),
          }),
          run: async (a, uid) => {
            const notMine = a.media_urls.filter((u) => !ownFile(uid, u));
            if (notMine.length) throw new UserError(`Only files made in this chat can be posted. Not found: ${notMine.join(', ')}`);
            if (a.confirm_token) {
              if (!take(uid, 'post', 0)) throw new UserError(`Daily limit of posts reached (${LIMITS.post}).`);
              const r = await social.post(userHash(uid), a);
              take(uid, 'post', 1);
              return r;
            }
            return social.post(userHash(uid), a);
          },
        },
        social_post_status: {
          description: 'Status of a post made with social_post, with the link of each published post or the error per account.',
          schema: z.object({ post_id: z.string() }),
          run: async (a, uid) => social.postStatus(userHash(uid), a.post_id),
        },
      }
    : {}),

  read_website: {
    description:
      'Read a web page the user gave (their site, product or offer): title, description, headings, text, picture links. ' +
      'Use it to plan an ad or content from real facts. Free.',
    schema: z.object({ url: z.string().min(4).max(2000) }),
    run: async (a, uid) => {
      if (!take(uid, 'web', 0)) throw new UserError(`Daily limit of web reads reached (${LIMITS.web}).`);
      take(uid, 'web', 1);
      return readWebsite(a.url.trim());
    },
  },

  ...(stock.enabled()
    ? {
        find_stock: {
          description:
            'FREE real stock video clips or photos (Pixabay) saved into this chat, for common real-world shots: people, ' +
            'places, nature, food, work, devices in hands, emotions. Search the concrete subject + action in 2-4 English ' +
            "words. Only results whose tags contain the search words are returned; still check `tags` fit the scene. " +
            "Not for the user's own product/app/brand/screen, named places/people or abstract ideas. Returns links for make_video scenes.",
          schema: z.object({
            query: z.string().min(2).max(100).describe('short English search words, e.g. "city night traffic"'),
            kind: z.enum(['video', 'photo']).default('video'),
            orientation: z.enum(['vertical', 'horizontal', 'square', 'any']).default('any')
              .describe('shape of the video you are making (9:16 = vertical); other shapes are used if too few, and cropped'),
            count: z.number().int().min(1).max(5).default(2),
            min_seconds: z.number().min(1).max(120).optional().describe('video: shortest clip length wanted'),
            max_seconds: z.number().min(1).max(600).optional(),
            resolution: z.enum(['360p', '480p', '720p', '1080p']).default('480p').describe('480p unless the user asked for more'),
            page: z.number().int().min(1).max(10).default(1).describe('2, 3... for different results with the same words'),
          }),
          run: async (a, uid) => {
            if (!take(uid, 'stock', 0)) throw new UserError(`Daily limit of stock searches reached (${LIMITS.stock}).`);
            take(uid, 'stock', 1);
            const found = await stock.findStock(a, mediaDir(uid));
            if (!found.length) return { ok: false, results: [], hint: 'Nothing found: try other or fewer English words, or page 2.' };
            return {
              ok: true,
              results: found.map(({ file, ...r }) => ({ url: fileUrl(uid, file), ...r })),
              source: 'Pixabay (free to use, no credit needed in the video)',
            };
          },
        },
      }
    : {}),

  import_media: {
    description:
      'Save a picture (png/jpg/webp), video (mp4) or audio (mp3/wav) from a web link into this chat, e.g. a product photo ' +
      'from the user\'s site found with read_website. Returns a link usable as a make_video scene or reference picture. Free.',
    schema: z.object({ url: z.string().url() }),
    run: async (a, uid) => {
      if (!take(uid, 'web', 0)) throw new UserError(`Daily limit of web reads reached (${LIMITS.web}).`);
      take(uid, 'web', 1);
      const f = await importMedia(a.url, mediaDir(uid));
      return { ok: true, url: fileUrl(uid, f), ...(await probe(f).catch(() => ({}))) };
    },
  },

  credit_status: {
    description: "The user's remaining credit in USD (shared with chat).",
    schema: z.object({}),
    run: async (a, uid) => {
      const left = await available(uid);
      return { remaining_usd: left === Infinity ? null : +left.toFixed(4), pending_charges_usd: +pendingFor(uid).toFixed(4) };
    },
  },

  get_media_info: {
    description: 'Duration (seconds), size and sound of an audio/video/picture link.',
    schema: z.object({ url: z.string().url() }),
    run: async (a, uid) => {
      if (!/^https?:\/\//.test(a.url)) throw new UserError('url must be http(s)');
      // our own files are read directly; anything else is downloaded through the address filter first
      let file = localFile(uid, a.url);
      let tmp = null;
      if (!file) {
        tmp = path.join(os.tmpdir(), `probe-${crypto.randomBytes(6).toString('hex')}`);
        const host = new URL(a.url).host;
        try {
          if (MEDIA_ALLOW_HOSTS.includes(host)) {
            const res = await fetch(a.url, { signal: AbortSignal.timeout(60_000) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
          } else await safeDownload(a.url, tmp);
        } catch (err) {
          fs.rmSync(tmp, { force: true });
          throw new UserError(`Could not read ${a.url}: ${err.message}`);
        }
        file = tmp;
      }
      try {
        return await probe(file);
      } catch (err) {
        throw new UserError(`Could not read ${a.url}: ${String(err.stderr || err.message).slice(-300)}`);
      } finally {
        if (tmp) fs.rmSync(tmp, { force: true });
      }
    },
  },
};

// ---------------------------------------------------------------- MCP

function buildServer(uid) {
  const server = new Server({ name: 'studio', version: '1.0.0' }, { capabilities: { tools: {} }, instructions: GUIDE });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(tools).map(([name, t]) => ({
      name,
      description: t.description,
      inputSchema: z.toJSONSchema(t.schema, { io: 'input' }),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const t = tools[req.params.name];
    const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });
    if (!t) return fail(`Unknown tool ${req.params.name}`);
    if (!uid && req.params.name !== 'studio_guide') return fail('No user id: this tool works only inside a LibreChat chat.');
    const parsed = t.schema.safeParse(req.params.arguments || {});
    if (!parsed.success) return fail(`Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    try {
      const r = await t.run(parsed.data, uid, extra.signal);
      const content = [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 1) }];
      return { content, isError: r?.result?.ok === false || r?.ok === false };
    } catch (err) {
      if (err instanceof UserError || err instanceof CreditError || err instanceof media.MediaError || err instanceof social.SocialError || err instanceof EditError || err instanceof WebError || err instanceof stock.StockError) return fail(err.message);
      console.error('[tool]', req.params.name, err);
      return fail(`${req.params.name} failed: ${err.message}`);
    }
  });
  return server;
}

// ---------------------------------------------------------------- HTTP

function authorized(req) {
  const got = Buffer.from(String(req.get('x-api-key') || ''));
  const want = Buffer.from(SECRET);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function userIdFrom(req) {
  const raw = String(req.get('x-user-id') || '').trim();
  return !raw || raw.includes('{{') ? '' : raw.slice(0, 64);
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

app.get('/health', (_req, res) => res.json({ ok: true, ffmpeg: FFMPEG_OK, running, queued: queue.length }));

// made files (old Remotion renders under projects/ are still served until they expire)
app.get('/files/:user/{*rest}', (req, res) => {
  const { user } = req.params;
  const rel = [].concat(req.params.rest || []).join('/');
  const okPath =
    /^projects\/[a-z0-9-]+\/out\/[A-Za-z0-9._-]+\.(mp4|jpg|png)$/.test(rel) || /^media\/[A-Za-z0-9._-]+\.(png|jpg|webp|mp3|wav|mp4)$/.test(rel);
  if (!/^[0-9a-f]{24}$/.test(user) || !okPath) {
    return res.status(404).send('not found');
  }
  const abs = path.join(DATA_DIR, 'users', user, rel);
  if (!fs.existsSync(abs)) return res.status(404).send('not found');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(abs, { maxAge: '7d' });
});

app.post('/mcp', async (req, res) => {
  if (!authorized(req)) {
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
    return;
  }
  const server = buildServer(userIdFrom(req));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[mcp]', err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
});
const notAllowed = (_req, res) => res.status(405).set('Allow', 'POST').send('Method Not Allowed');
app.get('/mcp', notAllowed);
app.delete('/mcp', notAllowed);

// finish AI videos that were running when the server stopped (same job ids, so job_status keeps working)
for (const rec of videoStore.read()) {
  startMediaJob(
    rec.uid,
    'video',
    async (job) => {
      job.stage = 'resumed after a restart';
      try {
        return await media.pollVideo(job, rec, { resumed: true });
      } finally {
        videoStore.remove(rec);
      }
    },
    videoResult(rec.uid),
    rec.jobId,
  );
  console.log(`[video] resumed ${rec.jobId} for ${rec.uid}`);
}

app.listen(PORT, () => console.log(`studio MCP (FFmpeg) listening on :${PORT}`));
