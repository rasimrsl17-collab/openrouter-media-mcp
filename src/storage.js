// Media files, per-user daily quotas, video job ownership and a usage log.
// Everything is plain files under MEDIA_DIR / STATE_DIR so a Docker volume keeps it.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

const EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
};

export function initStorage() {
  fs.mkdirSync(config.mediaDir, { recursive: true });
  fs.mkdirSync(config.stateDir, { recursive: true });
}

/** Saves bytes under an unguessable name and returns { fileName, url }. */
export function saveMedia(bytes, mimeType) {
  const base = mimeType.split(';')[0].trim().toLowerCase();
  const ext = EXT[base] || 'bin';
  const fileName = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(config.mediaDir, fileName), bytes);
  const url = config.publicBaseUrl ? `${config.publicBaseUrl}/media/${fileName}` : undefined;
  return { fileName, url };
}

/** Moves a finished file (e.g. a long render) into MEDIA_DIR without loading it into memory. */
export function saveMediaFile(srcPath, ext, name) {
  const fileName = name || `${crypto.randomBytes(16).toString('hex')}.${ext}`;
  const dest = path.join(config.mediaDir, fileName);
  try {
    fs.renameSync(srcPath, dest);
  } catch {
    fs.copyFileSync(srcPath, dest); // different filesystem (tmp vs volume)
    fs.unlinkSync(srcPath);
  }
  const url = config.publicBaseUrl ? `${config.publicBaseUrl}/media/${fileName}` : undefined;
  return { fileName, url };
}

export function cleanupOldMedia() {
  if (config.mediaTtlDays <= 0) return 0;
  const cutoff = Date.now() - config.mediaTtlDays * 86_400_000;
  let removed = 0;
  for (const name of fs.readdirSync(config.mediaDir)) {
    const p = path.join(config.mediaDir, name);
    try {
      const st = fs.statSync(p);
      if (st.isFile() && st.mtimeMs < cutoff) {
        fs.unlinkSync(p);
        removed++;
      }
    } catch {
      /* ignore */
    }
  }
  return removed;
}

// ---- small JSON state (quotas + video jobs) -------------------------------

const statePath = () => path.join(config.stateDir, 'state.json');
let state = null;

function load() {
  if (state) return state;
  try {
    state = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch {
    state = {};
  }
  state.usage ??= {}; // { "2026-11-26": { "<userId>": { image: 3, video: 1, tts: 0 } } }
  state.media ??= {}; // { "<userId>": total USD this server charged for media (never reset) }
  state.mediaSynced ??= {}; // { "<userId>": part of `media` already taken off the user's LiteLLM max_budget }
  state.jobs ??= {}; // { "<jobId>": { userId, model, createdAt, fileName?, url? } }
  return state;
}

function save() {
  const tmp = `${statePath()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, statePath());
}

const today = () => new Date().toISOString().slice(0, 10);

const LIMITS = {
  image: () => config.limitImagesPerDay,
  video: () => config.limitVideosPerDay,
  tts: () => config.limitTtsPerDay,
  short: () => config.limitShortsPerDay,
  post: () => config.limitPostsPerDay,
  source_min: () => config.limitSourceMinutesPerDay,
  clip: () => config.limitClipsPerDay,
  long: () => config.limitLongVideosPerDay,
  thumb: () => config.limitThumbnailsPerDay,
  music: () => config.limitMusicPerDay,
  import: () => config.limitImportsPerDay,
  anim: () => config.limitAnimationsPerDay,
  stock: () => config.limitStockPerDay,
  story: () => config.limitStoriesPerDay,
};

/** The single saved file whose name starts with prefix (and has ext, if given); null otherwise. */
function uniqueByPrefix(prefix, ext) {
  let hits;
  try {
    hits = fs.readdirSync(config.mediaDir).filter((f) => f.startsWith(prefix) && (!ext || f.endsWith(ext)) && /^[a-f0-9]{32}\./.test(f));
  } catch {
    return null;
  }
  return hits.length === 1 ? path.join(config.mediaDir, hits[0]) : null;
}

/** Path of a file this server saved, from its public /media URL; null for anything else. */
export function localMediaPath(url) {
  if (!config.publicBaseUrl || typeof url !== 'string') return null;
  const prefix = `${config.publicBaseUrl}/media/`;
  if (!url.startsWith(prefix)) return null;
  const name = url.slice(prefix.length).split(/[?#]/)[0];
  if (/^[a-f0-9]{32}\.[a-z0-9]{2,4}$/.test(name)) {
    const p = path.join(config.mediaDir, name);
    if (fs.existsSync(p)) return p;
    // a model copied the link with a few wrong characters at the end: match on the first 12
    return uniqueByPrefix(name.slice(0, 12), path.extname(name));
  }
  // Models sometimes shorten a link (".../media/23cbd9d9f9" without the rest or the extension).
  // Accept it when it matches exactly one saved file.
  const m = name.match(/^([a-f0-9]{8,32})(\.[a-z0-9]{2,4})?$/);
  if (!m) return null;
  let hits;
  try {
    hits = fs.readdirSync(config.mediaDir).filter((f) => f.startsWith(m[1]) && (!m[2] || f.endsWith(m[2])) && /^[a-f0-9]{32}\./.test(f));
  } catch {
    return null;
  }
  return hits.length === 1 ? path.join(config.mediaDir, hits[0]) : null;
}

/** Returns { ok, used, limit }. Does not consume. */
export function checkQuota(userId, kind, amount = 1) {
  const s = load();
  const limit = LIMITS[kind]();
  const used = s.usage[today()]?.[userId]?.[kind] ?? 0;
  return { ok: limit > 0 && used + amount <= limit, used, limit };
}

export function consumeQuota(userId, kind, amount = 1) {
  const s = load();
  const day = today();
  // keep only the last 3 days of counters
  const oldest = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
  for (const d of Object.keys(s.usage)) if (d < oldest) delete s.usage[d];
  s.usage[day] ??= {};
  s.usage[day][userId] ??= {};
  s.usage[day][userId][kind] = (s.usage[day][userId][kind] ?? 0) + amount;
  save();
}

/** Media spend charged to a user so far (USD, already multiplied by COST_MARKUP). */
export function getMediaSpend(userId) {
  return load().media[userId] ?? 0;
}

const spendListeners = [];
/** Called with the user id after every media charge or refund (budget.js moves it to LiteLLM). */
export function onMediaSpend(fn) {
  spendListeners.push(fn);
}

/** Adds (or, with a negative amount, refunds) media spend. The total never goes below 0. */
export function addMediaSpend(userId, usd) {
  const s = load();
  s.media[userId] = Math.max(0, (s.media[userId] ?? 0) + usd);
  save();
  for (const fn of spendListeners) {
    try {
      fn(userId);
    } catch {}
  }
  return s.media[userId];
}

/** Media spend already taken off the user's LiteLLM budget. */
export function getMediaSynced(userId) {
  return load().mediaSynced[userId] ?? 0;
}

export function addMediaSynced(userId, usd) {
  const s = load();
  s.mediaSynced[userId] = Math.round(((s.mediaSynced[userId] ?? 0) + usd) * 1e6) / 1e6;
  save();
}

/** Users whose media spend is not fully moved to LiteLLM yet. */
export function usersWithUnsyncedSpend() {
  const s = load();
  return Object.keys(s.media).filter((u) => Math.abs((s.media[u] ?? 0) - (s.mediaSynced[u] ?? 0)) >= 0.0001);
}

export function rememberJob(jobId, info) {
  const s = load();
  s.jobs[jobId] = { ...info, createdAt: Date.now() };
  // drop jobs older than 7 days
  for (const [id, j] of Object.entries(s.jobs)) {
    if (Date.now() - (j.createdAt ?? 0) > 7 * 86_400_000) delete s.jobs[id];
  }
  save();
}

export function getJob(jobId) {
  return load().jobs[jobId];
}

export function updateJob(jobId, patch) {
  const s = load();
  if (s.jobs[jobId]) {
    Object.assign(s.jobs[jobId], patch);
    save();
  }
}

/** Append-only usage log: one JSON line per paid call, for your own accounting. */
export function logUsage(entry) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n';
  fs.appendFileSync(path.join(config.stateDir, 'usage.jsonl'), line);
}
