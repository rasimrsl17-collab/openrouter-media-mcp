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
import { CreditError, available, endTrial, initBudget, isRestricted, pendingFor } from './budget.js';
import * as trial from './trial.js';
import * as tiers from './tiers.js';
import * as media from './media.js';
import { safeDownload } from './egress.js';
import * as social from './social.js';
import { EditError, FORMATS, SFX, SFX_FILES, cutClip, frameSize, extendAudio, makeThumbnail, makeVideo, probe } from './editor.js';
import { WebError, importMedia, readWebsite } from './web.js';
import * as stock from './stock.js';
import * as clips from './clips.js';
import * as mapvideo from './mapvideo.js';
import * as motion from './motion.js';
import { cartoonTools, mountCartoon } from './cartoon.js';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const env = (k, d) => (process.env[k] ?? '').trim() || d;
const PORT = Number(env('PORT', '3700'));
const SECRET = env('MCP_SHARED_SECRET', '');
const DATA_DIR = path.resolve(env('DATA_DIR', '/data/remotion'));
const PUBLIC = env('PUBLIC_BASE_URL', `http://localhost:${PORT}`).replace(/\/+$/, '');
// one edit at a time uses all the CPU and finishes each video sooner than two sharing it
const EDIT_PARALLEL = Number(env('EDIT_PARALLEL', '2')); // two lanes: a long job does not block everyone
const MAX_SECONDS = Number(env('EDIT_MAX_SECONDS', '1800')); // longest edited video / extended music (30 minutes; each pack has its own, tiers.js)
const MAX_SCENES = Number(env('EDIT_MAX_SCENES', '400'));
const MIN_FREE_MB = Number(env('MIN_FREE_MB', '600'));
const WAIT_MAX = 240;
const GUIDE = fs.readFileSync(path.join(HERE, 'guide.md'), 'utf8');
const RETENTION_DAYS = Number(env('RETENTION_DAYS', '14'));
// long video -> clips
const SOURCE_MAX_MINUTES = Number(env('SOURCE_MAX_MINUTES', '90'));
const SOURCE_MAX_MB = Number(env('SOURCE_MAX_MB', '2000'));
const SOURCE_TTL_HOURS = Number(env('SOURCE_TTL_HOURS', '72'));
const SOURCE_PARALLEL = Number(env('SOURCE_PARALLEL', '2'));
const CLIPS_PER_CALL = 5;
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
// make_map_video needs python3 (numpy, scipy, Pillow) and the border data baked into the image
let MAPS_OK = false;
try {
  execFileSync(env('MAP_PYTHON', 'python3'), ['-c', 'import numpy, scipy.ndimage, PIL.ImageDraw'], { stdio: 'ignore' });
  MAPS_OK = fs.existsSync(path.join(mapvideo.MAP_DATA_DIR, 'hb', 'world_1279.geojson')) && fs.existsSync(path.join(mapvideo.MAP_DATA_DIR, 'ne', 'ne_50m_land.geojson'));
} catch {}
if (!MAPS_OK) console.error(`[maps] python3 with numpy/scipy/Pillow or the map data in ${mapvideo.MAP_DATA_DIR} is missing: make_map_video will fail`);
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.chmodSync(DATA_DIR, 0o700);
fs.rmSync(path.join(DATA_DIR, 'tmp'), { recursive: true, force: true }); // work folders left by a stopped edit
initBudget(DATA_DIR);
trial.initTrial(DATA_DIR);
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
/** A link to this server's files (whether or not the file exists). */
const isOurLink = (url) => String(url).startsWith(`${PUBLIC}/files/`);
/**
 * Our own media link -> local file of this user (or null). The file NAME decides, and it is looked up only in the
 * caller's own folder: chat models often mistype the long folder part of a link when they copy it, and a name
 * (time + random) that exists in the user's own folder can only mean that file.
 */
function localFile(uid, url) {
  if (!isOurLink(url)) return null;
  const m = String(url).slice(PUBLIC.length).match(/^\/files\/[^?#]*?\/?media\/([A-Za-z0-9._-]+)(?:[?#].*)?$/);
  if (!m) return null;
  const p = path.join(mediaDir(uid), m[1]);
  return fs.existsSync(p) && fs.statSync(p).isFile() ? p : null;
}
const ownFile = (uid, url) => Boolean(localFile(uid, url));

class UserError extends Error {}

// ---------------------------------------------------------------- daily limits

const COUNTS = path.join(DATA_DIR, 'counts.json');
const LIMITS = {
  edit: Number(env('EDITS_PER_DAY', '30')),
  post: Number(env('POSTS_PER_DAY', '10')), // social posts per user (free for the user, paid by the site)
  web: Number(env('WEB_READS_PER_DAY', '100')), // pages read + files imported per user
  stock: Number(env('STOCK_SEARCHES_PER_DAY', '60')),
  source: Number(env('SOURCE_MINUTES_PER_DAY', '180')), // minutes of long video loaded (transcribed) per user per day // free stock searches per user (Pixabay allows 100 a minute per key)
};
/** How much of a daily limit is left. */
function leftToday(uid, kind, limit = LIMITS[kind]) {
  let c = {};
  try {
    c = JSON.parse(fs.readFileSync(COUNTS, 'utf8'));
  } catch {}
  const n = c.day === new Date().toISOString().slice(0, 10) ? c.users?.[`${uid}\u0000${kind}`] || 0 : 0;
  return limit - n;
}
/** Daily counters per user. delta 0: is there room today? 1: count one, -1: give one back. */
function take(uid, kind, delta, limit = LIMITS[kind]) {
  const day = new Date().toISOString().slice(0, 10);
  let c = {};
  try {
    c = JSON.parse(fs.readFileSync(COUNTS, 'utf8'));
  } catch {}
  if (c.day !== day) c = { day, users: {} };
  const key = `${uid}\u0000${kind}`;
  const n = c.users[key] || 0;
  if (delta === 0) return n < limit;
  c.users[key] = Math.max(0, n + delta);
  fs.writeFileSync(COUNTS + '.tmp', JSON.stringify(c), { mode: 0o600 });
  fs.renameSync(COUNTS + '.tmp', COUNTS);
  return true;
}

// Posts by pack: a post (one social_post, to any number of the user's accounts) counts on the UTC day it goes out
const POSTS = path.join(DATA_DIR, 'posts.json');
const postLog = () => {
  try {
    return JSON.parse(fs.readFileSync(POSTS, 'utf8'));
  } catch {
    return {};
  }
};
function savePostLog(l) {
  const old = new Date(Date.now() - 21 * 86400_000).toISOString().slice(0, 10);
  for (const u of Object.keys(l)) if (!(l[u] = l[u].filter((x) => x.day >= old)).length) delete l[u];
  fs.writeFileSync(POSTS + '.tmp', JSON.stringify(l), { mode: 0o600 });
  fs.renameSync(POSTS + '.tmp', POSTS);
}
/** Monday (YYYY-MM-DD) of the week of a UTC day. */
const weekOf = (day) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};
/** Can the user post on `day`? null = yes, else the reason. */
function postRoom(uid, T, day) {
  const mine = postLog()[uid] || [];
  if (mine.filter((x) => x.day === day).length >= T.posts_per_day)
    return `There is already ${T.posts_per_day === 1 ? 'a post' : `${T.posts_per_day} posts`} on ${day} (this pack: ${T.posts_per_day} a day). Choose another day.`;
  const days = new Set(mine.filter((x) => weekOf(x.day) === weekOf(day)).map((x) => x.day));
  if (!days.has(day) && days.size >= T.post_days_week)
    return `The week of ${day} already has posts on ${days.size} days (${[...days].sort().join(', ')}); this pack allows posts on ${T.post_days_week} days a week. Choose one of those days (if it has room) or the next week.`;
  return null;
}
function logPost(uid, day, id) {
  const l = postLog();
  (l[uid] ||= []).push({ day, id: id || null });
  savePostLog(l);
}
function unlogPost(uid, id) {
  const l = postLog();
  if (!l[uid]) return;
  const i = l[uid].findIndex((x) => x.id === id);
  if (i >= 0) l[uid].splice(i, 1);
  savePostLog(l);
}
const postText = (t) => (t.post_days_week >= 7 ? `${t.posts_per_day} posts a day, every day` : `${t.posts_per_day} post a day on ${t.post_days_week} days a week`);

/** The user's pack and its limits (tiers off: the env limits, no pack). */
async function planOf(uid) {
  // $1 Studio Mini pack: a model-list account too, so it is checked before the trial
  if ((await isRestricted(uid)) && (await tiers.tierOf(uid)) === 'mini') {
    const T = tiers.TIERS.mini;
    return { tier: 'mini', T, lim: (k) => T[k] ?? LIMITS[k] ?? Infinity, up: (what, test) => tiers.upsell('mini', what, test) };
  }
  if (trial.KINDS.length && (await isRestricted(uid))) {
    // free trial account: one short video, no uploads, no posting (trial.js)
    const T = trial.LIMITS;
    return { tier: 'trial', trial: true, T, lim: (k) => T[k] ?? LIMITS[k] ?? Infinity, up: (what, test) => tiers.upsell('trial', what, test) };
  }
  const tier = await tiers.tierOf(uid);
  const T = tier ? tiers.TIERS[tier] : null;
  return {
    tier,
    T,
    lim: (k) => T?.[k] ?? LIMITS[k] ?? Infinity,
    up: (what, test) => (tier ? tiers.upsell(tier, what, test) : ''),
  };
}

// free trial: one finished video per account (trial.js)
const TRIAL_TOPUP = (process.env.TOPUP_URL ?? '').trim();
/** For a trial account: reserve its one video (throws when already used); null for other accounts. */
function trialVideo(P, uid) {
  if (!P.trial) return null;
  if (trial.videosLeft(uid) <= 0) {
    throw new CreditError('The free trial video is already made (the trial includes one video). In one short line tell the user that more videos need a credit pack and give the link (no prices).');
  }
  return trial.startVideo(uid, 'The free trial video is already being made.');
}
/** The trial video is done: count it, take back the rest of the trial balance, and return a note for the agent. */
async function trialDone(tv, uid) {
  if (!tv) return undefined;
  tv.ok();
  await endTrial(uid).catch((err) => console.error(`[trial] ${uid}: could not end the trial balance: ${err.message}`));
  return 'This was the free trial video, and the free trial is now used up. After giving the video, tell the user in one short line that more ' +
    `videos and AI media need a credit pack${TRIAL_TOPUP ? `: ${TRIAL_TOPUP}` : ''} (no prices).`;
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

// Fair queue: users with fewer jobs running go first, then the shortest job; waiting makes a job count as
// shorter (10 s less per minute waited), so a long job is never left behind for ever.
// job.work = estimated work units (output seconds x size factor); RATE learns real seconds per unit.
let RATE = 0.35;
const runningOf = (uid) => [...jobs.values()].filter((j) => j.uid === uid && j.state === 'running' && !j.media).length;
// Business pack jobs go first (priority lane), then fair order inside each lane
const priority = (j, now) => [j.prio ? 0 : 1, runningOf(j.uid), (j.work || 30) - (now - j.created) / 6000];
function ordered() {
  const now = Date.now();
  return queue
    .filter((j) => j.state === 'queued')
    .map((j) => ({ j, p: priority(j, now) }))
    .sort((a, b) => a.p[0] - b.p[0] || a.p[1] - b.p[1] || a.p[2] - b.p[2] || a.j.created - b.j.created)
    .map((x) => x.j);
}
function pump() {
  while (running < EDIT_PARALLEL && queue.length) {
    if (freeMb() < MIN_FREE_MB && running > 0) break; // wait for memory
    const job = ordered()[0];
    queue.splice(0, queue.length, ...queue.filter((j) => j !== job && j.state === 'queued'));
    if (!job) break;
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
  if (job.state === 'done' && job.work > 5 && !job.ownEstimate) RATE = Math.min(3, Math.max(0.05, RATE * 0.8 + ((job.finished - job.started) / 1000 / job.work) * 0.2));
}

/** Seconds until a queued job starts and ends (estimate). */
function waitEstimate(job) {
  const ahead = ordered();
  const i = ahead.indexOf(job);
  const before = ahead.slice(0, Math.max(0, i)).reduce((s, j) => s + (j.work || 30), 0);
  const busy = [...jobs.values()].filter((j) => j.state === 'running' && !j.media)
    .reduce((s, j) => s + Math.max(0, (j.work || 30) * (1 - (j.progress || 0) / 100)), 0);
  const start = Math.round(((before + busy) / EDIT_PARALLEL) * RATE);
  return { position: i + 1, start_in_seconds: start, done_in_seconds: start + Math.round((job.work || 30) * RATE) };
}

function startEdit(uid, label, task, work = 30, prio = false) {
  const job = { id: crypto.randomBytes(6).toString('hex'), uid, spec: { mode: label }, task, work, prio, abort: new AbortController(), state: 'queued', created: Date.now(), progress: 0 };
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
  if (job.state === 'queued') {
    const w = waitEstimate(job);
    v.queue_position = w.position;
    v.ready_in_seconds = w.done_in_seconds;
    if (w.start_in_seconds > 20)
      v.tell_user = `In one short line tell the user the video is in the queue (about ${Math.max(1, Math.round(w.done_in_seconds / 60))} min), then keep calling job_status.`;
  }
  if (job.state === 'running' && !job.media && job.work) v.ready_in_seconds = Math.round(job.work * RATE * (1 - (job.progress || 0) / 100));
  if (job.state === 'running' && job.stage) v.stage = job.stage;
  if (job.state === 'running' && !job.media) v.progress_percent = job.progress;
  if (job.state === 'queued' || job.state === 'running') {
    v.next = `Not finished. Call job_status with job_id ${job.id} now. Do not answer the user until it is done or failed.`;
  } else {
    v.result = job.result;
    if (job.spec.mode === 'edit') v.next = job.result?.ok ? 'Done. Now answer the user with result.url.' : 'Fix the problem named in the error and call make_video again.';
    if (job.spec.mode === 'load_video' && job.result?.ok)
      v.next = job.result.truncated
        ? `Read the transcript; the rest: get_video_transcript with from_seconds ${job.result.next_from}. Then pick the best moments and call cut_clips.`
        : 'Read the transcript, pick the best moments (see cut_clips) and call cut_clips with this video_id.';
    if (job.spec.mode === 'map')
      v.next = job.result?.ok
        ? 'Done. Answer the user with result.url (silent MP4: add music or a voice-over with make_video, using it as a scene). Pass on result.note if there is one.'
        : 'Fix the problem named in the error (map_lookup finds names and years) and call make_map_video again.';
    if (job.spec.mode === 'animation')
      v.next = job.result?.ok
        ? 'Done. Answer the user with result.url (silent MP4: add a voice-over, music or sound effects with make_video, using it as a scene).'
        : 'Fix the problem named in the error and call make_animation again.';
    if (job.spec.mode === 'clips') v.next = job.result?.ok ? 'Done. Answer the user with the clip links (result.clips).' : 'Fix the problem named in the error and call cut_clips again.';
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

const sourcesDir = (uid) => path.join(userDir(uid), 'sources');
// loaded long videos are big: kept SOURCE_TTL_HOURS; a load that a restart interrupted is marked failed
function cleanupSources(atStart = false) {
  const root = path.join(DATA_DIR, 'users');
  if (!fs.existsSync(root)) return;
  const cutoff = Date.now() - SOURCE_TTL_HOURS * 3600_000;
  for (const u of fs.readdirSync(root)) {
    const d = path.join(root, u, 'sources');
    if (!fs.existsSync(d)) continue;
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      try {
        if (fs.statSync(p).mtimeMs < cutoff && ![...jobs.values()].some((j) => (j.files || []).includes(p) && (j.state === 'queued' || j.state === 'running'))) fs.rmSync(p, { force: true });
        else if (atStart && name.endsWith('.json')) {
          const m = JSON.parse(fs.readFileSync(p, 'utf8'));
          if (m.status !== 'ready' && m.status !== 'failed') {
            fs.rmSync(p.replace(/\.json$/, '.mp4'), { force: true });
            fs.writeFileSync(p, JSON.stringify({ ...m, status: 'failed', error: 'The server restarted while loading. Load the video again.' }));
          }
        }
      } catch {}
    }
  }
}
setTimeout(() => cleanupSources(true), 1000).unref();
setInterval(cleanupSources, 3600_000).unref();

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
  if (!f) {
    const dir = mediaDir(uid);
    const latest = fs.readdirSync(dir)
      .filter((n) => /\.(png|jpg|webp|mp3|wav|mp4)$/.test(n))
      .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(0, 12)
      .map((x) => fileUrl(uid, path.join(dir, x.n)));
    throw new UserError(`${what}: ${url} is not a file made in this chat (use the links the tools returned).` +
      (latest.length ? ` The newest files here (copy one exactly): ${latest.join(' ')}` : ' No file has been made yet.'));
  }
  return f;
}
/** A link of ours must name an existing file: returns its correct form. Other links are returned unchanged. */
const fixedLink = (uid, url, what) => (url && isOurLink(url) ? fileUrl(uid, mine(uid, url, what)) : url);

const scene = z.object({
  url: z.string().url().optional().describe('picture or video link made in this chat; leave out for a plain colour'),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('background colour when there is no url, e.g. #0b1020'),
  seconds: z.number().min(0.5).max(600).optional().describe('length; default: pictures/colours 4 s, videos their full length'),
  start: z.number().min(0).max(3600).optional().describe('video only: start this many seconds into the clip'),
  text: z.string().max(300).optional().describe('words on screen (any language); keep it short'),
  text_position: z.enum(['top', 'center', 'bottom']).default('bottom'),
  zoom: z.boolean().default(true).describe('pictures: slow camera move'),
  keep_audio: z.boolean().default(true).describe('videos: keep the clip\'s own sound'),
  sfx: z.string().max(40).optional()
    .describe('sound effect at the start of the scene: whoosh, pop, click, ding, hit, thud, boing, riser (builds up to the end of the scene), shutter, or a name from sound_effects (e.g. ui/click1, jingle/nes03); use few, on cuts and reveals'),
});

const tools = {
  studio_guide: {
    description: 'How to make videos with this server (tools, order, limits). Read it once before the first video.',
    schema: z.object({}),
    run: async () => GUIDE,
  },

  my_plan: {
    description: "The user's pack and what is left today (edits, posts, stock searches, sound effects, long-video minutes). Never show prices.",
    schema: z.object({}),
    run: async (a, uid) => {
      const P = await planOf(uid);
      const left = {};
      for (const k of ['edit', 'stock', 'sfx', 'source', ...(P.T ? [] : ['post'])]) if (Number.isFinite(P.lim(k))) left[k] = Math.max(0, leftToday(uid, k, P.lim(k)));
      if (P.trial) left.edit = trial.videosLeft(uid); // the trial has one video in all, not a daily count
      const today = new Date().toISOString().slice(0, 10);
      const week = P.T ? [...new Set((postLog()[uid] || []).filter((x) => weekOf(x.day) === weekOf(today)).map((x) => x.day))].sort() : undefined;
      return {
        pack: P.tier ? tiers.NAMES[P.tier].replace(/ \(.*\)/, '') : 'all',
        left_today: left,
        longest_video_seconds: Math.min(MAX_SECONDS, P.T?.video_seconds ?? MAX_SECONDS),
        longest_long_video_minutes: Math.min(SOURCE_MAX_MINUTES, P.T?.source_minutes ?? SOURCE_MAX_MINUTES),
        hd_1080p: P.T ? P.T.hd : true,
        social_posting: P.T ? P.T.posts_per_day > 0 : LIMITS.post > 0,
        ...(P.T?.posts_per_day ? { posts: postText(P.T), post_days_this_week: week } : {}),
        scheduled_posts: P.T ? P.T.schedule : true,
        priority_queue: Boolean(P.T?.priority),
        ...(P.tier === 'mini' ? { ai_media: false, note: 'Studio Mini: no AI pictures, video, music or voice; use code animation, stock and sound effects.' } : {}),
        ...(P.trial
          ? { free_trial: { videos_left: trial.videosLeft(uid), longest_video_seconds: trial.SECONDS, ai_media: trial.KINDS, ai_video: false, ai_music: trial.KINDS.includes('music') } }
          : {}),
      };
    },
  },

  make_video: {
    description:
      'Edit a video with FFmpeg (fast, no AI cost): scenes in order (pictures, AI clips, plain colours) with text on screen, ' +
      'fade between scenes, background music (looped to the full length) and a voice-over. Up to 30 minutes (the pack of the user sets the longest; my_plan shows it). ' +
      'Returns job_id: call job_status until done; the result has the mp4 link.',
    schema: z.object({
      scenes: z.array(scene).min(1).max(MAX_SCENES),
      format: z.enum(Object.keys(FORMATS)).default('9:16'),
      fade: z.boolean().default(true).describe('fade to black between scenes; false = hard cuts'),
      music_url: z.string().url().optional(),
      music_volume: z.number().min(0).max(2).optional().describe('default 0.25 with a voice-over, else 0.8'),
      voice_url: z.string().url().optional(),
      voice_start: z.number().min(0).max(1800).default(0).describe('seconds from the start when the voice-over begins'),
      quality: z.enum(['720p', '1080p']).default('720p').describe('output size: 720p (fast, enough for social media); 1080p only if the user asked for 1080p'),
      captions: z.boolean().default(false)
        .describe('word-by-word captions of the voice-over (spoken word highlighted), only with voice_url and only if the user wants captions; then put scene text at the top'),
      captions_language: z.string().regex(/^[a-z]{2}$/).optional().describe('language of the voice-over, e.g. az, en, tr (better captions)'),
      captions_text: z.string().max(40000).optional()
        .describe('the exact voice-over text, only for a voice NOT made with generate_speech (that one is known already); captions then show these words'),
      wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX),
    }),
    run: async (a, uid, signal) => {
      const P = await planOf(uid);
      if (!take(uid, 'edit', 0, P.lim('edit')))
        throw new UserError(`Daily limit of edited videos reached (${P.lim('edit')}).` + P.up((t) => `${t.edit} edited videos a day`, (t) => t.edit > P.lim('edit')));
      let hdNote;
      if (a.quality === '1080p' && P.T && !P.T.hd) {
        a.quality = '720p';
        hdNote = 'made in 720p: 1080p is not in this pack.' + P.up(() => '1080p', (t) => t.hd);
      }
      const nSfx = a.scenes.filter((s) => s.sfx).length;
      if (nSfx && leftToday(uid, 'sfx', P.lim('sfx')) < nSfx)
        throw new UserError(`Daily limit of sound effects reached (${P.lim('sfx')} a day, ${Math.max(0, leftToday(uid, 'sfx', P.lim('sfx')))} left). Use fewer or none.` +
          P.up((t) => `${t.sfx} sound effects a day`, (t) => t.sfx > P.lim('sfx')));
      const maxSeconds = Math.min(MAX_SECONDS, P.T?.video_seconds ?? MAX_SECONDS);
      const scenes = [];
      let total = 0;
      for (const [i, s] of a.scenes.entries()) {
        if (s.sfx && !SFX_FILES[s.sfx]) throw new UserError(`scene ${i + 1}: no sound effect "${s.sfx}". Use a name from sound_effects.`);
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
      if (total > maxSeconds)
        throw new UserError(`The video would be ${Math.round(total)} s; the longest is ${maxSeconds} s.` +
          P.up((t) => `videos up to ${t.video_seconds / 60} min`, (t) => t.video_seconds >= total));
      const music = a.music_url ? mine(uid, a.music_url, 'music_url') : null;
      const voice = a.voice_url ? mine(uid, a.voice_url, 'voice_url') : null;
      const out = path.join(mediaDir(uid), `edit-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.mp4`);
      if (a.captions && !voice) throw new UserError('captions need voice_url (the captions are the voice-over words).');
      const tv = trialVideo(P, uid);
      take(uid, 'edit', 1);
      if (nSfx) take(uid, 'sfx', nSfx);
      const job = startEdit(uid, 'edit', async (job) => {
        const work = path.join(DATA_DIR, 'tmp', `edit-${job.id}`); // same disk as the output
        let words;
        let note;
        if (a.captions) {
          job.stage = 'captions';
          try {
            const info = await probe(voice);
            words = (await media.transcribe(uid, voice, { seconds: info.seconds, language: a.captions_language, work: path.join(DATA_DIR, 'tmp'), signal: job.abort.signal })).words;
            // the words as written (script of generate_speech, or captions_text): names and spelling stay right
            let script = a.captions_text;
            try {
              script ??= JSON.parse(fs.readFileSync(`${voice}.json`, 'utf8')).text;
            } catch {}
            if (script) words = clips.alignWords(script, words);
          } catch (err) {
            if (err instanceof CreditError) throw new EditError(err.message);
            note = `made without captions: ${err.message}`;
          }
          job.stage = 'editing';
        }
        const r = await makeVideo({
          scenes, format: a.format, quality: a.quality, fade: a.fade, music, musicVolume: a.music_volume, voice, voiceStart: a.voice_start, words, out,
          work, signal: job.abort.signal, onProgress: (p) => (job.progress = p),
        });
        const notes = [note, hdNote, await trialDone(tv, uid)].filter(Boolean).join(' ');
        return { ok: true, url: fileUrl(uid, r.file), seconds: r.seconds, size: `${r.width}x${r.height}`, ...(notes ? { note: notes } : {}) };
      }, total * (a.quality === '1080p' ? 1 : 0.55), Boolean(P.T?.priority));
      job.files = [...scenes.map((s) => s.file).filter(Boolean), music, voice].filter(Boolean);
      job.onFail = () => {
        take(uid, 'edit', -1);
        if (nSfx) take(uid, 'sfx', -nSfx);
        tv?.fail();
      };
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  map_lookup: {
    description:
      'For make_map_video: the years that have border data (a snapshot of the world\'s borders in that year), and the states whose name ' +
      'contains `query` in those years, with their area (bbox: min lon, min lat, max lon, max lat). Use it before make_map_video to get ' +
      'the exact `match` names, and to plan `stages`: `region_of` lists which states of `lookup_year` lay inside a state of `region_of.year` ' +
      '(e.g. which states of 1200 the Mongols held in 1279). Free, a few seconds.',
    schema: z.object({
      query: z.string().min(2).max(60).optional().describe('part of a state\'s name in English, as historians name it (e.g. "ottoman", "mongol", "roman", "safavid")'),
      from_year: z.number().int().min(-130000).max(2100).optional().describe('BC as negative years'),
      to_year: z.number().int().min(-130000).max(2100).optional(),
      region_of: z.object({
        match: z.array(z.string().max(80)).min(1).max(10).describe('state names, exact as map_lookup lists them'),
        year: z.number().int().describe('a year that has border data'),
      }).optional(),
      lookup_year: z.number().int().optional().describe('with region_of: the earlier year whose states to list'),
    }),
    run: async (a, uid, signal) => mapvideo.lookup(a, signal),
  },

  make_map_video: {
    description:
      'Animated historical map (no AI cost): a state\'s territory grows and shrinks on a map year by year, drawn from real border data ' +
      '(historical-basemaps by A. Ourednik, GPL-3.0; a credit line is burned into the corner, keep it, and put the source in the YouTube description). ' +
      'Title, year counter, cities that appear in their year, captions for events, vassal states, and at the end optional divisions (e.g. the four khanates). ' +
      'The data has border snapshots for some years only (map_lookup lists them); every snapshot in the range is shown as the data has it and the years ' +
      'between are interpolated, so give `stages` (real conquest dates per region) for accuracy when a gap is long. ' +
      'Silent MP4: use it as a scene in make_video to add music or a voice-over. Returns job_id: call job_status until done. ' +
      'Takes about 1-3 minutes of work per 30 s of video.',
    schema: z.object({
      title: z.string().max(80).default(''),
      subtitle: z.string().max(140).default(''),
      start_year: z.number().int().min(-130000).max(2100).describe('first year shown (BC as negative)'),
      end_year: z.number().int().min(-130000).max(2100).describe('last year shown'),
      match: z.array(z.string().min(2).max(80)).min(1).max(20)
        .describe('state names exactly as map_lookup lists them; a part of the map counts when its name, subject_of or part_of is one of these'),
      exclude: z.array(z.string().max(80)).max(20).optional().describe('names to leave out although they match (e.g. a data error)'),
      vassals: z.array(z.string().max(80)).max(20).optional().describe('matched names drawn lighter as vassal states'),
      snapshots: z.array(z.number().int()).max(60).optional().describe('use only these data years (to skip a snapshot that disagrees with its neighbours)'),
      origin: z.object({ lon: z.number(), lat: z.number() }).optional().describe('where growth starts if no land is held at the start (default: first city)'),
      stages: z.array(z.object({
        from: z.number(), to: z.number().describe('years of the conquest of this region'),
        polities: z.array(z.string().max(80)).max(20).optional().describe('states of `year` (exact names) whose land this stage takes'),
        year: z.number().int().optional().describe('data year for polities (default: the snapshot before)'),
        area: z.object({ min_lon: z.number().optional(), max_lon: z.number().optional(), min_lat: z.number().optional(), max_lat: z.number().optional() })
          .optional().describe('only the part of those states inside these degrees (the cut line is drawn irregular, like a border)'),
        vassal: z.boolean().optional(),
      })).max(60).optional()
        .describe('conquest dates per region; land of the later snapshot that no stage covers takes the nearest stage. Leave out to spread evenly between snapshots'),
      cities: z.array(z.object({
        name: z.string().max(40), lon: z.number().min(-180).max(180), lat: z.number().min(-85).max(85),
        year: z.number().optional().describe('year the city appears (default: start)'), until: z.number().optional(),
      })).max(20).optional(),
      events: z.array(z.object({ year: z.number(), text: z.string().max(90) })).max(30).optional()
        .describe('captions, one at a time; at least ~2 s apart on screen, so keep them few for fast timelines'),
      labels: z.array(z.object({
        text: z.string().max(40), lon: z.number(), lat: z.number(), from_year: z.number().optional(), until_year: z.number().optional(),
      })).max(20).optional().describe('free text on the map (regions, peoples)'),
      divisions: z.array(z.object({
        label: z.string().max(40), names: z.array(z.string().max(80)).min(1).max(10),
        lon: z.number().optional(), lat: z.number().optional(),
      })).max(8).optional().describe('final scene: the territory split into these named parts (names of the end year), with borders between them'),
      final_text: z.string().max(100).optional().describe('caption of the final scene'),
      color: z.string().regex(/^#?[0-9a-fA-F]{6}$/).optional().describe('territory colour, default gold'),
      legend: z.object({ main: z.string().max(40).optional(), vassal: z.string().max(40).optional() }).optional(),
      bc_label: z.string().max(10).default('BC').describe('word after BC years, in the video\'s language (e.g. "e.ə.")'),
      seconds: z.number().min(12).max(180).default(30),
      format: z.enum(Object.keys(FORMATS)).default('16:9'),
      quality: z.enum(['720p', '1080p']).default('720p').describe('720p is faster; 1080p only if the user asked for it'),
      wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX),
    }),
    run: async (a, uid, signal) => {
      const P = await planOf(uid);
      if (!take(uid, 'edit', 0, P.lim('edit')))
        throw new UserError(`Daily limit of edited videos reached (${P.lim('edit')}).` + P.up((t) => `${t.edit} edited videos a day`, (t) => t.edit > P.lim('edit')));
      let hdNote;
      if (a.quality === '1080p' && P.T && !P.T.hd) {
        a.quality = '720p';
        hdNote = 'made in 720p: 1080p is not in this pack.' + P.up(() => '1080p', (t) => t.hd);
      }
      const maxSeconds = Math.min(MAX_SECONDS, P.T?.video_seconds ?? MAX_SECONDS);
      if (a.seconds > maxSeconds)
        throw new UserError(`The video would be ${Math.round(a.seconds)} s; the longest is ${maxSeconds} s.` +
          P.up((t) => `videos up to ${t.video_seconds / 60} min`, (t) => t.video_seconds >= a.seconds));
      if (a.end_year <= a.start_year) throw new UserError('end_year must be after start_year.');
      const { w, h } = frameSize(a.format, a.quality);
      const { wait_seconds: _w, format: _f, quality: _q, ...spec } = a;
      const out = path.join(mediaDir(uid), `map-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.mp4`);
      const est = mapvideo.estimateSeconds(a.seconds, w, h);
      const tv = trialVideo(P, uid);
      take(uid, 'edit', 1);
      const job = startEdit(uid, 'map', async (job) => {
        const r = await mapvideo.render(spec, {
          out, w, h, work: path.join(DATA_DIR, 'tmp', `map-${job.id}`), signal: job.abort.signal,
          onProgress: (p) => (job.progress = p), timeoutMs: Math.max(600, est * 6) * 1000,
        });
        const notes = [...(r.warnings || []), hdNote, await trialDone(tv, uid)].filter(Boolean).join(' | ');
        return { ok: true, url: fileUrl(uid, out), seconds: r.seconds, size: `${w}x${h}`, data_years: r.data_years, ...(notes ? { note: notes } : {}) };
      }, est / RATE, Boolean(P.T?.priority));
      job.ownEstimate = true; // its time per unit is not that of make_video: keep it out of RATE
      job.onFail = () => {
        take(uid, 'edit', -1);
        tv?.fail();
      };
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  make_animation: {
    description:
      'Code animation (no AI cost, no stock media): a flat motion-graphics / explainer video drawn by code from scenes you describe: ' +
      'animated text, shapes, ' + motion.ICONS.length + ' built-in icons, rising heat/steam particles, rooms or tanks that fill with colour, ' +
      'progress bars, counting numbers, drawn arrows, icon rows. USE THIS FIRST when the user asks for an animation, animated explainer, ' +
      'infographic or "animasiya" (how something works, A vs B, steps, numbers). Use stock footage only when they want real footage. ' +
      'Simplest: leave x and y out: items are then laid out top to bottom in the order you give (2-3 icons in a row sit side by side, heat rises from the icon before it) and appear one after another. ' +
      'Or place them yourself: x, y = 0..1 of the frame (item centre). Sizes size/w/h = 0..1 of the frame\'s SHORT side (in 9:16, y spans ~1.78 short sides, ' +
      'so a tall box can use h up to ~1.6). Times from/to/at are seconds from the start of the scene. ' +
      'Silent MP4: put it as a scene in make_video to add voice-over, music or sound effects. Returns job_id: call job_status until done. ' +
      'Takes about 1 s of work per 1 s of 720p video.',
    schema: z.object({
      background: z.string().max(20).optional().describe('default background colour (#rrggbb or a name like navy, dark, cream)'),
      background2: z.string().max(20).optional().describe('second colour: vertical gradient'),
      scenes: z.array(z.object({
        seconds: z.number().min(0.5).max(120),
        background: z.string().max(20).optional(),
        background2: z.string().max(20).optional(),
        transition: z.enum(['fade', 'cut']).default('fade'),
        items: z.array(z.object({
          type: z.enum(['text', 'shape', 'icon', 'heat', 'fill', 'bar', 'counter', 'arrow', 'emoji_row']),
          x: z.number().min(-0.5).max(1.5).optional(), y: z.number().min(-0.5).max(1.5).optional(),
          from: z.number().min(0).optional().describe('appears at (s), default 0'), to: z.number().min(0).optional().describe('disappears at (s), default scene end'),
          enter: z.enum(['none', 'fade', 'pop', 'slide_left', 'slide_right', 'slide_up', 'slide_down', 'draw', 'grow', 'typewriter']).default('fade')
            .describe('draw/grow: shapes, bars, fills, arrows, rows and icons build up; typewriter: text'),
          exit: z.enum(['none', 'fade', 'pop', 'slide_left', 'slide_right', 'slide_up', 'slide_down', 'draw', 'grow']).default('none'),
          enter_seconds: z.number().min(0).max(10).optional(), exit_seconds: z.number().min(0).max(10).optional(),
          loop: z.enum(['pulse', 'float', 'spin', 'shake', 'wave', 'blink']).optional(),
          move: z.array(z.object({ at: z.number().min(0), x: z.number().optional(), y: z.number().optional(), scale: z.number().optional(),
            rotate: z.number().optional(), opacity: z.number().optional() })).max(12).optional().describe('keyframes, eased between'),
          rotate: z.number().optional(),
          text: z.string().max(200).optional().describe('text'),
          size: z.number().min(0.01).max(1.5).optional().describe('text height / icon size / shape size'),
          bold: z.boolean().optional(), box: z.string().max(20).optional().describe('text: background box colour'),
          max_width: z.number().min(0.1).max(1).optional().describe('text: wrap width, 0..1 of frame width'),
          color: z.string().max(20).optional(), color2: z.string().max(20).optional().describe('heat/fill: second colour of the gradient'),
          name: z.enum(motion.ICONS).optional().describe('icon / emoji_row: which icon'),
          badge: z.string().max(20).optional().describe('icon: circle colour behind it'),
          shape: z.enum(['rect', 'rounded', 'circle', 'ring', 'triangle', 'line', 'diamond']).optional(),
          w: z.number().min(0.01).max(2).optional(), h: z.number().min(0.01).max(2).optional(),
          outline: z.boolean().optional(), stroke: z.string().max(20).optional(), stroke_width: z.number().max(0.1).optional(),
          intensity: z.number().min(0).max(1).optional().describe('heat: amount of particles'), speed: z.number().min(0.05).max(2).optional(),
          direction: z.enum(['up', 'down', 'out', 'right']).optional().describe('heat: up/down/out; fill: up/down/right'),
          level: z.number().min(0).max(1).optional().describe('fill: final level'), alpha: z.number().min(0).max(1).optional(),
          value: z.number().optional(), max: z.number().optional(), label: z.string().max(40).optional(), suffix: z.string().max(12).optional(),
          prefix: z.string().max(12).optional(),
          start: z.number().optional(), end: z.number().optional().describe('counter: counts start -> end'), decimals: z.number().int().min(0).max(3).optional(),
          count_seconds: z.number().min(0.1).max(30).optional(),
          x2: z.number().min(-0.5).max(1.5).optional(), y2: z.number().min(-0.5).max(1.5).optional().describe('arrow: end point (x,y is the start)'),
          dashed: z.boolean().optional(),
          count: z.number().int().min(1).max(12).optional(), filled: z.number().min(0).max(12).optional().describe('emoji_row: icons in colour, rest grey'),
        })).max(40),
      })).min(1).max(60),
      format: z.enum(Object.keys(FORMATS)).default('9:16'),
      quality: z.enum(['720p', '1080p']).default('720p').describe('720p is faster; 1080p only if the user asked for it'),
      wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX),
    }),
    run: async (a, uid, signal) => {
      const P = await planOf(uid);
      if (!take(uid, 'edit', 0, P.lim('edit')))
        throw new UserError(`Daily limit of edited videos reached (${P.lim('edit')}).` + P.up((t) => `${t.edit} edited videos a day`, (t) => t.edit > P.lim('edit')));
      let hdNote;
      if (a.quality === '1080p' && P.T && !P.T.hd) {
        a.quality = '720p';
        hdNote = 'made in 720p: 1080p is not in this pack.' + P.up(() => '1080p', (t) => t.hd);
      }
      const seconds = motion.totalSeconds(a);
      const maxSeconds = Math.min(MAX_SECONDS, P.T?.video_seconds ?? MAX_SECONDS);
      if (seconds > maxSeconds)
        throw new UserError(`The animation would be ${Math.round(seconds)} s; the longest is ${maxSeconds} s.` +
          P.up((t) => `videos up to ${t.video_seconds / 60} min`, (t) => t.video_seconds >= seconds));
      const { w, h } = frameSize(a.format, a.quality);
      const { wait_seconds: _w, format: _f, quality: _q, ...spec } = a;
      const out = path.join(mediaDir(uid), `anim-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.mp4`);
      const est = motion.estimateSeconds(seconds, w, h);
      const tv = trialVideo(P, uid);
      take(uid, 'edit', 1);
      const job = startEdit(uid, 'animation', async (job) => {
        const r = await motion.render(spec, {
          out, w, h, work: path.join(DATA_DIR, 'tmp', `anim-${job.id}`), signal: job.abort.signal,
          onProgress: (p) => (job.progress = p), timeoutMs: Math.max(600, est * 6) * 1000,
        });
        const notes = [hdNote, await trialDone(tv, uid)].filter(Boolean).join(' | ');
        return { ok: true, url: fileUrl(uid, out), seconds: r.seconds, size: `${w}x${h}`, ...(notes ? { note: notes } : {}) };
      }, est / RATE, Boolean(P.T?.priority));
      job.ownEstimate = true;
      job.onFail = () => {
        take(uid, 'edit', -1);
        tv?.fail();
      };
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  load_video: {
    description:
      "Long video -> clips, step 1: load the user's OWN long video (up to " + SOURCE_MAX_MINUTES + ' min) from a link: Google Drive ' +
      '("Anyone with the link"), Dropbox, a direct .mp4 link, or a video link made in this chat. Not YouTube/TikTok/Instagram ' +
      'page links. The speech is turned into a transcript with times (small cost). Returns job_id; job_status gives video_id + transcript.',
    schema: z.object({
      url: z.string().url(),
      language: z.string().regex(/^[a-z]{2}$/).optional().describe('spoken language if known, e.g. az, en, tr, ru'),
      wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX),
    }),
    run: async (a, uid, signal) => {
      const P = await planOf(uid);
      const maxMinutes = Math.min(SOURCE_MAX_MINUTES, P.T?.source_minutes ?? SOURCE_MAX_MINUTES);
      if (leftToday(uid, 'source', P.lim('source')) <= 0)
        throw new UserError(`Daily limit of loaded video minutes reached (${P.lim('source')} min).` +
          P.up((t) => `${t.source} min a day`, (t) => t.source > P.lim('source')));
      const busy = [...jobs.values()].filter((j) => j.spec.mode === 'load_video' && j.state === 'running').length;
      if (busy >= SOURCE_PARALLEL) throw new UserError('Other long videos are loading right now. Try again in a few minutes.');
      const dir = sourcesDir(uid);
      fs.mkdirSync(dir, { recursive: true });
      try {
        if (fs.statfsSync(dir).bavail * fs.statfsSync(dir).bsize < (SOURCE_MAX_MB + 1500) * 1048576) throw new UserError('The server is short of disk space right now. Try again later.');
      } catch (err) {
        if (err instanceof UserError) throw err;
      }
      const own = isOurLink(a.url) ? mine(uid, a.url, 'url') : null;
      if (!own) clips.directUrl(a.url); // refuses video-site pages at once
      const id = clips.newId();
      const file = clips.videoPath(dir, id);
      const meta = { id, status: 'loading', created: new Date().toISOString() };
      clips.writeMeta(dir, id, meta);
      const job = startMediaJob(uid, 'load_video', async (job) => {
        job.files = [file, clips.metaPath(dir, id)];
        try {
          job.stage = 'downloading';
          if (own) fs.copyFileSync(own, file);
          else await clips.downloadVideo(a.url, file, SOURCE_MAX_MB);
          const info = await probe(file).catch(() => ({}));
          if (!info.seconds || !info.width) throw new clips.SourceError('That file is not a video.');
          if (!info.has_audio) throw new clips.SourceError('The video has no sound, so there is nothing to transcribe.');
          const minutes = Math.ceil(info.seconds / 60);
          if (minutes > maxMinutes)
            throw new clips.SourceError(`The video is ${minutes} min long; the longest is ${maxMinutes} min.` +
              P.up((t) => `long videos up to ${t.source_minutes} min`, (t) => t.source_minutes >= minutes));
          const left = leftToday(uid, 'source', P.lim('source'));
          if (minutes > left) throw new clips.SourceError(`The video is ${minutes} min; today ${Math.max(0, left)} min of loading is left.`);
          take(uid, 'source', minutes);
          job.stage = 'transcribing';
          let t;
          try {
            t = await media.transcribe(uid, file, { seconds: info.seconds, language: a.language, work: path.join(DATA_DIR, 'tmp') });
          } catch (err) {
            take(uid, 'source', -minutes);
            throw err;
          }
          if (!t.words.length) throw new clips.SourceError('No speech was found in this video.');
          const done = { ...meta, status: 'ready', seconds: info.seconds, width: info.width, height: info.height, language: t.language, words: t.words, segments: t.segments };
          clips.writeMeta(dir, id, done);
          const tx = clips.transcriptText(done, { maxChars: 40_000 });
          return { ok: true, video_id: id, seconds: info.seconds, size: `${info.width}x${info.height}`, language: t.language, transcript: tx.text, truncated: tx.truncated, ...(tx.truncated ? { next_from: tx.next_from } : {}) };
        } catch (err) {
          fs.rmSync(file, { force: true });
          clips.writeMeta(dir, id, { ...meta, status: 'failed', error: err.message });
          return { ok: false, error: err.message };
        }
      }, (r) => r);
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  get_video_transcript: {
    description: 'Transcript of a video loaded with load_video, with times; from_seconds/to_seconds read one part of a long video.',
    schema: z.object({ video_id: z.string(), from_seconds: z.number().min(0).default(0), to_seconds: z.number().min(0).optional() }),
    run: async (a, uid) => {
      const m = clips.readMeta(sourcesDir(uid), a.video_id.trim());
      if (!m) throw new UserError('No such video_id (or it expired; load the video again).');
      if (m.status !== 'ready') throw new UserError(m.status === 'failed' ? m.error : 'The video is still loading: wait with job_status.');
      const tx = clips.transcriptText(m, { from: a.from_seconds, to: a.to_seconds ?? Infinity, maxChars: 40_000 });
      return { video_id: m.id, seconds: m.seconds, language: m.language, transcript: tx.text, truncated: tx.truncated, ...(tx.truncated ? { next_from: tx.next_from } : {}) };
    },
  },

  cut_clips: {
    description:
      'Long video -> clips, step 2: cut up to ' + CLIPS_PER_CALL + ' short clips from a video loaded with load_video. Pick moments ' +
      'that work alone: a strong first sentence (hook), one complete idea, a clear end; usually 20-60 s; start/end on sentence ' +
      'times from the transcript. Vertical 9:16 by default, word-by-word captions, optional hook title at the top and music. ' +
      'Free (no AI cost). Returns job_id; job_status gives the clip links.',
    schema: z.object({
      video_id: z.string(),
      clips: z.array(z.object({
        start: z.number().min(0).describe('seconds from the beginning of the long video'),
        end: z.number().min(1),
        title: z.string().max(80).optional().describe('short hook shown at the top (in the video language); leave out for none'),
      })).min(1).max(CLIPS_PER_CALL),
      format: z.enum(Object.keys(FORMATS)).default('9:16'),
      framing: z.enum(['center', 'fit']).default('center')
        .describe('center = crop the middle (a person speaking in the middle); fit = the whole picture over a blurred copy (slides, screen recordings, two people)'),
      captions: z.boolean().default(true),
      quality: z.enum(['720p', '1080p']).default('720p').describe('720p (fast, enough for social media); 1080p only if the user asked for 1080p'),
      music_url: z.string().url().optional().describe('background music made in this chat (kept quiet under the speech)'),
      wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX),
    }),
    run: async (a, uid, signal) => {
      const dir = sourcesDir(uid);
      const m = clips.readMeta(dir, a.video_id.trim());
      if (!m) throw new UserError('No such video_id (or it expired; load the video again).');
      if (m.status !== 'ready') throw new UserError(m.status === 'failed' ? m.error : 'The video is still loading: wait with job_status.');
      const parts = a.clips.map((c, i) => {
        if (!(c.end > c.start)) throw new UserError(`clip ${i + 1}: end must be after start.`);
        if (c.start >= m.seconds) throw new UserError(`clip ${i + 1}: the video is only ${Math.round(m.seconds)} s long.`);
        const s = clips.snapToWords(m.words, c.start, Math.min(c.end, m.seconds));
        s.end = Math.min(s.end, m.seconds);
        if (s.end - s.start < 3 || s.end - s.start > 180) throw new UserError(`clip ${i + 1}: a clip must be 3-180 s long.`);
        return { ...s, title: c.title };
      });
      const P = await planOf(uid);
      if (leftToday(uid, 'edit', P.lim('edit')) < parts.length)
        throw new UserError(`Daily limit of edited videos reached (${P.lim('edit')} a day, ${Math.max(0, leftToday(uid, 'edit', P.lim('edit')))} left).` +
          P.up((t) => `${t.edit} edited videos a day`, (t) => t.edit > P.lim('edit')));
      let hdNote;
      if (a.quality === '1080p' && P.T && !P.T.hd) {
        a.quality = '720p';
        hdNote = 'made in 720p: 1080p is not in this pack.' + P.up(() => '1080p', (t) => t.hd);
      }
      const music = a.music_url ? mine(uid, a.music_url, 'music_url') : null;
      take(uid, 'edit', parts.length);
      const source = clips.videoPath(dir, m.id);
      const job = startEdit(uid, 'clips', async (job) => {
        const out = [];
        for (const [i, c] of parts.entries()) {
          const file = path.join(mediaDir(uid), `clip-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.mp4`);
          const r = await cutClip({
            source, start: c.start, end: c.end, format: a.format, quality: a.quality, framing: a.framing, words: a.captions ? m.words : [], title: c.title, music,
            out: file, work: path.join(DATA_DIR, 'tmp', `clip-${job.id}-${i}`), signal: job.abort.signal,
          });
          out.push({ url: fileUrl(uid, r.file), start: c.start, end: c.end, seconds: r.seconds, ...(c.title ? { title: c.title } : {}) });
          job.progress = Math.round(((i + 1) / parts.length) * 100);
        }
        const sz = frameSize(a.format, a.quality);
        return { ok: true, clips: out, size: `${sz.w}x${sz.h}`, ...(hdNote ? { note: hdNote } : {}) };
      }, parts.reduce((s, c) => s + c.end - c.start, 0) * (a.quality === '1080p' ? 1.2 : 0.7), Boolean(P.T?.priority));
      job.files = [source, music].filter(Boolean);
      job.onFail = () => take(uid, 'edit', -parts.length);
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  sound_effects: {
    description:
      'Sound effects for make_video scenes (`sfx`), free. Without category: the groups. With category: the names in it. ' +
      'Basic ones need no lookup: whoosh, pop, click, ding, hit, thud, boing, riser, shutter.',
    schema: z.object({ category: z.enum(['basic', 'ui', 'digital', 'jingle', 'rpg', 'casino']).optional() }),
    run: async (a) => {
      const groups = {
        basic: 'transitions and accents: whoosh, pop, click, ding, hit, thud, boing, riser (build-up), shutter',
        ui: 'interface sounds: clicks, switches, rollovers (apps, phones, websites)',
        digital: 'tech / game sounds: power-ups, lasers, zaps, rising and falling tones',
        jingle: 'short musical stings (1-3 s) for a reveal, success or the end card: hit, nes (8-bit), pizza, sax, steel',
        rpg: 'real-life foley: footsteps, doors, books, cloth, metal, knife, coins',
        casino: 'cards, chips, dice',
      };
      const names = (c) => SFX.filter((n) => (c === 'basic' ? !n.includes('/') : n.startsWith(`${c}/`)));
      if (!a.category) return { categories: Object.entries(groups).map(([k, v]) => ({ category: k, what: v, count: names(k).length })) };
      return { category: a.category, what: groups[a.category], names: names(a.category) };
    },
  },

  make_thumbnail: {
    description:
      'YouTube thumbnail (1280x720 JPEG) from a picture or a video made in this chat, with big outlined text (2-5 strong words). Free.',
    schema: z.object({
      url: z.string().url().describe('picture or video link from this chat (for a video, `at` picks the frame)'),
      at: z.number().min(0).default(1).describe('video only: second of the frame'),
      text: z.string().max(60).optional().describe('2-5 words in the video language, written as they should look (CAPITALS if wanted, with the right letters, e.g. Azerbaijani İ); leave out for no text'),
      position: z.enum(['left', 'right', 'center', 'bottom']).default('left').describe('where the text goes (keep the face/subject on the other side)'),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#FFE600'),
    }),
    run: async (a, uid, signal) => {
      const file = mine(uid, a.url, 'url');
      if (!/\.(png|jpe?g|webp|mp4|mov|webm)$/i.test(file)) throw new UserError('url must be a picture or a video.');
      const out = path.join(mediaDir(uid), `thumb-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.jpg`);
      const r = await makeThumbnail({ file, at: a.at, text: a.text, position: a.position, color: a.color, out, work: path.join(DATA_DIR, 'tmp', `thumb-${crypto.randomBytes(4).toString('hex')}`), signal });
      return { ok: true, url: fileUrl(uid, r.file), size: '1280x720' };
    },
  },

  extend_audio: {
    description:
      'Make a longer track from music made in this chat by repeating it with soft crossfades (no AI cost), up to 30 minutes. ' +
      'make_video already loops music by itself; use this when the user wants a long music file.',
    schema: z.object({ url: z.string().url(), seconds: z.number().min(5).max(1800), wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX) }),
    run: async (a, uid, signal) => {
      const file = mine(uid, a.url, 'url');
      const out = path.join(mediaDir(uid), `long-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.mp3`);
      const job = startEdit(uid, 'audio', (job) =>
        extendAudio({ file, seconds: a.seconds, out, signal: job.abort.signal }).then((r) => ({ ok: true, url: fileUrl(uid, r.file), seconds: r.seconds })),
      a.seconds * 0.05);
      job.files = [file];
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  job_status: {
    description: 'State of a make_video / make_map_video / make_animation / extend_audio / generate_video / load_video / cut_clips job; waits up to wait_seconds for it to finish.',
    schema: z.object({ job_id: z.string(), wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX) }),
    run: async (a, uid, signal) => {
      const job = jobs.get(a.job_id.trim());
      if (!job || job.uid !== uid) throw new UserError('No such job.');
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  cancel_job: {
    description: 'Stop a make_video / make_map_video / make_animation / extend_audio job. (An AI video cannot be stopped: it is already paid.)',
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
      if (a.reference_image_urls) a.reference_image_urls = a.reference_image_urls.map((u, i) => fixedLink(uid, u, `reference picture ${i + 1}`));
      const r = await media.generateImage(uid, mediaDir(uid), a, { localFile: (u) => localFile(uid, u), ffmpeg: FFMPEG });
      return { ok: true, url: fileUrl(uid, r.file) };
    },
  },

  generate_music: {
    description: 'Make background music with AI (paid). Describe genre, mood, instruments, tempo; say "instrumental". Returns an mp3 link (music_url of make_video). For long videos make_video loops it; extend_audio makes a longer track.',
    schema: z.object({
      prompt: z.string().min(3).max(2000),
      model: z.enum(media.MUSIC_LITELLM).optional()
        .describe('Leave out: the server uses its music model (Lyria 3 Pro)'),
    }),
    run: async (a, uid) => {
      const r = await media.generateMusic(uid, mediaDir(uid), a);
      return { ok: true, url: fileUrl(uid, r.file), next: 'Use get_media_info for its length.' };
    },
  },

  generate_speech: {
    description: 'Read text aloud with an AI voice (paid). Any language. Returns an audio link (voice_url of make_video); use get_media_info for its length.',
    schema: z.object({
      text: z.string().min(1).max(40000).describe('long text (a long voice-over, up to about 30 minutes) is read in pieces and joined into one file'),
      voice: z.string().max(80).optional().describe('Leave out for the default voice. Only a voice name the model lists; an unknown name is replaced by the default'),
      model: z.enum(media.TTS_MODELS.length ? media.TTS_MODELS : ['none']).optional(),
      say: z.array(z.object({ word: z.string().min(1).max(60), as: z.string().min(1).max(80) })).max(20).optional()
        .describe('how to pronounce names the voice may read wrong, e.g. [{"word":"Velorafy","as":"Velorafay"}]; captions keep the written word'),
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
      a.first_frame_url = fixedLink(uid, a.first_frame_url, 'first_frame_url');
      await available(uid, { kind: 'video' }).then((left) => {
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
            a.media_urls = a.media_urls.map((u) => fileUrl(uid, localFile(uid, u)));
            const P = await planOf(uid);
            if (P.T) {
              if (!P.T.posts_per_day)
                throw new UserError('Posting to social media is not in this pack.' +
                  P.up((t) => `posting to ${social.PLATFORMS.length} social networks (${postText(t)})`, (t) => t.posts_per_day > 0));
              if (a.scheduled_at && !P.T.schedule)
                throw new UserError('Scheduling posts is not in this pack; post now instead (leave scheduled_at empty).' + P.up(() => 'scheduled posts', (t) => t.schedule));
              const when = a.scheduled_at ? new Date(a.scheduled_at) : new Date();
              const day = Number.isNaN(when.getTime()) ? new Date().toISOString().slice(0, 10) : when.toISOString().slice(0, 10);
              const why = postRoom(uid, P.T, day);
              if (why) throw new UserError(why + P.up((t) => postText(t), (t) => t.posts_per_day > P.T.posts_per_day || t.post_days_week > P.T.post_days_week));
              if (!a.confirm_token) return social.post(userHash(uid), a);
              const r = await social.post(userHash(uid), a);
              logPost(uid, day, r.post_id);
              return r;
            }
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
        social_scheduled: {
          description: "The user's posts that are scheduled for later (time, caption, accounts).",
          schema: z.object({}),
          run: async (a, uid) => ({ posts: await social.listScheduled(userHash(uid)) }),
        },
        social_cancel_post: {
          description: 'Cancel one of the user\'s SCHEDULED posts. Only when the user asked to cancel that post (name it and its time first).',
          schema: z.object({ post_id: z.string() }),
          run: async (a, uid) => {
            const r = await social.cancelPost(userHash(uid), a.post_id.trim());
            unlogPost(uid, a.post_id.trim()); // a cancelled post frees its day
            return r;
          },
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
            const P = await planOf(uid);
            if (!take(uid, 'stock', 0, P.lim('stock')))
              throw new UserError(`Daily limit of stock searches reached (${P.lim('stock')}). Use AI pictures/videos instead, or what is already made.` +
                P.up((t) => `${t.stock} stock searches a day`, (t) => t.stock > P.lim('stock')));
            take(uid, 'stock', 1);
            const found = await stock.findStock(a, mediaDir(uid));
            if (!found.length) return { ok: true, results: [], hint: 'Nothing found: try other or fewer English words, or page 2. If two searches find nothing, use a colour scene with on-screen text for that part.' };
            return {
              ok: true,
              results: found.map(({ file, ...r }) => ({ url: fileUrl(uid, file), ...r })),
              source: 'Pixabay (free to use, no credit needed in the video)',
            };
          },
        },
      }
    : {}),

  ...(process.env.LC_UPLOADS_DIR
    ? {
        my_uploads: {
          description:
            'Files the user uploaded in this chat app (video, audio, pictures; newest first). Without `name`: the list. ' +
            'With `name`: the file is copied into this chat and you get a link for load_video, cut_clips, make_video, get_media_info.',
          schema: z.object({ name: z.string().max(300).optional().describe('a name from the list') }),
          run: async (a, uid) => {
            if (!/^[A-Za-z0-9_-]{6,64}$/.test(uid)) throw new UserError('Uploads are not available for this account.');
            const dir = path.join(process.env.LC_UPLOADS_DIR, uid);
            const KIND = /\.(mp4|mov|m4v|webm|mkv|avi|mp3|wav|m4a|aac|ogg|flac|png|jpe?g|webp)$/i;
            let files = [];
            try {
              files = fs.readdirSync(dir, { withFileTypes: true })
                .filter((d) => d.isFile() && KIND.test(d.name))
                .map((d) => ({ file: d.name, st: fs.statSync(path.join(dir, d.name)) }))
                .sort((x, y) => y.st.mtimeMs - x.st.mtimeMs);
            } catch {}
            // stored as "<file id>__<staged name>"; the staged name may start with another "<uuid>-"
            const shown = (f) => f.replace(/^[0-9a-f-]{36}__/i, '').replace(/^[0-9a-f-]{36}-/i, '');
            if (!a.name) {
              if (!files.length) return { files: [], hint: 'No video/audio/picture uploads yet. The user can attach a file with + in the chat, or give a link (import_media / load_video).' };
              return { files: files.slice(0, 20).map((f) => ({ name: shown(f.file), size_mb: +(f.st.size / 1048576).toFixed(1), uploaded: new Date(f.st.mtimeMs).toISOString() })) };
            }
            const hit = files.find((f) => shown(f.file) === a.name.trim()) || files.find((f) => f.file === a.name.trim());
            if (!hit) throw new UserError('No upload with that name: call my_uploads without name for the list.');
            const ext = path.extname(hit.file).toLowerCase();
            const out = path.join(mediaDir(uid), `upload-${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`);
            fs.mkdirSync(path.dirname(out), { recursive: true });
            await fs.promises.copyFile(path.join(dir, hit.file), out);
            let info = {};
            try {
              info = await probe(out);
            } catch {}
            return { ok: true, url: fileUrl(uid, out), name: shown(hit.file), ...(info.seconds ? { seconds: info.seconds } : {}), ...(info.width ? { size: `${info.width}x${info.height}` } : {}) };
          },
        },
      }
    : {}),

  import_media: {
    description:
      'Save a picture (png/jpg/webp), video (mp4) or audio (mp3/wav) from a web link (also Google Drive "anyone with the link" and Dropbox share links) into this chat, e.g. a product photo ' +
      'from the user\'s site found with read_website. Returns a link usable as a make_video scene or reference picture. Free.',
    schema: z.object({ url: z.string().url() }),
    run: async (a, uid) => {
      if (isOurLink(a.url)) { // already in this chat: nothing to download
        const have = mine(uid, a.url, 'url');
        return { ok: true, url: fileUrl(uid, have), ...(await probe(have).catch(() => ({}))) };
      }
      if (!take(uid, 'web', 0)) throw new UserError(`Daily limit of web reads reached (${LIMITS.web}).`);
      take(uid, 'web', 1);
      const f = await importMedia(clips.directUrl(a.url), mediaDir(uid)); // Google Drive / Dropbox share links work too
      return { ok: true, url: fileUrl(uid, f), ...(await probe(f).catch(() => ({}))) };
    },
  },

  credit_status: {
    description: "The user's remaining credit in USD (shared with chat).",
    schema: z.object({}),
    run: async (a, uid) => {
      const left = await available(uid, { kind: 'status' });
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
      // a wrong link of ours gets the list of real files instead of a download error
      if (!file && isOurLink(a.url)) mine(uid, a.url, 'url');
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
  ...cartoonTools,
};

// ---------------------------------------------------------------- MCP

function buildServer(uid) {
  const server = new Server({ name: 'studio', version: '1.0.0' }, { capabilities: { tools: {} }, instructions: GUIDE });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(tools).filter(([, t]) => !t.allow || t.allow(uid)).map(([name, t]) => ({
      name,
      description: t.description,
      inputSchema: z.toJSONSchema(t.schema, { io: 'input' }),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const t = tools[req.params.name];
    const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });
    if (!t || (t.allow && !t.allow(uid))) return fail(`Unknown tool ${req.params.name}`);
    if (!uid && req.params.name !== 'studio_guide') return fail('No user id: this tool works only inside a LibreChat chat.');
    const parsed = t.schema.safeParse(req.params.arguments || {});
    if (!parsed.success) return fail(`Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    try {
      const r = await t.run(parsed.data, uid, extra.signal);
      const content = [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 1) }];
      return { content, isError: r?.result?.ok === false || r?.ok === false };
    } catch (err) {
      if (err instanceof UserError || err instanceof CreditError || err instanceof media.MediaError || err instanceof social.SocialError || err instanceof EditError || err instanceof WebError || err instanceof stock.StockError || err instanceof clips.SourceError) return fail(err.message);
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
mountCartoon(app, { dataDir: DATA_DIR, mediaDir, fileUrl }); // cartoon shorts rendered on the owner's PC

app.get('/health', (_req, res) => res.json({ ok: true, ffmpeg: FFMPEG_OK, maps: MAPS_OK, running, queued: queue.length }));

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
