// Reading a web page (to make an ad for it) and importing a picture/video/audio from the web into the user's files.
// Downloads go through safeDownload (no internal addresses, redirects checked, size limited).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeDownload } from './egress.js';

const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; VelorafyStudio/1.0)', Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };
export class WebError extends Error {}

const decode = (s) =>
  String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)));
const clean = (s) => decode(String(s).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

const TEST_HOSTS = (process.env.WEB_TEST_HOSTS || '').split(',').filter(Boolean); // tests only, e.g. 127.0.0.1:8767

async function fetchTo(url, maxBytes) {
  const tmp = path.join(os.tmpdir(), `web-${crypto.randomBytes(6).toString('hex')}`);
  try {
    if (TEST_HOSTS.includes(new URL(url).host)) fs.writeFileSync(tmp, Buffer.from(await (await fetch(url)).arrayBuffer()));
    else await safeDownload(url, tmp, { maxBytes, timeoutMs: 30_000, headers: UA });
    return tmp;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw new WebError(`Could not open ${url}: ${err.message}`);
  }
}

/** Title, description, headings, text, pictures and links of a page. */
export async function readWebsite(url) {
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  const tmp = await fetchTo(url, 4 << 20);
  let html;
  try {
    html = fs.readFileSync(tmp, 'utf8');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  const meta = (name) =>
    clean(
      new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']`, 'i').exec(html)?.[1] ||
        new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${name}["']`, 'i').exec(html)?.[1] ||
        '',
    );
  const abs = (u) => {
    try {
      return new URL(decode(u), url).href;
    } catch {
      return null;
    }
  };
  const body = html.replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const headings = [...body.matchAll(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi)].map((m) => `h${m[1]}: ${clean(m[2])}`).filter((h) => h.length > 4).slice(0, 40);
  const images = [
    meta('og:image'),
    meta('twitter:image'),
    ...[...body.matchAll(/<img[^>]+(?:src|data-src)=["']([^"']+)["'][^>]*>/gi)].map((m) => m[1]),
  ]
    .filter(Boolean)
    .map(abs)
    .filter((u) => u && /^https?:/.test(u) && !/\.svg(\?|$)/i.test(u) && !/^data:/.test(u));
  const links = [...body.matchAll(/<a[^>]+href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .map((m) => ({ text: clean(m[2]).slice(0, 60), url: abs(m[1]) }))
    .filter((l) => l.text && l.url && l.url.startsWith(new URL(url).origin))
    .slice(0, 30);
  return {
    url,
    language: /<html[^>]+lang=["']([^"']+)["']/i.exec(html)?.[1] || null,
    title: clean(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '') || meta('og:title'),
    description: meta('description') || meta('og:description'),
    headings,
    text: clean(body).slice(0, 6000),
    images: [...new Set(images)].slice(0, 20),
    links,
    next:
      'Use only facts from this page (name, offer, prices, features, tone). Pictures from it: import_media, then use them as scenes. ' +
      'SVG logos cannot be imported; use the brand name as text instead.',
  };
}

const KINDS = [
  { ext: 'png', test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'webp', test: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
  { ext: 'wav', test: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE' },
  { ext: 'mp4', test: (b) => b.toString('latin1', 4, 8) === 'ftyp' },
  { ext: 'mp3', test: (b) => b.toString('latin1', 0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) },
];

/** Saves a picture/video/audio from the web into dir; the type is read from the file itself. */
export async function importMedia(url, dir) {
  const tmp = await fetchTo(url, Number(process.env.IMPORT_MAX_MB || 300) << 20);
  try {
    const fd = fs.openSync(tmp, 'r');
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
    const kind = KINDS.find((k) => k.test(head));
    if (!kind) throw new WebError('That link is not a png/jpg/webp picture, mp4 video or mp3/wav audio (SVG and GIF are not supported).');
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, `web-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${kind.ext}`);
    fs.copyFileSync(tmp, out);
    return out;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
