// Free stock photos and video clips from Pixabay (https://pixabay.com/api/docs/).
// Results are downloaded into the user's files (Pixabay does not allow permanent hotlinking) and API answers are
// cached for 24 hours (Pixabay asks for that). Free to use; the key is the site owner's.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeDownload } from './egress.js';

const KEY = process.env.PIXABAY_API_KEY || '';
const BASE = (process.env.PIXABAY_BASE_URL || 'https://pixabay.com/api').replace(/\/$/, '');
const TEST_HOSTS = (process.env.STOCK_TEST_HOSTS || '').split(',').filter(Boolean); // tests only
const DAY = 24 * 3600 * 1000;
export const LANGS = ['cs', 'da', 'de', 'en', 'es', 'fr', 'id', 'it', 'hu', 'nl', 'no', 'pl', 'pt', 'ro', 'sk', 'fi', 'sv', 'tr', 'vi', 'th', 'bg', 'ru', 'el', 'ja', 'ko', 'zh'];

export class StockError extends Error {}
export const enabled = () => Boolean(KEY);

const cache = new Map(); // request (without the key) -> { at, data }

async function api(kind, params) {
  const q = new URLSearchParams(params);
  const id = `${kind}?${q}`;
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < DAY) return hit.data;
  q.set('key', KEY);
  const res = await fetch(`${BASE}${kind === 'video' ? '/videos/' : '/'}?${q}`, { signal: AbortSignal.timeout(20_000) });
  if (res.status === 429) throw new StockError('Stock search is busy (too many searches this minute). Try again in a minute.');
  if (!res.ok) throw new StockError(`Stock search failed (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  cache.set(id, { at: Date.now(), data });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return data;
}

async function download(url, dir, ext) {
  const tmp = path.join(os.tmpdir(), `stock-${crypto.randomBytes(6).toString('hex')}`);
  try {
    const host = new URL(url).host;
    if (TEST_HOSTS.includes(host)) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
    } else {
      if (!/(^|\.)pixabay\.com$/.test(new URL(url).hostname)) throw new Error('not a Pixabay link');
      await safeDownload(url, tmp, { maxBytes: 300 << 20, timeoutMs: 180_000 });
    }
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, `stock-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`);
    fs.copyFileSync(tmp, out); // copy, not rename: /tmp and the data volume can be different disks
    return out;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Relevance: Pixabay ranks by popularity and returns loosely related results. A result is kept only if its tags
// contain at least half of the search words (word stems: city ~ cities, laptop ~ laptops), best match first.
const STOP = new Set(['the', 'and', 'with', 'for', 'from', 'into', 'over', 'under', 'near', 'its', 'his', 'her', 'their', 'a', 'an', 'of', 'in', 'on', 'at', 'to', 'by', 'up']);
const words = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w));
const stem = (w) => w.replace(/(ies|es|s|ing|ed)$/, '').slice(0, 6);
export function relevance(query, tags) {
  const q = [...new Set(words(query).map(stem))];
  if (!q.length) return 1;
  const t = new Set(words(tags).map(stem));
  return q.filter((w) => t.has(w)).length / q.length;
}

const SHORT = { '360p': 360, '480p': 480, '720p': 720, '1080p': 1080 };
const fits = (w, h, o) => o === 'any' || (o === 'vertical' ? h > w : o === 'horizontal' ? w > h : Math.abs(w - h) <= Math.max(w, h) * 0.2);

/** The smallest rendition whose short side reaches the wanted quality (tiny/small/medium/large), else the biggest. */
export function pickRendition(videos, resolution = '480p') {
  const need = SHORT[resolution] || 480;
  const list = ['tiny', 'small', 'medium', 'large'].map((k) => ({ k, ...videos?.[k] })).filter((v) => v.url && v.width && v.height);
  return list.find((v) => Math.min(v.width, v.height) >= need) || list[list.length - 1] || null;
}

/**
 * Searches Pixabay and saves the best `count` results into dir.
 * kind: 'photo' | 'video'; orientation: 'vertical' | 'horizontal' | 'square' | 'any';
 * min_seconds / max_seconds: clip length (video); resolution: wanted quality of clips.
 */
export async function findStock({ query, kind = 'video', orientation = 'any', count = 3, min_seconds, max_seconds, resolution = '480p', lang = 'en', page = 1 }, dir) {
  if (!KEY) throw new StockError('Stock search is not set up on this server.');
  const base = { q: String(query).slice(0, 100), lang: LANGS.includes(lang) ? lang : 'en', safesearch: 'true', per_page: '50', page: String(page) };
  const results = [];
  const seen = new Set();
  // first only the asked shape; if that is not enough, other shapes too (make_video crops them to the frame)
  for (const shape of orientation === 'any' ? ['any'] : [orientation, 'any']) {
    if (results.length >= count) break;
    const data =
      kind === 'photo'
        ? await api('photo', { ...base, image_type: 'photo', ...(shape === 'vertical' || shape === 'horizontal' ? { orientation: shape } : {}) })
        : await api('video', { ...base, video_type: 'film' });
    const ranked = (data.hits || [])
      .map((h, i) => ({ h, i, r: relevance(query, h.tags) }))
      .filter((x) => x.r >= 0.5)
      .sort((a, b) => b.r - a.r || a.i - b.i);
    for (const { h, r } of ranked) {
      if (results.length >= count) break;
      if (seen.has(h.id)) continue;
      let link, ext, info;
      if (kind === 'photo') {
        if (h.imageWidth && h.imageHeight && !fits(h.imageWidth, h.imageHeight, shape)) continue;
        link = h.largeImageURL || h.webformatURL;
        ext = 'jpg';
        info = {};
      } else {
        const v = pickRendition(h.videos, resolution);
        if (!v || !fits(v.width, v.height, shape)) continue;
        if (min_seconds && h.duration < min_seconds) continue;
        if (max_seconds && h.duration > max_seconds) continue;
        link = v.url;
        ext = 'mp4';
        info = { seconds: h.duration, width: v.width, height: v.height };
      }
      if (!link) continue;
      seen.add(h.id);
      try {
        const file = await download(link, dir, ext);
        results.push({ file, ...info, ...(shape !== orientation ? { other_shape: true } : {}), tags: h.tags, match: +r.toFixed(2), author: h.user, page: h.pageURL });
      } catch {}
    }
  }
  return results;
}
