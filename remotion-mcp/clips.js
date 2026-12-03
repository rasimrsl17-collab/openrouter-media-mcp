// Long video -> short clips (like Opus Clip): the user's own long video is downloaded (direct link, Google Drive
// "anyone with the link", Dropbox), its speech is turned into text with word times, the agent picks the best
// moments from the transcript and cut_clips makes vertical clips with word-by-word captions.
// State of each loaded video: <user>/sources/<id>.json (+ <id>.mp4), kept SOURCE_TTL_HOURS.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeDownload } from './egress.js';

export class SourceError extends Error {}
const TEST_HOSTS = (process.env.WEB_TEST_HOSTS || '').split(',').filter(Boolean); // tests only

/** Share links -> direct download links. Pages of video sites are refused (not the user's file, and their terms). */
export function directUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new SourceError('That is not a valid link.');
  }
  const host = u.hostname.toLowerCase();
  if (/(^|\.)(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|x\.com|twitter\.com|vimeo\.com)$/.test(host)) {
    throw new SourceError(
      'Links to YouTube/TikTok/Instagram/Facebook/X/Vimeo pages cannot be downloaded. Ask the user for the video FILE as a link: ' +
        'Google Drive (sharing: "Anyone with the link"), Dropbox, or any direct .mp4 link.',
    );
  }
  if (host === 'drive.google.com') {
    const id = u.pathname.match(/\/file\/d\/([^/]+)/)?.[1] || u.searchParams.get('id');
    if (id) return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
  }
  if (host === 'www.dropbox.com' || host === 'dropbox.com') {
    u.searchParams.set('dl', '1');
    return u.toString();
  }
  return u.toString();
}

/** Downloads a long video (size capped). The type is checked afterwards with ffprobe. */
export async function downloadVideo(url, file, maxMb) {
  const target = directUrl(url);
  try {
    if (TEST_HOSTS.includes(new URL(target).host)) {
      const res = await fetch(target);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    } else {
      await safeDownload(target, file, { maxBytes: maxMb << 20, timeoutMs: 120_000, hops: 8, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VelorafyStudio/1.0)' } });
    }
  } catch (err) {
    fs.rmSync(file, { force: true });
    if (/too large/.test(err.message)) throw new SourceError(`The file is larger than ${maxMb} MB.`);
    throw new SourceError(`Could not download the video: ${err.message}. The link must be public and point to the file itself.`);
  }
  const head = Buffer.alloc(64);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, head, 0, 64, 0);
  fs.closeSync(fd);
  if (/<!doctype html|<html/i.test(head.toString('latin1'))) {
    fs.rmSync(file, { force: true });
    throw new SourceError('The link opens a web page, not the video file. For Google Drive set sharing to "Anyone with the link"; for a very large Drive file use Dropbox or a direct link.');
  }
}

export const newId = () => crypto.randomBytes(12).toString('hex');
export const validId = (id) => /^[a-f0-9]{24}$/.test(String(id));
export const metaPath = (dir, id) => path.join(dir, `${id}.json`);
export const videoPath = (dir, id) => path.join(dir, `${id}.mp4`);

export function readMeta(dir, id) {
  if (!validId(id)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath(dir, id), 'utf8'));
  } catch {
    return null;
  }
}
export function writeMeta(dir, id, meta) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(metaPath(dir, id) + '.tmp', JSON.stringify(meta));
  fs.renameSync(metaPath(dir, id) + '.tmp', metaPath(dir, id));
}

const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** "[m:ss-m:ss] text" lines (sentence times in seconds are exact in `segments`), optionally a time window. */
export function transcriptText(meta, { from = 0, to = Infinity, maxChars = 60_000 } = {}) {
  let segs = meta.segments?.length ? meta.segments : [];
  if (!segs.length) {
    let cur = [];
    for (const w of meta.words || []) {
      cur.push(w);
      if (w.end - cur[0].start >= 8 || /[.!?]$/.test(w.word)) {
        segs.push({ start: cur[0].start, end: w.end, text: cur.map((x) => x.word).join(' ') });
        cur = [];
      }
    }
    if (cur.length) segs.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: cur.map((x) => x.word).join(' ') });
  }
  segs = segs.filter((s) => s.end > from && s.start < to);
  let text = segs.map((s) => `[${mmss(s.start)}-${mmss(s.end)} | ${s.start.toFixed(1)}-${s.end.toFixed(1)}s] ${s.text}`).join('\n');
  let cut = false;
  if (text.length > maxChars) {
    text = text.slice(0, text.lastIndexOf('\n', maxChars));
    cut = true;
  }
  return { text, truncated: cut, next_from: cut ? Number(/\| ([\d.]+)-([\d.]+)s\][^\n]*$/.exec(text)?.[2]) : null };
}

/** Moves cut points to the nearest word edges so a clip does not start or end in the middle of a word. */
export function snapToWords(words, start, end) {
  let s = start;
  let e = end;
  const inside = words.find((w) => w.start < start && w.end > start);
  if (inside) s = inside.start;
  const over = words.find((w) => w.start < end && w.end > end);
  if (over) e = over.end;
  return { start: Math.max(0, +(s - 0.1).toFixed(2)), end: +(e + 0.25).toFixed(2) };
}

/**
 * Captions from the real script: speech-to-text gives the times, the script gives the words (brand names and
 * spelling as written). Words are matched in order (equal, or close: same start and similar length); script
 * words without a match get times spread between their matched neighbours. Returns [{word, start, end}].
 */
export function alignWords(script, heard) {
  const shown = String(script).split(/\s+/).filter(Boolean);
  const norm = (w) => String(w).toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]/gu, '');
  const a = shown.map(norm);
  const b = heard.map((w) => norm(w.word));
  if (!shown.length || !heard.length) return heard;
  const close = (x, y) => x === y || (x.length > 2 && y.length > 2 && x.slice(0, 3) === y.slice(0, 3) && Math.abs(x.length - y.length) <= 3);
  // longest common subsequence (n*m is small: a 10-minute voice-over is ~1500 words)
  const n = a.length;
  const m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) L[i][j] = close(a[i], b[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const time = new Array(n).fill(null);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (close(a[i], b[j])) {
      time[i] = { start: heard[j].start, end: heard[j].end };
      i++;
      j++;
    } else if (L[i + 1][j] >= L[i][j + 1]) i++;
    else j++;
  }
  if (time.every((x) => !x)) return heard; // nothing matched: the heard words are the best there is
  const out = [];
  for (let i = 0; i < n; ) {
    if (time[i]) {
      out.push({ word: shown[i], ...time[i] });
      i++;
      continue;
    }
    let k = i;
    while (k < n && !time[k]) k++;
    const from = i > 0 ? time[i - 1].end : Math.max(0, (time[k]?.start ?? 0) - 0.4 * (k - i));
    const to = k < n ? time[k].start : (time[i - 1]?.end ?? 0) + 0.4 * (k - i);
    const chars = shown.slice(i, k).reduce((s, w) => s + w.length, 0) || 1;
    let at = from;
    for (let x = i; x < k; x++) {
      const d = (Math.max(0.05, to - from) * shown[x].length) / chars;
      out.push({ word: shown[x], start: +at.toFixed(2), end: +(at + d).toFixed(2) });
      at += d;
    }
    i = k;
  }
  return out;
}
