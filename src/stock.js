// Free stock video from Pexels (https://www.pexels.com/api/). Needs PEXELS_API_KEY.
// Pexels asks for a visible credit: every result carries "Video by <name> on Pexels" + link.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { download, SourceError } from './clips.js';
import { run, probeSeconds } from './studio.js';
import { saveMediaFile } from './storage.js';

export class StockError extends Error {}

async function search(query, orientation, perPage = 15) {
  const u = new URL('/v1/videos/search', config.pexelsApiUrl);
  u.searchParams.set('query', query);
  u.searchParams.set('orientation', orientation);
  u.searchParams.set('size', 'medium');
  u.searchParams.set('per_page', String(perPage));
  const res = await fetch(u, { headers: { Authorization: config.pexelsApiKey }, signal: AbortSignal.timeout(15000) });
  if (res.status === 429) throw new StockError('The stock video search limit was reached for this hour. Try again later or use generated images.');
  if (!res.ok) throw new StockError(`Stock video search failed (HTTP ${res.status}).`);
  const j = await res.json();
  return Array.isArray(j?.videos) ? j.videos : [];
}

/** The mp4 file closest to (but not much above) the target size, to keep downloads small. */
function pickFile(video, portrait) {
  const files = (video.video_files || []).filter((f) => f.link && /mp4/i.test(f.file_type || 'video/mp4') && f.quality !== 'hls' && f.width && f.height);
  if (!files.length) return null;
  const target = portrait ? 1920 : 1080; // the long side we render at
  const long = (f) => Math.max(f.width, f.height);
  const okSize = files.filter((f) => long(f) >= target * 0.66).sort((a, b) => long(a) - long(b));
  return okSize[0] || files.sort((a, b) => long(b) - long(a))[0];
}

/**
 * Finds a stock clip and stores it in MEDIA_DIR (trimmed to maxSeconds, no audio).
 * Returns { url, fileName, seconds, width, height, credit, pageUrl }.
 */
export async function findStockVideo({ query, orientation = 'portrait', minSeconds = 4, maxSeconds = 20, skip = 0 }) {
  const portrait = orientation === 'portrait';
  const videos = await search(query, orientation);
  const fitting = videos.filter((v) => (v.duration || 0) >= minSeconds && (portrait ? v.height >= v.width : v.width >= v.height));
  const pool = fitting.length ? fitting : videos;
  const video = pool[Math.min(skip, pool.length - 1)];
  if (!video) throw new StockError(`No stock video found for "${query}". Try simpler English words (e.g. "farm field sunrise").`);
  const file = pickFile(video, portrait);
  if (!file) throw new StockError('The stock video has no downloadable mp4 file. Try another search.');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-'));
  try {
    const src = path.join(dir, 'src.mp4');
    try {
      await download(file.link, src, 5, 200);
    } catch (err) {
      if (err instanceof SourceError) throw new StockError(`Could not download the stock video: ${err.message}`);
      throw err;
    }
    const out = path.join(dir, 'out.mp4');
    const len = Math.min(maxSeconds, video.duration || maxSeconds);
    // no audio (stock clips are used under our voice/music), web-friendly, short
    await run(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-t', String(len), '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], 240_000);
    const seconds = await probeSeconds(out);
    const saved = saveMediaFile(out, 'mp4');
    const name = video.user?.name || 'a Pexels creator';
    return {
      ...saved,
      seconds,
      width: file.width,
      height: file.height,
      credit: `Video by ${name} on Pexels`,
      pageUrl: video.url || 'https://www.pexels.com',
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
