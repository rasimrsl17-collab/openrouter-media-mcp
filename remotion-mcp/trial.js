// Free Studio trial (2026-12-14).
// A trial account is a LiteLLM customer with a model list (no paid pack). The billing app gives each new verified
// account a small one-time balance; this file says what that balance may be spent on here:
// - paid media only of the kinds in TRIAL_KINDS (never AI video), at most TRIAL_MAX calls of each kind;
// - ONE finished video (make_video / make_map_video), at most TRIAL_VIDEO_SECONDS long;
// - after that video the rest of the trial balance is taken back, except TRIAL_KEEP_USD (the agent's last answer).
// TRIAL_KINDS empty = no paid media for free accounts (the behaviour before the trial).

import fs from 'node:fs';
import path from 'node:path';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
export const KINDS = env('TRIAL_KINDS', '').split(',').map((s) => s.trim()).filter((k) => k && k !== 'video');
export const VIDEOS = Number(env('TRIAL_VIDEOS', '1'));
export const SECONDS = Number(env('TRIAL_VIDEO_SECONDS', '10'));
export const KEEP_USD = Number(env('TRIAL_KEEP_USD', '0.03'));
// most calls per kind in the whole trial (a kind not listed: no extra cap, the balance still limits it)
export const MAX = Object.fromEntries(
  env('TRIAL_MAX', 'image:6,speech:3,stt:3')
    .split(',')
    .map((p) => p.split(':').map((s) => s.trim()))
    .filter(([k, n]) => k && Number(n) >= 0)
    .map(([k, n]) => [k, Number(n)]),
);
// pack limits for a trial account (same keys as tiers.js)
// edit: a daily ceiling only; the one-video limit is trial.startVideo (so the user hears "trial used", not "daily limit")
export const LIMITS = { edit: 20, posts_per_day: 0, post_days_week: 0, stock: 10, sfx: 10, source: 0, video_seconds: SECONDS, source_minutes: 0, hd: false, schedule: false, priority: false };

let FILE = '';
export function initTrial(dataDir) {
  FILE = path.join(dataDir, 'trial.json');
}
function read() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return {};
  }
}
function update(uid, fn) {
  const d = read();
  d[uid] = fn(d[uid] || { videos: 0, media: {} });
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(d), { mode: 0o600 });
  fs.renameSync(FILE + '.tmp', FILE);
}

export const used = (uid) => read()[uid]?.videos || 0;
const runningNow = new Map(); // uid -> trial videos being made (memory only: a restart ends those jobs too)
export const running = (uid) => runningNow.get(uid) || 0;
export const videosLeft = (uid) => Math.max(0, VIDEOS - used(uid) - running(uid));
export const mediaUsed = (uid, kind) => read()[uid]?.media?.[kind] || 0;
export function countMedia(uid, kind) {
  update(uid, (u) => ({ ...u, media: { ...(u.media || {}), [kind]: ((u.media || {})[kind] || 0) + 1 } }));
}

/** Start a trial video: returns { ok(), fail() }. Throws Error(usedMessage) when the trial video is already used. */
export function startVideo(uid, usedMessage) {
  if (videosLeft(uid) <= 0) throw new Error(usedMessage);
  runningNow.set(uid, running(uid) + 1);
  let done = false;
  const stop = () => runningNow.set(uid, Math.max(0, running(uid) - 1));
  return {
    ok() {
      if (done) return;
      done = true;
      stop();
      update(uid, (u) => ({ ...u, videos: (u.videos || 0) + 1, at: new Date().toISOString() }));
    },
    fail() {
      if (done) return;
      done = true;
      stop();
    },
  };
}
