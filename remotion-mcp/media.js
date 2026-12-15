// Paid media for the agent: pictures, music (through LiteLLM), video and speech (direct to OpenRouter).
// Every result is saved in the user's folder and returned as a link usable in Remotion code.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CreditError, MARKUP, charge, hold, logUsage } from './budget.js';
import { safeDownload } from './egress.js';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const list = (k, d) => env(k, d).split(',').map((s) => s.trim()).filter(Boolean);

const LITELLM = env('LITELLM_URL', '').replace(/\/+$/, '');
const LITELLM_KEY = env('LITELLM_MEDIA_KEY', '');
const OR_URL = env('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
const OR_KEY = env('OPENROUTER_API_KEY', '');

// picture models: first list goes through LiteLLM (LiteLLM model names), second one direct to OpenRouter
export const IMAGE_LITELLM = list('IMAGE_MODELS_LITELLM', 'recraft-v4.1-flash-v2,flux.2-klein-4b,seedream-5-0-flash');
export const IMAGE_DIRECT = list('IMAGE_MODELS_DIRECT', 'black-forest-labs/flux-3-image-klein');
export const MUSIC_LITELLM = list('MUSIC_MODELS_LITELLM', 'lyria-3-pro-preview');
export const VIDEO_MODELS = list('VIDEO_MODELS', env('ALLOWED_VIDEO_MODELS', ''));
export const TTS_MODELS = list('TTS_MODELS', env('ALLOWED_TTS_MODELS', 'google/gemini-3.8-flash-tts'));
const DEFAULT_VOICE = env('DEFAULT_TTS_VOICE', '');
const MUSIC_VIA = env('MUSIC_VIA', 'litellm');
// LiteLLM model name -> OpenRouter id, for MUSIC_VIA=direct
const MUSIC_OPENROUTER_ID = (m) => (m.includes('/') ? m : `google/${m}`);
// from the cheapest up; the lowest one a model supports is used unless the user asked for more
export const RESOLUTIONS = list('ALLOWED_VIDEO_RESOLUTIONS', '360p,480p,720p,768p,1080p');
const LOW_FIRST = ['360p', '480p', '540p', '720p', '768p', '1080p', '2K', '4K'];
const MAX_CLIP = Number(env('MAX_CLIP_SECONDS', '30')); // each model's own longest clip applies too (15-30 s)
const EST = {
  image: Number(env('ESTIMATE_IMAGE_USD', '0.08')),
  videoPerSecond: Number(env('ESTIMATE_VIDEO_USD_PER_SECOND', '0.08')),
  ttsPer1k: Number(env('ESTIMATE_TTS_USD_PER_1K_CHARS', '0.03')),
  music: Number(env('ESTIMATE_MUSIC_USD', '0.08')),
};

export class MediaError extends Error {}

import { PRICES, videoPerSecond } from './prices.js';
const imagePrice = (m) => PRICES.image[m] ?? EST.image;
const musicPrice = (m) => PRICES.music[m] ?? EST.music;

const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'video/mp4': 'mp4' };
function save(dir, bytes, type, prefix) {
  fs.mkdirSync(dir, { recursive: true });
  const name = `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext[type] || type}`;
  const p = path.join(dir, name);
  fs.writeFileSync(p, bytes);
  return p;
}

function sniff(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.slice(0, 4).toString() === 'RIFF' && bytes.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

const isVideoFile = (b) => b.slice(4, 8).toString() === 'ftyp' || (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3);

/** True when FFmpeg can decode the whole picture. */
async function decodes(file, ffmpeg) {
  try {
    await promisify(execFile)(ffmpeg.bin, [...ffmpeg.args, '-v', 'error', '-xerror', '-protocol_whitelist', 'file', '-i', file, '-frames:v', '1', '-f', 'null', '-'], { cwd: ffmpeg.cwd, timeout: 60_000 });
    return true;
  } catch {
    return false;
  }
}

async function errorText(res) {
  const t = await res.text();
  try {
    const j = JSON.parse(t);
    return j?.error?.message || j?.message || t.slice(0, 300);
  } catch {
    return t.slice(0, 300);
  }
}

const lite = (p, body, ms = 240_000) =>
  fetch(`${LITELLM}${p}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${LITELLM_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  });
const or = (p, { method = 'GET', body, ms = 180_000 } = {}) =>
  fetch(`${OR_URL}${p}`, {
    method,
    headers: { Authorization: `Bearer ${OR_KEY}`, 'X-Title': 'Velorafy', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(ms),
  });

// ---------------------------------------------------------------- pictures

export async function generateImage(uid, dir, { prompt, aspect_ratio, model, reference_image_urls }, { localFile, ffmpeg } = {}) {
  const refs = reference_image_urls || [];
  // reference pictures (same character/product in every picture) work only with the direct models
  if (refs.length && (!model || !IMAGE_DIRECT.includes(model))) {
    if (!IMAGE_DIRECT.length) throw new MediaError('Reference pictures are not available on this server.');
    model = [...IMAGE_DIRECT].sort((a, b) => imagePrice(a) - imagePrice(b))[0]; // the cheapest that accepts references
  }
  // the cheapest model unless one was asked for (models without a published price count as the general estimate)
  const m = model || [...IMAGE_LITELLM, ...IMAGE_DIRECT].sort((a, b) => imagePrice(a) - imagePrice(b))[0];
  const viaLite = IMAGE_LITELLM.includes(m);
  if (!viaLite && !IMAGE_DIRECT.includes(m)) throw new MediaError(`Unknown picture model ${m}. Use one of: ${[...IMAGE_LITELLM, ...IMAGE_DIRECT].join(', ')}`);
  const release = await hold(uid, imagePrice(m) * MARKUP, { direct: !viaLite, kind: 'image' });
  try {
    let res;
    if (viaLite) {
      // no `user` here: LiteLLM refuses it for OpenRouter pictures (UnsupportedParams); this MCP charges the user
      res = await lite('/v1/images/generations', { model: m, prompt, n: 1, ...(aspect_ratio ? { image_config: { aspect_ratio } } : {}) });
    } else {
      const input_references = [];
      for (const u of refs.slice(0, 4)) {
        input_references.push({ type: 'image_url', image_url: { url: await pictureDataUrl(localFile?.(u), u, ffmpeg, 'png') } });
      }
      res = await or('/images', {
        method: 'POST',
        body: { model: m, prompt, n: 1, response_format: 'b64_json', ...(aspect_ratio ? { aspect_ratio } : {}), ...(input_references.length ? { input_references } : {}), user: uid },
      });
    }
    if (!res.ok) throw new MediaError(`Picture failed (${m}): ${await errorText(res)}`);
    const j = await res.json();
    const item = j?.data?.[0];
    let bytes;
    if (item?.b64_json) bytes = Buffer.from(item.b64_json, 'base64');
    else if (item?.url?.startsWith('data:')) bytes = Buffer.from(item.url.split(',')[1], 'base64');
    else if (item?.url) bytes = Buffer.from(await (await fetch(item.url, { signal: AbortSignal.timeout(60_000) })).arrayBuffer());
    else throw new MediaError(`Picture failed (${m}): no image in the answer`);
    // a broken or unknown picture is not saved (and not charged to the user): it would only fail later
    const type = sniff(bytes);
    const file = type ? save(dir, bytes, type, 'img') : null;
    if (!file || (ffmpeg && !(await decodes(file, ffmpeg)))) {
      if (file) fs.rmSync(file, { force: true });
      logUsage({ uid, kind: 'image', model: m, status: 'unreadable picture', bytes: bytes.length, charged: 0 });
      throw new MediaError(`Picture failed (${m}): the service returned an unreadable picture. Try again or use another model from the list.`);
    }
    // LiteLLM's price (x-litellm-response-cost) when it has one, else OpenRouter's, else the estimate. Pictures go
    // through LiteLLM without the user id, so LiteLLM does not take it from the user's balance: we always do.
    const liteCharged = viaLite ? Number(res.headers.get('x-litellm-response-cost')) || 0 : 0;
    const cost = liteCharged > 0 ? liteCharged : typeof j?.usage?.cost === 'number' ? j.usage.cost : imagePrice(m);
    charge(uid, cost * MARKUP, { direct: !viaLite });
    logUsage({ uid, kind: 'image', model: m, via: viaLite ? 'litellm' : 'openrouter', cost, litellm_charged: liteCharged, charged: cost * MARKUP });
    return { file, model: m, cost_usd: +(cost * MARKUP).toFixed(4) };
  } finally {
    release();
  }
}

// ---------------------------------------------------------------- music (LiteLLM, streamed audio)

/** Reads a streamed (or plain JSON) chat answer with audio. why = what the service said when there is no audio. */
async function readAudio(res) {
  const parts = [];
  const said = [];
  let cost = null;
  let finish = '';
  let error = '';
  let raw = '';
  const take = (o) => {
    if (o?.error) error = String(o.error.message || o.error).slice(0, 300);
    const c = o?.choices?.[0];
    const msg = c?.delta || c?.message;
    if (msg?.audio?.data) parts.push(msg.audio.data);
    for (const t of [msg?.content, msg?.refusal, msg?.audio?.transcript]) if (typeof t === 'string' && t) said.push(t);
    if (c?.finish_reason) finish = c.finish_reason;
    if (typeof o?.usage?.cost === 'number') cost = o.usage.cost;
  };
  const line = (l) => {
    const t = l.trim();
    if (!t.startsWith('data:')) return;
    const data = t.slice(5).trim();
    if (!data || data === '[DONE]') return;
    try {
      take(JSON.parse(data));
    } catch {}
  };
  let buf = '';
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    const text = dec.decode(chunk, { stream: true });
    if (raw.length < 4000) raw += text;
    buf += text;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      line(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  buf += dec.decode();
  line(buf); // the last line may come without a line end
  if (!parts.length && buf.trim().startsWith('{')) {
    try {
      take(JSON.parse(buf)); // not a stream at all: one JSON answer
    } catch {}
  }
  const refused = /content.?filter|safety|prohibited|blocked|recitation/i.test(`${finish} ${error}`);
  const why = [error, said.join('').slice(0, 300), finish && finish !== 'stop' ? `finish_reason ${finish}` : ''].filter(Boolean).join(' | ');
  return { b64: parts.join('').replace(/\s/g, ''), cost, refused, why, raw: raw.slice(0, 600) };
}

export async function generateMusic(uid, dir, { prompt, model }) {
  // the first (default) music model; lyria-3-clip-preview was dropped: it often ended with no audio (<instrumental> then an error)
  const m = model || [...MUSIC_LITELLM].sort((a, b) => musicPrice(a) - musicPrice(b))[0];
  if (!MUSIC_LITELLM.includes(m)) throw new MediaError(`Unknown music model ${m}. Use one of: ${MUSIC_LITELLM.join(', ')}`);
  // MUSIC_VIA=direct: if the LiteLLM check showed music is not billed by LiteLLM, go direct and charge here
  const first = MUSIC_VIA === 'direct' ? 'openrouter' : 'litellm';
  // an answer without sound is asked for once more, over the other way to the same model when there is one
  const routes = [first, first === 'litellm' && OR_KEY ? 'openrouter' : first];
  const release = await hold(uid, musicPrice(m) * MARKUP, { direct: first === 'openrouter', kind: 'music' });
  try {
    const body = { stream: true, stream_options: { include_usage: true }, modalities: ['text', 'audio'], audio: { format: 'mp3' }, messages: [{ role: 'user', content: prompt }] };
    const started = Date.now();
    let why = '';
    for (const [n, route] of routes.entries()) {
      if (n && Date.now() - started > 150_000) break; // no time left for a second try inside one tool call
      const direct = route === 'openrouter';
      const ms = n ? 110_000 : 180_000; // both tries fit into LibreChat's 300 s tool limit
      let res;
      let got;
      try {
        res = direct
          ? await or('/chat/completions', { method: 'POST', body: { ...body, model: MUSIC_OPENROUTER_ID(m), usage: { include: true }, user: uid }, ms })
          : // no `user`: LiteLLM does not take music from the user's balance; this MCP charges it (as for pictures), so
            // it does not depend on LiteLLM having a price for the model
            await lite('/v1/chat/completions', { ...body, model: m }, ms);
        if (!res.ok) {
          why = `HTTP ${res.status}: ${await errorText(res)}`;
          console.error(`[music] ${m} via ${route}: ${why}`);
          if (res.status < 500 && res.status !== 408 && res.status !== 429) break;
          continue;
        }
        got = await readAudio(res);
      } catch (err) {
        why = err.message;
        console.error(`[music] ${m} via ${route}: ${why}`);
        continue;
      }
      if (!got.b64) {
        why = got.why || 'the service gave no reason';
        console.error(`[music] ${m} via ${route}: no audio. ${why} | answer starts: ${got.raw}`);
        logUsage({ uid, kind: 'music', model: m, via: route, status: 'no audio', why, cost: got.cost, charged: 0 });
        if (got.refused) break; // the same prompt would be refused again
        continue;
      }
      let cost = got.cost;
      if (cost === null && !direct) cost = Number(res.headers.get('x-litellm-response-cost')) || null;
      charge(uid, (cost ?? musicPrice(m)) * MARKUP, { direct });
      logUsage({ uid, kind: 'music', model: m, via: route, cost, charged: (cost ?? musicPrice(m)) * MARKUP, reported: cost !== null, attempt: n + 1 });
      return { file: save(dir, Buffer.from(got.b64, 'base64'), 'audio/mpeg', 'music'), model: m, cost_usd: cost === null ? null : +(cost * MARKUP).toFixed(4) };
    }
    throw new MediaError(`Music failed (${m}): no audio. The service said: ${why}. ` +
      'Try at most once more with a short, plain instrumental prompt (genre, mood, tempo; no artist or song names, no lyrics). If that fails too, finish the video without music and tell the user.');
  } finally {
    release();
  }
}

// ---------------------------------------------------------------- speech (direct)

/** Voices a speech model lists on OpenRouter (cached). */
const voiceCache = new Map();
export async function speechVoices(m) {
  if (voiceCache.has(m)) return voiceCache.get(m);
  let v = [];
  try {
    const res = await or('/models?output_modalities=speech', { ms: 20_000 });
    if (res.ok) v = ((await res.json()).data || []).find((x) => x.id === m)?.supported_voices || [];
  } catch {}
  voiceCache.set(m, v.map(String));
  return voiceCache.get(m);
}

/** Real cost of a finished generation from OpenRouter (it can take a few seconds to appear). */
async function generationCost(id) {
  if (!id) return null;
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, i ? 5000 : 2000));
    try {
      const res = await or(`/generation?id=${encodeURIComponent(id)}`, { ms: 15_000 });
      if (res.ok) {
        const c = (await res.json())?.data?.total_cost;
        if (typeof c === 'number') return c;
      }
    } catch {}
  }
  return null;
}

function settleSpeech(uid, m, genIds, held, chars) {
  Promise.all(genIds.map(generationCost)).then((costs) => {
    const real = costs.every((c) => c !== null) ? costs.reduce((a, b) => a + b, 0) : null;
    if (real !== null) charge(uid, real * MARKUP - held * MARKUP, { direct: true });
    logUsage({ uid, kind: 'speech', model: m, via: 'openrouter', chars, parts: genIds.length, cost: real ?? held, charged: (real ?? held) * MARKUP, reported: real !== null });
  });
}

const SPEECH_PARALLEL = Math.max(1, Number(env('SPEECH_PARALLEL', '4'))); // pieces of a long voice-over read at the same time

/** Splits long text at sentence ends into pieces the speech services accept in one request. */
function speechChunks(text, max = 1200) {
  const out = [];
  let cur = '';
  for (const s of String(text).match(/[^.!?…\n]+[.!?…]*\s*|\n+/g) || [String(text)]) {
    if (cur && (cur + s).length > max) {
      out.push(cur.trim());
      cur = '';
    }
    if (s.length > max) {
      for (let k = 0; k < s.length; k += max) out.push(s.slice(k, k + max).trim());
    } else cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

/** One speech request; fixes a refused format or voice and asks again (at most twice). */
async function speakOnce(m, text, voice) {
  const body = { model: m, input: text, response_format: m.startsWith('google/gemini') ? 'wav' : 'mp3', ...(voice ? { voice } : {}) };
  for (let tries = 0; ; tries++) {
    const res = await or('/audio/speech', { method: 'POST', body });
    if (res.ok) return { bytes: Buffer.from(await res.arrayBuffer()), genId: res.headers.get('x-generation-id'), body };
    const msg = await errorText(res);
    if (res.status !== 400 || tries >= 2) throw new MediaError(`Speech failed (${m}): ${msg}`);
    if (/response_format/i.test(msg) && body.response_format !== 'wav' && /wav/i.test(msg)) {
      body.response_format = 'wav';
      continue;
    }
    // a voice the model does not have (the message may only say "invalid argument"): use one it lists
    const voices = await speechVoices(m);
    const fallback = voices.find((x) => x.toLowerCase() === String(DEFAULT_VOICE).toLowerCase()) || voices[0];
    if (body.voice && fallback && body.voice !== fallback) {
      body.voice = fallback;
      continue;
    }
    if (!body.voice && fallback) {
      body.voice = fallback;
      continue;
    }
    throw new MediaError(`Speech failed (${m}): ${msg}`);
  }
}

// how names are read aloud: "Velorafy=Velorafay;GPT=ci pi ti" (server setting) plus the agent's own `say` list.
// Only the spoken text changes; captions keep the words as written (the script is saved next to the voice file).
const PRONOUNCE = env('TTS_PRONOUNCE', '').split(';').map((x) => x.split('=').map((s) => s.trim())).filter((x) => x.length === 2 && x[0] && x[1]);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function spokenText(text, say = []) {
  let out = text;
  for (const [word, as] of [...PRONOUNCE, ...say.map((s) => [s.word, s.as])]) {
    if (!word || !as) continue;
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(word)}(?![\\p{L}\\p{N}])`, 'giu'), as);
  }
  return out;
}

export async function generateSpeech(uid, dir, { text: script, voice, model, say }) {
  const text = spokenText(script, say);
  const m = model || TTS_MODELS[0];
  if (!TTS_MODELS.includes(m)) throw new MediaError(`Unknown voice model ${m}. Use one of: ${TTS_MODELS.join(', ')}`);
  // held first; the real cost is read from OpenRouter afterwards (speech answers are audio, without a cost field)
  const cost = Math.max(0.001, (text.length / 1000) * (PRICES.speechHoldPer1kChars[m] ?? EST.ttsPer1k));
  const release = await hold(uid, cost * MARKUP, { direct: true, kind: 'speech' });
  try {
    // only a voice this model lists (case fixed); an unknown one is replaced by the default voice
    const voices = await speechVoices(m);
    let v = voice || DEFAULT_VOICE || '';
    let note;
    if (v && voices.length) {
      const hit = voices.find((x) => x.toLowerCase() === v.toLowerCase());
      if (!hit) {
        note = `voice "${v}" does not exist for this model; used ${DEFAULT_VOICE || voices[0]}. Voices: ${voices.slice(0, 30).join(', ')}`;
        v = voices.find((x) => x.toLowerCase() === String(DEFAULT_VOICE).toLowerCase()) || voices[0];
      } else v = hit;
    }
    // long text (a long voice-over) in pieces, joined into one file
    // the first piece alone (it settles the voice), then the rest a few at a time, kept in order
    const pieces = speechChunks(text);
    const parts = [];
    const first = await speakOnce(m, pieces[0], v);
    v = first.body.voice || v;
    parts.push(first);
    for (let i = 1; i < pieces.length; i += SPEECH_PARALLEL) {
      parts.push(...(await Promise.all(pieces.slice(i, i + SPEECH_PARALLEL).map((piece) => speakOnce(m, piece, v)))));
    }
    charge(uid, cost * MARKUP, { direct: true }); // the hold becomes a charge now, corrected to the real cost below
    settleSpeech(uid, m, parts.map((p) => p.genId), cost, text.length);
    const wav = parts[0].body.response_format === 'wav';
    let file;
    if (parts.length === 1) file = save(dir, parts[0].bytes, wav ? 'audio/wav' : 'audio/mpeg', 'voice');
    else {
      const tmp = parts.map((p, i) => save(dir, p.bytes, wav ? 'audio/wav' : 'audio/mpeg', `vpart${i}`));
      file = path.join(dir, `voice-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.wav`);
      const ins = tmp.flatMap((f) => ['-i', f]);
      await promisify(execFile)(env('FFMPEG_BIN', 'ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-y', ...ins, '-filter_complex',
        `${tmp.map((_f, i) => `[${i}:a]aresample=24000,aformat=channel_layouts=mono[a${i}]`).join(';')};${tmp.map((_f, i) => `[a${i}]`).join('')}concat=n=${tmp.length}:v=0:a=1[o]`,
        '-map', '[o]', file], { timeout: 300_000 });
      for (const f of tmp) fs.rmSync(f, { force: true });
    }
    try {
      fs.writeFileSync(`${file}.json`, JSON.stringify({ text: script })); // the words as written, for captions
    } catch {}
    return { file, model: m, voice: v || null, ...(note ? { note } : {}) };
  } finally {
    release();
  }
}

// ---------------------------------------------------------------- speech to text (word timestamps)

export const STT_MODEL = env('STT_MODEL', 'openai/whisper-large-v3');
const STT_CHUNK = 8 * 60; // upstream STT providers time out on long requests: 8-minute pieces, 3 at a time
const STT_PARALLEL = 3;

/** Some providers give segments but no word times: spread each segment's words over its time. */
export function wordsFromSegments(segments) {
  const out = [];
  for (const s of segments || []) {
    const tokens = String(s.text || '').trim().split(/\s+/).filter(Boolean);
    const span = Math.max(0.01, s.end - s.start);
    const chars = tokens.reduce((a, w) => a + w.length, 0) || 1;
    let at = s.start;
    for (const w of tokens) {
      const d = (span * w.length) / chars;
      out.push({ word: w, start: +at.toFixed(2), end: +(at + d).toFixed(2) });
      at += d;
    }
  }
  return out;
}

async function sttOnce(bytes, language) {
  const body = { model: STT_MODEL, input_audio: { data: bytes.toString('base64'), format: 'mp3' }, response_format: 'verbose_json', timestamp_granularities: ['word', 'segment'] };
  if (language && /^[a-z]{2}$/i.test(language)) body.language = language.toLowerCase();
  for (let tries = 0; ; tries++) {
    const res = await or('/audio/transcriptions', { method: 'POST', body, ms: 280_000 });
    if (res.ok) return res.json();
    const msg = await errorText(res);
    if (tries >= 1 || (res.status < 500 && res.status !== 408 && res.status !== 429)) throw new MediaError(`Speech-to-text failed: ${msg}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

/**
 * Words and sentences with times from the sound of an audio/video file. Paid (real cost from OpenRouter).
 * seconds: length of the file (for the amount held). Returns { words, segments, language }.
 */
export async function transcribe(uid, file, { seconds, language, work, signal } = {}) {
  const est = Math.max(0.001, (seconds || 60) * (PRICES.sttPerSecond[STT_MODEL] ?? 0.0001));
  const release = await hold(uid, est * MARKUP, { direct: true, kind: 'stt' });
  const dir = path.join(work, `stt-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    await promisify(execFile)(env('FFMPEG_BIN', 'ffmpeg'), ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000',
      '-c:a', 'libmp3lame', '-b:a', '32k', '-f', 'segment', '-segment_time', String(STT_CHUNK), '-reset_timestamps', '1', path.join(dir, 'p%04d.mp3')],
      { timeout: 30 * 60_000, signal });
    const parts = fs.readdirSync(dir).filter((f) => f.endsWith('.mp3')).sort().map((f) => path.join(dir, f));
    if (!parts.length) throw new MediaError('The file has no sound to transcribe.');
    const offsets = [];
    let acc = 0;
    for (const p of parts) {
      offsets.push(acc);
      const { stdout } = await promisify(execFile)(env('FFPROBE_BIN', 'ffprobe'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', p]);
      acc += Number(stdout) || STT_CHUNK;
    }
    const results = new Array(parts.length);
    let next = 0;
    const worker = async () => {
      while (next < parts.length) {
        const i = next++;
        if (signal?.aborted) throw new MediaError('cancelled');
        results[i] = await sttOnce(fs.readFileSync(parts[i]), language);
      }
    };
    await Promise.all(Array.from({ length: Math.min(STT_PARALLEL, parts.length) }, worker));
    const words = [];
    const segments = [];
    let cost = 0;
    let reported = true;
    let lang;
    results.forEach((r, i) => {
      const o = offsets[i];
      lang ??= r.language;
      if (typeof r.usage?.cost === 'number') cost += r.usage.cost;
      else reported = false;
      const segs = (r.segments || []).map((s) => ({ start: s.start, end: s.end, text: String(s.text || '').trim() })).filter((s) => s.text);
      const ws = r.words?.length ? r.words : wordsFromSegments(segs);
      for (const w of ws) words.push({ word: String(w.word).trim(), start: +(w.start + o).toFixed(2), end: +(w.end + o).toFixed(2) });
      for (const s of segs) segments.push({ start: +(s.start + o).toFixed(2), end: +(s.end + o).toFixed(2), text: s.text });
    });
    const real = reported ? cost : est;
    charge(uid, real * MARKUP, { direct: true });
    logUsage({ uid, kind: 'stt', model: STT_MODEL, via: 'openrouter', seconds: Math.round(acc), cost: real, charged: real * MARKUP, reported });
    return { words: words.filter((w) => w.word), segments, language: lang || language || null };
  } finally {
    release();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- video (direct, async)

let caps = null;
async function videoCaps() {
  if (caps && Date.now() - caps.at < 3600_000) return caps.map;
  const map = {};
  try {
    const res = await or('/videos/models', { ms: 20_000 });
    if (res.ok) {
      const j = await res.json();
      for (const x of j.data ?? j.models ?? []) map[x.id] = x;
    }
  } catch {}
  caps = { at: Date.now(), map };
  return map;
}

/**
 * A picture for a provider, always written fresh by FFmpeg (first frame: JPEG; reference: PNG), at most 2048 px.
 * Providers refuse files whose content does not match their type, odd PNG variants and links that answer with an
 * error page, so a link is never passed through: our own file or the downloaded one is converted here.
 */
async function pictureDataUrl(own, url, ffmpeg, as = 'jpg') {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pic-'));
  try {
    let src = own;
    if (!src) {
      src = path.join(work, 'in');
      try {
        await safeDownload(url, src, { maxBytes: 30 << 20, timeoutMs: 60_000 });
      } catch (err) {
        throw new MediaError(`Could not download the picture ${url}: ${err.message}`);
      }
    }
    const head = Buffer.alloc(16);
    const fd = fs.openSync(src, 'r');
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
    // only real pictures (or our own videos: their first frame); nothing else is given to FFmpeg
    if (!sniff(head) && !(own && isVideoFile(head))) throw new MediaError(`${url} is not a png/jpg/webp picture. Make a picture with generate_image and use its link.`);
    const out = path.join(work, `out.${as}`);
    const vf = `scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2${as === 'jpg' ? ',format=yuvj420p' : ''}`;
    try {
      await promisify(execFile)(ffmpeg.bin, [...ffmpeg.args, '-y', '-loglevel', 'error', '-protocol_whitelist', 'file', '-i', src, '-frames:v', '1', '-vf', vf,
        ...(as === 'jpg' ? ['-q:v', '2'] : []), out], { cwd: ffmpeg.cwd, timeout: 60_000 });
    } catch (err) {
      throw new MediaError(`The picture ${url} is broken and cannot be read. Make it again with generate_image.`);
    }
    return `data:${as === 'jpg' ? 'image/jpeg' : 'image/png'};base64,${fs.readFileSync(out).toString('base64')}`;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** The allowed video model with the lowest price per second at its lowest resolution (models without a published
 * price come last). */
/**
 * The cheapest allowed video model that can do what this request needs: a start picture (first_frame), the
 * aspect ratio, the length, and the resolution the user asked for. Price = published price per second at the
 * resolution that would be used (a start picture adds its fee). Only when no model can do everything, the cheapest
 * that can do the most important part (start picture, then aspect ratio) is used and the length is fitted.
 */
export async function cheapestVideoModel(need = {}) {
  const caps = await videoCaps();
  const rows = [];
  for (const m of VIDEO_MODELS) {
    const c = caps[m] || {};
    const res = LOW_FIRST.filter((r) => (c.supported_resolutions || RESOLUTIONS).includes(r) && RESOLUTIONS.includes(r));
    if (!res.length) continue;
    let useRes = res[0];
    if (need.resolution) {
      const want = LOW_FIRST.indexOf(need.resolution);
      useRes = [...res].reverse().find((r) => LOW_FIRST.indexOf(r) <= want) || res[0];
    }
    const durs = (c.supported_durations || []).filter((d) => d > 0);
    const price = videoPerSecond(m, useRes, { reference: Boolean(need.firstFrame) });
    const fits = {
      frame: !need.firstFrame || !c.supported_frame_images || c.supported_frame_images.includes('first_frame'),
      aspect: !need.aspect || !c.supported_aspect_ratios || c.supported_aspect_ratios.includes(need.aspect),
      length: !need.duration || !durs.length || (Math.min(...durs) <= need.duration && Math.max(...durs) >= need.duration),
      resolution: !need.resolution || useRes === need.resolution,
    };
    const cost = (price ?? Infinity) * (need.duration || 5) + (need.firstFrame ? PRICES.video[m]?.extraImage || 0 : 0);
    rows.push({ m, fits, cost });
  }
  const pick = (ok) => rows.filter(ok).sort((a, b) => a.cost - b.cost)[0]?.m;
  return (
    pick((r) => r.fits.frame && r.fits.aspect && r.fits.length && r.fits.resolution) ||
    pick((r) => r.fits.frame && r.fits.aspect && r.fits.length) ||
    pick((r) => r.fits.frame && r.fits.aspect) ||
    pick((r) => r.fits.frame) ||
    pick(() => true) ||
    VIDEO_MODELS[0]
  );
}

/** Starts a video; `onDone` is awaited by the job runner. Returns the job body (async function). */
export function videoTask(uid, dir, args, { localFile, ffmpeg, persist }) {
  return async (job) => {
    const m =
      args.model ||
      (await cheapestVideoModel({ firstFrame: Boolean(args.first_frame_url), aspect: args.aspect_ratio, duration: args.duration, resolution: args.resolution }));
    if (!m || !VIDEO_MODELS.includes(m)) throw new MediaError(`Unknown video model ${m}. Use one of: ${VIDEO_MODELS.join(', ')}`);
    const c = (await videoCaps())[m] || {};
    const durs = (c.supported_durations || []).filter((d) => d > 0);
    let duration = args.duration;
    if (durs.length) {
      if (duration && !durs.includes(duration)) duration = durs.reduce((a, b) => (Math.abs(b - duration) < Math.abs(a - duration) ? b : a));
      if (!duration) duration = Math.max(...durs.filter((d) => d <= MAX_CLIP), Math.min(...durs));
    }
    duration = Math.min(duration || 6, MAX_CLIP);
    const body = { model: m, prompt: args.prompt, duration };
    if (args.aspect_ratio) body.aspect_ratio = args.aspect_ratio;
    // the asked resolution if the model has it, else the nearest lower one it has; default: its lowest (cheapest)
    const has = LOW_FIRST.filter((r) => (c.supported_resolutions || RESOLUTIONS).includes(r) && RESOLUTIONS.includes(r));
    if (!has.length) throw new MediaError(`Video model ${m} has no allowed resolution here.`);
    if (args.resolution) {
      const want = LOW_FIRST.indexOf(args.resolution);
      body.resolution = [...has].reverse().find((r) => LOW_FIRST.indexOf(r) <= want) || has[0];
    } else body.resolution = has[0];
    if (args.first_frame_url) {
      const url = await pictureDataUrl(localFile(args.first_frame_url), args.first_frame_url, ffmpeg, 'jpg');
      body.frame_images = [{ type: 'image_url', image_url: { url }, frame_type: 'first_frame' }];
    }
    // the published price of this model at this resolution (a first frame counts as a reference picture)
    const perSec = videoPerSecond(m, body.resolution, { reference: Boolean(body.frame_images) }) ?? EST.videoPerSecond;
    const est = (perSec * duration + (body.frame_images ? PRICES.video[m]?.extraImage || 0 : 0)) * MARKUP;
    const release = await hold(uid, est, { direct: true, kind: 'video' });
    let rec;
    try {
      job.stage = 'submitting';
      const res = await or('/videos', { method: 'POST', body });
      if (!res.ok) throw new MediaError(`Video failed (${m}): ${await errorText(res)}`);
      const id = (await res.json())?.id;
      if (!id) throw new MediaError(`Video failed (${m}): no job id`);
      // the generation is now paid on OpenRouter: charge the estimate now, correct it to the real cost later
      charge(uid, est, { direct: true });
      rec = { jobId: job.id, uid, dir, orId: id, model: m, duration, resolution: body.resolution, est, at: Date.now() };
      rec.fallback = est / MARKUP; // the published price, charged if OpenRouter reports no cost
      persist?.add(rec); // survives a restart: the server finishes it after starting again
    } finally {
      release(); // the charge replaces the hold
    }
    try {
      return await pollVideo(job, rec);
    } finally {
      persist?.remove(rec);
    }
  };
}

/** Waits for a submitted video, downloads it and settles its cost. Also used after a restart. */
export async function pollVideo(job, { uid, dir, orId: id, model: m, duration, resolution, est, at, fallback }, { resumed = false } = {}) {
  const wait = Number(env('VIDEO_MAX_WAIT_SECONDS', '900')) * 1000;
  // after a restart the server may have been down for a while: give the video a fresh wait (the provider keeps
  // it for a day), and always ask at least once
  const end = resumed && Date.now() - (at || 0) < 24 * 3600_000 ? Date.now() + wait : (at || Date.now()) + wait;
  let st = {};
  for (let first = true; first || Date.now() < end; first = false) {
    if (!first || !resumed) await new Promise((r) => setTimeout(r, 5000));
    const res = await or(`/videos/${encodeURIComponent(id)}`, { ms: 30_000 }).catch(() => null);
    if (!res?.ok) continue;
    st = await res.json();
    job.stage = `generating (${st.status || '...'})`;
    if (['completed', 'failed', 'cancelled', 'error'].includes(st.status)) break;
  }
  if (st.status !== 'completed') {
    if (['failed', 'cancelled', 'error'].includes(st.status)) {
      charge(uid, -est); // OpenRouter does not bill failed generations: give the estimate back
      logUsage({ uid, kind: 'video', model: m, via: 'openrouter', status: st.status, charged: 0 });
    } else logUsage({ uid, kind: 'video', model: m, via: 'openrouter', status: 'timed out', charged: est });
    const why = `${st.error?.message || st.error || ''}`;
    console.error(`[video] ${m} ${st.status || 'timed out'}: ${why}`);
    throw new MediaError(`Video failed (${m}): ${st.status || 'timed out'} ${why}`.trim() +
      (/invalid.{0,10}image/i.test(why) ? '. The model refused the start picture: try once with a NEW picture from generate_image, or without first_frame_url.' : ''));
  }
  const res = await or(`/videos/${encodeURIComponent(id)}/content?index=0`, { ms: 300_000 });
  if (!res.ok) {
    logUsage({ uid, kind: 'video', model: m, via: 'openrouter', status: 'download failed', charged: est });
    throw new MediaError(`Video download failed: ${await errorText(res)}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const cost = typeof st?.usage?.cost === 'number' ? st.usage.cost : fallback ?? est / MARKUP;
  charge(uid, cost * MARKUP - est, { direct: true }); // correct the estimate to the real cost
  logUsage({ uid, kind: 'video', model: m, via: 'openrouter', seconds: duration, cost, charged: cost * MARKUP, reported: typeof st?.usage?.cost === 'number' });
  return { ok: true, file: save(dir, bytes, 'video/mp4', 'clip'), model: m, seconds: duration, resolution: resolution || null, cost_usd: +(cost * MARKUP).toFixed(4) };
}

export { CreditError };
