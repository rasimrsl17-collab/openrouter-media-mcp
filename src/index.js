// OpenRouter Media MCP server for LibreChat.
//
// Gives LibreChat Agents image, video and speech generation through OpenRouter,
// without changing LibreChat's code. How results reach the user (verified in
// LibreChat v0.8.9 source, packages/api/src/mcp/parsers.ts):
//   - images: MCP `image` content (base64) -> shown in chat like built-in image tools
//             (URL-only images are NOT shown, so we always send base64; limit 10 MB)
//   - video/audio: LibreChat has no audio/video content type. Raw `audio` content
//             would be dumped into the model context as text. So we save the file,
//             serve it from /media over HTTPS, and return a `ui://` text/html resource
//             with a <video>/<audio> player, which LibreChat renders in a sandboxed
//             iframe where the model places the UI marker.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config, validateConfig } from './config.js';
import { reserve, startSpendSync } from './budget.js';
import * as or from './openrouter.js';
import {
  initStorage,
  saveMedia,
  cleanupOldMedia,
  checkQuota,
  consumeQuota,
  rememberJob,
  getJob,
  updateJob,
  logUsage,
  addMediaSpend,
  localMediaPath,
  saveMediaFile,
} from './storage.js';
import { renderShort, renderClip, kindOf, listMusic, pickMusic, StudioError, run as runProc, acquire, release } from './studio.js';
import * as animate from './animate.js';
import * as clips from './clips.js';
import { transcribeVoice } from './clips.js';
import * as social from './social.js';
import * as longform from './longform.js';
import { importMedia } from './imports.js';
import { mouthCues, mouthOpenAt } from './lipsync.js';
import { findStockVideo, StockError } from './stock.js';
import * as story from './story.js';

const PCM_ONLY_PREFIXES = ['google/gemini', 'heygen/']; // per OpenRouter TTS docs: these return only pcm
const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'expired']);
const AUTO = ' Do this right away in the same reply, without waiting for the user to ask again. Keep calling it until the result is ready or failed, then show it.';

const WORKING = ' This is a working file for the video: it is NOT shown in the chat. Do not show, list or describe it to the user; continue with the next step and show only the finished video.';

const sleep = (ms, signal) =>
  new Promise((r) => {
    const t = setTimeout(r, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
  });

/**
 * Stop button: LibreChat cancels the MCP request. Answer right away instead of
 * letting the tool run to the end (a render or a model call can take minutes).
 */
// The server is stateless (one HTTP request = one McpServer), so LibreChat's cancel
// notification arrives on a separate request. Running tool calls are kept here by
// user + JSON-RPC id so that notification can stop them.
const running = new Map();
const runKey = (userId, requestId) => `${userId || '-'}:${requestId}`;
function cancelRunning(userId, requestId) {
  const ac = running.get(runKey(userId, requestId));
  if (!ac) return false;
  ac.abort();
  return true;
}

// Tools the studio MCP does better: hidden from agents here so an agent never has two tools for one job.
// HIDE_TOOLS=none shows everything again; HIDE_TOOLS=a,b,c hides a custom list.
const STUDIO_DUPLICATES = [
  'generate_image', 'generate_video', 'check_video_status', 'generate_speech', 'generate_music',
  'find_stock_video', 'assemble_short', 'assemble_long', 'get_long_video',
  'animate_scene', 'animate_scenes', 'make_story_video', 'get_story_video',
];
const HIDDEN = new Set(
  process.env.HIDE_TOOLS === undefined
    ? STUDIO_DUPLICATES
    : process.env.HIDE_TOOLS.trim().toLowerCase() === 'none'
      ? []
      : process.env.HIDE_TOOLS.split(',').map((s) => s.trim()).filter(Boolean),
);

function stoppable(server, userId) {
  const register = server.registerTool.bind(server);
  server.handlers = {};
  server.registerTool = (name, def, handler) => {
    server.handlers[name] = handler; // make_story_video runs the other tools in-process
    if (HIDDEN.has(name)) return undefined; // still usable in-process, not shown to agents
    return register(name, def, (args, extra) => {
      const ac = new AbortController();
      const key = runKey(userId, extra?.requestId);
      running.set(key, ac);
      if (extra?.signal?.aborted) ac.abort();
      else extra?.signal?.addEventListener('abort', () => ac.abort(), { once: true });
      const signal = ac.signal;
      const work = Promise.resolve().then(() => handler(args, { ...extra, signal }));
      const stopped = { content: [{ type: 'text', text: 'Stopped by the user.' }], isError: true };
      return Promise.race([
        work,
        new Promise((resolve) => {
          const onAbort = () => {
            console.log(`[stop] ${name} cancelled by the user`);
            work.catch(() => {});
            resolve(stopped);
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]).finally(() => {
        if (running.get(key) === ac) running.delete(key);
      });
    });
  };
  return server;
}

// ---------- helpers -----------------------------------------------------------

const text = (t) => ({ type: 'text', text: t });
const fail = (t) => ({ isError: true, content: [text(t)] });

function quotaError(kind, q) {
  if (q.limit <= 0) return fail(`The ${kind} tool is disabled on this server.`);
  return fail(
    `Daily ${kind} limit reached for this user (${q.used}/${q.limit}). Tell the user the limit resets at 00:00 UTC.`,
  );
}

/**
 * The model to use. A model that is not enabled here is never sent to OpenRouter: the closest
 * enabled one is used instead (same family name if possible, else the default), with a note.
 */
function pickModel(requested, allowed, kind) {
  if (!allowed.length) return { error: `No ${kind} models are enabled on this server.` };
  if (!requested) return { model: allowed[0], note: '' };
  if (allowed.includes(requested)) return { model: requested, note: '' };
  const words = String(requested)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !/^(v\d+|\d+|pro|lite|mini|flash|preview|image|video|model)$/.test(w));
  const score = (id) => words.filter((w) => id.toLowerCase().includes(w)).length;
  const best = [...allowed].sort((a, b) => score(b) - score(a))[0];
  const model = score(best) > 0 ? best : allowed[0];
  return { model, note: ` (model "${requested}" is not available here, so ${model} was used; available ${kind} models: ${allowed.join(', ')})` };
}

// image models that probably accept reference pictures (from OpenRouter's model list, cached 1h)
let imageCapsCache = { at: 0, byId: new Map() };
async function imageModelTakesReferences(id) {
  try {
    if (Date.now() - imageCapsCache.at > 3600_000) {
      const all = await or.listImageModels();
      imageCapsCache = { at: Date.now(), byId: new Map(all.map((x) => [x.id, x])) };
    }
  } catch {
    return null;
  }
  const m = imageCapsCache.byId.get(id);
  if (!m) return null;
  const j = JSON.stringify(m).toLowerCase();
  if (/input_references|reference_image|image_input|"input_modalities":\[[^\]]*"image"|max_input_images/.test(j)) return true;
  if (/"input_modalities":\["text"\]/.test(j)) return false;
  return null; // unknown
}

function orError(err) {
  if (err instanceof or.OpenRouterError) {
    return fail(`OpenRouter error (HTTP ${err.status}): ${err.message}`);
  }
  if (err?.name === 'TimeoutError') return fail('OpenRouter did not answer in time. Try again.');
  console.error('[unexpected]', err);
  return fail(`Unexpected error: ${err?.message || err}`);
}

const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function playerHtml(tag, url, mimeType) {
  const media =
    tag === 'image'
      ? `<a href="${escAttr(url)}" target="_blank" rel="noopener"><img src="${escAttr(url)}" alt="" style="display:block;max-width:100%;max-height:520px;border-radius:12px"></a>`
      : tag === 'video'
      ? `<video controls playsinline preload="metadata" style="display:block;width:100%;max-height:480px;border-radius:12px;background:#000"><source src="${escAttr(url)}" type="${escAttr(mimeType)}"></video>`
      : `<audio controls preload="metadata" style="display:block;width:100%"><source src="${escAttr(url)}" type="${escAttr(mimeType)}"></audio>`;
  // ui-size-change lets LibreChat (@mcp-ui/client autoResizeIframe) fit the iframe height.
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent}</style></head><body>${media}<script>(function(){function s(){parent.postMessage({type:'ui-size-change',payload:{height:document.documentElement.scrollHeight}},'*')}window.addEventListener('load',s);var m=document.querySelector('${tag === 'image' ? 'img' : tag}');if(m){m.addEventListener('loadedmetadata',s);m.addEventListener('load',s)}if(window.ResizeObserver)new ResizeObserver(s).observe(document.body);s()})();</script></body></html>`;
}

function playerResource(kind, id, url, mimeType) {
  return {
    type: 'resource',
    resource: {
      uri: `ui://openrouter-media/${kind}/${id}`,
      mimeType: 'text/html',
      text: playerHtml(kind, url, mimeType),
    },
  };
}

/** Builds a small chat-displayable image (<= previewMaxBytes / previewMaxSide, jpeg) from any image bytes. */
async function toPreview(bytes, mediaType) {
  let quality = 85;
  let out;
  do {
    out = await sharp(bytes, { animated: false })
      .resize({ width: config.previewMaxSide, height: config.previewMaxSide, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality })
      .toBuffer();
    quality -= 12;
  } while (out.length > config.previewMaxBytes && quality > 30);
  return { bytes: out, mimeType: 'image/jpeg' };
}

/**
 * How one saved image is shown in chat. "link" mode returns a tiny HTML card that loads the file from
 * /media/ (the model must place its UI Resource Marker); "inline" returns a shrunk copy of the picture.
 * Returns { item, shown } where shown says what the model must do.
 */
async function imageItem(bytes, mediaType, saved) {
  if (config.imagePreview !== 'inline' && saved?.url) {
    return { item: playerResource('image', saved.fileName.split('.')[0], saved.url, mediaType), marker: true };
  }
  const preview = await toPreview(bytes, mediaType);
  return { item: { type: 'image', data: preview.bytes.toString('base64'), mimeType: preview.mimeType }, marker: false };
}

const imageShowText = (marker, n = 1) =>
  marker
    ? ` Show ${n > 1 ? 'them' : 'it'} by placing ${n > 1 ? 'each' : 'the'} UI Resource Marker given below in your reply (do not repeat images as markdown).`
    : ` ${n > 1 ? 'They are' : 'It is'} already displayed to the user; do not repeat ${n > 1 ? 'them' : 'it'} as markdown.`;


// Voices each speech model really accepts (from OpenRouter's model list), cached for an hour.
const voiceCache = new Map();
async function validVoice(model, rejected) {
  let entry = voiceCache.get(model);
  if (!entry || Date.now() - entry.at > 3_600_000) {
    try {
      const all = await or.listSpeechModels();
      const found = all.find((x) => x.id === model);
      entry = { at: Date.now(), voices: (found?.supported_voices ?? []).map(String) };
      voiceCache.set(model, entry);
    } catch {
      return null;
    }
  }
  const voices = entry.voices.filter((v) => v !== rejected);
  if (!voices.length) return null;
  const want = [config.defaultTtsVoice, 'george', 'Rachel', 'Adam'].map((v) => String(v || '').toLowerCase());
  return voices.find((v) => want.includes(v.toLowerCase())) ?? voices[0];
}

/** Convert wav / raw pcm16 (48 kHz stereo, Lyria's native rate) to mp3 with ffmpeg. */
async function toMp3(bytes, format) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-'));
  try {
    const isWav = bytes.subarray(0, 4).toString('latin1') === 'RIFF';
    const inFile = path.join(dir, isWav ? 'in.wav' : 'in.raw');
    fs.writeFileSync(inFile, bytes);
    const raw = !isWav && (!format || /pcm/i.test(format));
    const pre = raw ? ['-f', 's16le', '-ar', '48000', '-ac', '2'] : [];
    const out = path.join(dir, 'out.mp3');
    await runProc(config.ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...pre, '-i', inFile, '-c:a', 'libmp3lame', '-b:a', '192k', out], 120_000);
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- video model capabilities (GET /videos/models, cached 1h) -------------

let videoCapsCache = { at: 0, byId: new Map() };
async function videoCaps(modelId) {
  if (Date.now() - videoCapsCache.at > 3600_000) {
    const all = await or.listVideoModels();
    videoCapsCache = { at: Date.now(), byId: new Map(all.map((x) => [x.id, x])) };
  }
  return videoCapsCache.byId.get(modelId); // undefined -> no local validation, OpenRouter validates
}

// ---------- video finishing ---------------------------------------------------

async function finishVideo(jobId, job) {
  const info = getJob(jobId);
  if (info?.url) return info;
  const { bytes, contentType } = await or.downloadVideo(jobId, 0);
  const saved = saveMedia(bytes, contentType);
  const patch = { fileName: saved.fileName, url: saved.url, mimeType: contentType.split(';')[0] };
  // replace the provisional charge by the real one (OpenRouter reports usage.cost on completion)
  const actual = typeof job?.usage?.cost === 'number' ? job.usage.cost * config.costMarkup : info?.charged ?? 0;
  if (info?.userId && typeof info.charged === 'number') {
    addMediaSpend(info.userId, actual - info.charged);
    patch.charged = actual;
  }
  updateJob(jobId, patch);
  logUsage({ kind: 'video', userId: info?.userId, model: info?.model, jobId, cost: job?.usage?.cost ?? null, charged: actual });
  return { ...info, ...patch };
}

function videoReadyResult(jobId, info) {
  if (!info.url) {
    return fail('Video is ready but PUBLIC_BASE_URL is not configured on the MCP server, so it cannot be shown.');
  }
  return {
    content: [
      text(
        `Video is ready (job ${jobId}). Show it to the user by placing the UI Resource Marker given below in your reply, ` +
          `and also give the direct download link: ${info.url}`,
      ),
      playerResource('video', jobId.replace(/[^a-zA-Z0-9_-]/g, ''), info.url, info.mimeType || 'video/mp4'),
    ],
  };
}

async function pollVideo(jobId, maxSeconds, signal) {
  const deadline = Date.now() + maxSeconds * 1000;
  let job = await or.getVideoJob(jobId);
  while (!TERMINAL.has(job.status) && Date.now() < deadline && !signal?.aborted) {
    await sleep(config.videoPollSeconds * 1000, signal);
    if (signal?.aborted) break;
    job = await or.getVideoJob(jobId);
  }
  return job;
}

async function videoOutcome(jobId, job) {
  if (job.status === 'completed') return videoReadyResult(jobId, await finishVideo(jobId, job));
  if (TERMINAL.has(job.status)) {
    const info = getJob(jobId);
    if (info?.userId && info.charged > 0) {
      addMediaSpend(info.userId, -info.charged);
      logUsage({ kind: 'video-refund', userId: info.userId, jobId, status: job.status, refunded: info.charged });
      updateJob(jobId, { charged: 0 });
    }
    const reason = job.error?.message || job.error || job.status;
    return fail(`Video generation ${job.status}: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`);
  }
  return {
    content: [
      text(
        `Video is still generating (status: ${job.status}). Job ID: ${jobId}. ` +
          `Tell the user in one line it is in progress, then immediately call check_video_status with this job_id.${AUTO}`,
      ),
    ],
  };
}


// ---------- animated scenes: background queue ----------------------------------
// LibreChat sends many animate_scene calls at the same time. Rendering them inside the calls made
// them wait for the single render slot and fail with "busy" after 90 s. Now each call checks its
// inputs, queues the render and returns the final link at once; the queue renders one scene after
// another in the background and assemble_short waits for the scenes it needs.
const pendingScenes = new Map(); // fileName -> { userId, done, finished, error }
let sceneChain = Promise.resolve();

function queueScene(userId, job) {
  const fileName = `${crypto.randomBytes(16).toString('hex')}.mp4`;
  const entry = { userId, finished: false, error: null };
  entry.done = sceneChain = sceneChain.then(async () => {
    const outFile = animate.tmpVideo();
    try {
      let mouthOpen = null;
      if (job.voiceFile) {
        try {
          mouthOpen = mouthOpenAt(await mouthCues(job.voiceFile), job.voiceStart || 0);
        } catch (err) {
          console.error('[lipsync]', err?.message || err); // the mouth then simply opens and closes in rhythm
        }
      }
      await acquire(60 * 60_000);
      try {
        await animate.renderScene({ ...job, outFile, mouthOpen });
      } finally {
        release();
      }
      saveMediaFile(outFile, 'mp4', fileName);
      logUsage({ kind: 'animate', userId, seconds: job.seconds, characters: job.characters.length });
    } catch (err) {
      entry.error = err?.message || String(err);
      consumeQuota(userId, 'anim', -1);
      if (!(err instanceof StudioError)) console.error('[animate_scene]', err);
    } finally {
      entry.finished = true;
      fs.rmSync(path.dirname(outFile), { recursive: true, force: true });
      setTimeout(() => pendingScenes.delete(fileName), 6 * 3600_000).unref();
    }
  });
  pendingScenes.set(fileName, entry);
  return fileName;
}

/** The queued scene a /media/ link points to (also when the model shortened the link). */
function pendingSceneFor(url, userId) {
  if (!config.publicBaseUrl || typeof url !== 'string') return null;
  const prefix = `${config.publicBaseUrl}/media/`;
  if (!url.startsWith(prefix)) return null;
  const name = url.slice(prefix.length).split(/[?#]/)[0];
  let e = pendingScenes.get(name);
  if (!e && /^[a-f0-9]{8,32}(\.mp4)?$/.test(name)) {
    const stem = name.replace(/\.mp4$/, '');
    const hits = [...pendingScenes.keys()].filter((k) => k.startsWith(stem));
    if (hits.length === 1) e = pendingScenes.get(hits[0]);
  }
  return e && e.userId === userId ? e : null;
}

/** Waits (up to maxMs) for the queued scenes among urls. Returns { waiting, errors }. */
async function waitForScenes(urls, userId, maxMs, signal) {
  const list = urls.map((u, i) => ({ i, e: pendingSceneFor(u, userId) })).filter((x) => x.e);
  const open = list.filter((x) => !x.e.finished);
  if (open.length) {
    await Promise.race([Promise.all(open.map((x) => x.e.done)), sleep(maxMs, signal)]);
  }
  return {
    waiting: list.filter((x) => !x.e.finished).length,
    errors: list.filter((x) => x.e.finished && x.e.error).map((x) => `Scene ${x.i + 1}: ${x.e.error}`),
  };
}

// ---------- MCP server ----------------------------------------------------------

function buildServer(userId) {
  const server = stoppable(new McpServer({ name: 'openrouter-media', version: '1.0.0' }), userId);

  // ----- image -----
  if (config.imageModels.length && config.limitImagesPerDay > 0) {
    server.registerTool(
      'generate_image',
      {
        title: 'Generate image',
        description:
          'Generate images from a text prompt via OpenRouter. Set show true when the user asked for the image itself; for scenes, backgrounds and characters of a video leave show out (nothing appears in the chat). ' +
          `Allowed models: ${config.imageModels.join(', ')} (default ${config.imageModels[0]}). ` +
          'Write the prompt in English for best results, describing subject, style, lighting and composition. ' +
          'For a series of scenes in ONE consistent style, repeat the same style words in every prompt, and pass the /media/ ' +
          'link of the first good image in reference_image_urls (with "same art style as the reference") when the model supports it.',
        inputSchema: {
          prompt: z.string().min(1).describe('Detailed description of the image'),
          model: z.string().optional().describe('One of the allowed image models; omit for default'),
          aspect_ratio: z.string().optional().describe('e.g. 1:1, 16:9, 9:16, 4:5'),
          resolution: z.string().optional().describe('e.g. 1K or 2K, only for models that support it'),
          n: z.number().int().min(1).max(10).optional().describe('Number of images (default 1)'),
          reference_image_urls: z
            .array(z.string().url())
            .max(8)
            .optional()
            .describe(
              'Image URLs to use as references (e.g. a /media/ link of an earlier image) to keep the same style or ' +
                'character across scenes, or to edit an image. Only some models accept references; see list_media_models.',
            ),
          show: z
            .boolean()
            .optional()
            .describe('true only when this file itself is what the user asked for. Leave it out (false) when it is a step of a video: then nothing is shown in the chat.'),
        },
      },
      async (args) => {
        const m = pickModel(args.model, config.imageModels, 'image');
        if (m.error) return fail(m.error);
        let modelNote = m.note;
        const n = Math.min(args.n ?? 1, config.maxImagesPerCall);
        const q = checkQuota(userId, 'image', n);
        if (!q.ok) return quotaError('image', q);
        const hold = await reserve(userId, config.estimateImageUsd * n);
        if (!hold.ok) return fail(hold.message);
        try {

        const body = { model: m.model, prompt: args.prompt, n, response_format: 'b64_json', user: userId };
        if (args.aspect_ratio) body.aspect_ratio = args.aspect_ratio;
        if (args.resolution) body.resolution = args.resolution;
        if (args.reference_image_urls?.length) {
          body.input_references = args.reference_image_urls.map((url) => ({ type: 'image_url', image_url: { url } }));
        }

        // with reference pictures: try models that take them first; if a model refuses them, try the
        // next enabled model, and as a last resort draw from the description alone
        const order = [m.model, ...config.imageModels.filter((x) => x !== m.model)];
        if (body.input_references) {
          const caps = await Promise.all(order.map((x) => imageModelTakesReferences(x)));
          const rank = (i) => (caps[i] === true ? 0 : caps[i] === null ? 1 : 2);
          order.splice(0, order.length, ...order.map((x, i) => [x, i]).sort((a, b) => rank(a[1]) - rank(b[1]) || a[1] - b[1]).map((x) => x[0]));
        }
        let json;
        let lastErr;
        for (const [i, model] of (body.input_references ? order : [m.model]).entries()) {
          try {
            json = await or.generateImages({ ...body, model });
            if (model !== m.model) modelNote += ` (${model} was used because it accepts reference pictures)`;
            m.model = model;
            break;
          } catch (err) {
            lastErr = err;
            if (!(err instanceof or.OpenRouterError) || err.status !== 400 || i === order.length - 1) break;
          }
        }
        if (!json && body.input_references && lastErr instanceof or.OpenRouterError && lastErr.status === 400) {
          const { input_references: _r, ...plain } = body;
          try {
            json = await or.generateImages({ ...plain, model: m.model });
            modelNote += ' (no enabled image model accepted the reference pictures, so this was drawn from the description only: repeat the full character description in every prompt)';
          } catch (err) {
            return orError(err);
          }
        }
        if (!json) return orError(lastErr);

        const items = Array.isArray(json?.data) ? json.data : [];
        const content = [];
        const links = [];
        let useMarker = false;
        for (const item of items) {
          let bytes;
          if (item.b64_json) bytes = Buffer.from(item.b64_json, 'base64');
          else if (item.url) bytes = await or.fetchBytes(item.url);
          else continue;
          const mediaType = item.media_type || 'image/png';
          const saved = saveMedia(bytes, mediaType);
          if (saved.url) links.push(saved.url);
          if (args.show || !saved.url) {
            const shown = await imageItem(bytes, mediaType, saved);
            useMarker = shown.marker;
            content.push(shown.item);
          } else {
            content.push(null);
          }
        }
        if (!content.length) {
          console.error('[generate_image] no image in response:', JSON.stringify(json).slice(0, 1500));
          return fail('OpenRouter returned no image for this request. Try a different prompt or model.');
        }

        const made = content.length;
        const visible = content.filter(Boolean);
        content.length = 0;
        content.push(...visible);
        consumeQuota(userId, 'image', made);
        const imgCost = typeof json?.usage?.cost === 'number' ? json.usage.cost : config.estimateImageUsd * made;
        const imgCharged = imgCost * config.costMarkup;
        addMediaSpend(userId, imgCharged);
        logUsage({ kind: 'image', userId, model: m.model, count: made, cost: json?.usage?.cost ?? null, charged: imgCharged });
        content.unshift(
          text(
            `Generated ${made} image(s) with ${m.model}${modelNote}.` +
              (visible.length ? imageShowText(useMarker, visible.length) : WORKING) +
              (links.length ? ` Full-resolution link(s), use these exact links (complete, with the extension) in other tools: ${links.join(' , ')}` : ''),
          ),
        );
        return { content };
        } finally {
          hold.release();
        }
      },
    );
  }

  // ----- video -----
  if (config.videoModels.length && config.limitVideosPerDay > 0) {
    server.registerTool(
      'generate_video',
      {
        title: 'Generate video',
        description:
          'Generate a short video from a text prompt via OpenRouter. Takes about 1-4 minutes. ' +
          `Allowed models: ${config.videoModels.join(', ')} (default ${config.videoModels[0]}). ` +
          `Max duration ${config.maxVideoSeconds}s, resolutions: ${config.allowedVideoResolutions.join(', ')}. ` +
          'If it is not finished within the wait time you get a job_id: then call check_video_status.',
        inputSchema: {
          prompt: z.string().min(1).describe('Scene description: subject, action, camera, style'),
          model: z.string().optional(),
          duration: z.number().int().min(1).optional().describe('Seconds; must be supported by the model'),
          resolution: z.string().optional().describe('e.g. 480p or 720p'),
          aspect_ratio: z.string().optional().describe('e.g. 16:9 or 9:16'),
          generate_audio: z.boolean().optional().describe('Generate sound, only for models that support it'),
          first_frame_image_url: z.string().url().optional().describe('Public https image to use as the first frame'),
          wait: z
            .boolean()
            .optional()
            .describe('Default true. false = start the job and return its job_id at once, so several scene clips render in parallel; then call check_video_status for each.'),
        },
      },
      async (args, extra) => {
        const m = pickModel(args.model, config.videoModels, 'video');
        if (m.error) return fail(m.error);
        if (args.duration && args.duration > config.maxVideoSeconds) {
          return fail(`Duration ${args.duration}s is above this server's limit of ${config.maxVideoSeconds}s.`);
        }
        if (args.resolution && !config.allowedVideoResolutions.includes(args.resolution)) {
          return fail(`Resolution ${args.resolution} is not allowed. Allowed: ${config.allowedVideoResolutions.join(', ')}`);
        }
        const q = checkQuota(userId, 'video', 1);
        if (!q.ok) return quotaError('video', q);

        let caps;
        try {
          caps = await videoCaps(m.model);
          // a first frame was given but this model cannot take one: use an enabled model that can
          if (args.first_frame_image_url && caps?.supported_frame_images && !caps.supported_frame_images.includes('first_frame')) {
            for (const alt of config.videoModels) {
              const c = await videoCaps(alt);
              if (c?.supported_frame_images?.includes('first_frame')) {
                m.note += ` (${alt} was used because ${m.model} cannot start from a picture)`;
                m.model = alt;
                caps = c;
                break;
              }
            }
          }
        } catch (err) {
          return orError(err);
        }
        const body = { model: m.model, prompt: args.prompt, user: userId };

        // resolution: requested one, or the first allowed resolution this model supports
        const modelRes = caps?.supported_resolutions;
        if (args.resolution) {
          if (modelRes && !modelRes.includes(args.resolution)) {
            return fail(`${m.model} does not support ${args.resolution}. Supported: ${modelRes.join(', ')}`);
          }
          body.resolution = args.resolution;
        } else if (modelRes) {
          const pick = config.allowedVideoResolutions.find((r) => modelRes.includes(r));
          if (!pick) {
            return fail(
              `${m.model} supports only ${modelRes.join(', ')}, none of which is allowed on this server (${config.allowedVideoResolutions.join(', ')}).`,
            );
          }
          body.resolution = pick;
        }

        // duration: requested one, or the longest supported duration within the server cap
        const modelDur = (caps?.supported_durations || []).filter((d) => d > 0);
        if (args.duration) {
          if (modelDur.length && !modelDur.includes(args.duration)) {
            return fail(`${m.model} supports durations ${modelDur.join(', ')}s, not ${args.duration}s.`);
          }
          body.duration = args.duration;
        } else if (modelDur.length) {
          const within = modelDur.filter((d) => d <= config.maxVideoSeconds);
          if (!within.length) {
            return fail(`${m.model}'s shortest video (${Math.min(...modelDur)}s) is above this server's ${config.maxVideoSeconds}s cap.`);
          }
          body.duration = Math.max(...within);
        }

        if (args.aspect_ratio) {
          const ar = caps?.supported_aspect_ratios;
          if (ar && !ar.includes(args.aspect_ratio)) {
            return fail(`${m.model} supports aspect ratios ${ar.join(', ')}, not ${args.aspect_ratio}.`);
          }
          body.aspect_ratio = args.aspect_ratio;
        }
        if (args.generate_audio !== undefined) {
          if (args.generate_audio && caps && caps.generate_audio === false) {
            return fail(`${m.model} cannot generate audio.`);
          }
          body.generate_audio = args.generate_audio;
        }
        if (args.first_frame_image_url) {
          const fi = caps?.supported_frame_images;
          if (fi && !fi.includes('first_frame')) return fail(`${m.model} does not accept a first-frame image.`);
          // video models accept only JPEG/PNG frames; some image models return WebP: convert our own files
          let frameUrl = args.first_frame_image_url;
          const own = localMediaPath(frameUrl);
          if (own && !/\.(png|jpe?g)$/i.test(own)) {
            try {
              const png = await sharp(own).png().toBuffer();
              frameUrl = saveMedia(png, 'image/png').url || frameUrl;
            } catch (err) {
              return fail(`Could not convert the first-frame image to PNG: ${err?.message || err}`);
            }
          }
          body.frame_images = [{ type: 'image_url', image_url: { url: frameUrl }, frame_type: 'first_frame' }];
        }

        // Hold the estimated cost; once the job exists it becomes a provisional charge that is
        // corrected to the real cost on completion (or refunded if the job fails).
        const estSeconds = body.duration ?? config.maxVideoSeconds;
        const hold = await reserve(userId, config.estimateVideoUsdPerSecond * estSeconds);
        if (!hold.ok) return fail(hold.message);

        let submitted;
        try {
          submitted = await or.submitVideo(body);
        } catch (err) {
          hold.release();
          return orError(err);
        }
        const jobId = submitted?.id;
        if (!jobId) {
          hold.release();
          return fail('OpenRouter did not return a job id.');
        }
        consumeQuota(userId, 'video', 1);
        const provisional = config.estimateVideoUsdPerSecond * estSeconds * config.costMarkup;
        addMediaSpend(userId, provisional);
        hold.release();
        rememberJob(jobId, { userId, model: m.model, charged: provisional });

        if (args.wait === false) {
          return {
            content: [
              text(
                `Video job started with ${m.model}${m.note} (job_id: ${jobId}). Start the other clips you need now, then call check_video_status ` +
                  `with each job_id to collect the finished videos.${AUTO}`,
              ),
            ],
          };
        }

        try {
          const job = await pollVideo(jobId, config.videoMaxWaitSeconds, extra?.signal);
          const out = await videoOutcome(jobId, job);
          if (m.note && Array.isArray(out?.content)) out.content.unshift(text(`Model note:${m.note}`));
          return out;
        } catch (err) {
          return orError(err);
        }
      },
    );

    server.registerTool(
      'check_video_status',
      {
        title: 'Check video status',
        description: 'Check a video started by generate_video. Returns the video when ready.',
        inputSchema: { job_id: z.string().min(1) },
      },
      async ({ job_id }, extra) => {
        const info = getJob(job_id);
        if (!info || info.userId !== userId) return fail('Unknown job_id for this user.');
        if (info.url) return videoReadyResult(job_id, info);
        try {
          const job = await pollVideo(job_id, 45, extra?.signal);
          return await videoOutcome(job_id, job);
        } catch (err) {
          return orError(err);
        }
      },
    );
  }

  // ----- speech -----
  if (config.ttsModels.length && config.limitTtsPerDay > 0) {
    server.registerTool(
      'generate_speech',
      {
        title: 'Text to speech',
        description:
          'Turn text into spoken audio (MP3) via OpenRouter and show an audio player. ' +
          `Allowed models: ${config.ttsModels.join(', ')} (default ${config.ttsModels[0]}, default voice ${config.defaultTtsVoice}). ` +
          'The default voice speaks every language (Azerbaijani, Turkish, Russian, English…) — just pass text in that language. ' +
          'Only pass voice with an exact ID from list_media_models kind=speech; never invent names like "tr-TR-female".',
        inputSchema: {
          text: z.string().min(1).describe('Text to speak'),
          model: z.string().optional(),
          voice: z.string().optional(),
          instructions: z.string().optional().describe('Tone/pacing guidance, only some models use it'),
          speed: z.number().min(0.25).max(4).optional().describe('Speaking speed. Not supported by ElevenLabs models (it is ignored there); usually leave it out.'),
          show: z
            .boolean()
            .optional()
            .describe('true only when this file itself is what the user asked for. Leave it out (false) when it is a step of a video: then nothing is shown in the chat.'),
        },
      },
      async (args) => {
        const m = pickModel(args.model, config.ttsModels, 'speech');
        if (m.error) return fail(m.error);
        if (PCM_ONLY_PREFIXES.some((p) => m.model.startsWith(p))) {
          return fail(`${m.model} only returns raw PCM audio, which this server does not support. Use another model.`);
        }
        if (args.text.length > config.maxTtsChars) {
          return fail(`Text is ${args.text.length} characters; the limit is ${config.maxTtsChars}.`);
        }
        const q = checkQuota(userId, 'tts', 1);
        if (!q.ok) return quotaError('speech', q);
        // OpenRouter returns no cost for speech, so the estimate is also what gets charged.
        const ttsCost = (args.text.length / 1000) * config.estimateTtsUsdPer1kChars;
        const hold = await reserve(userId, ttsCost);
        if (!hold.ok) return fail(hold.message);
        try {

        const voice = args.voice || (m.model === config.ttsModels[0] ? config.defaultTtsVoice : undefined);
        const body = { model: m.model, input: args.text, response_format: 'mp3' };
        if (voice) body.voice = voice;
        if (args.instructions) body.instructions = args.instructions;
        if (args.speed) body.speed = args.speed;

        let audio;
        let voiceNote = m.note || '';
        // Fix what the model rejects and retry: unsupported options (speed, instructions) are
        // dropped, an unknown voice is replaced with one the model really has.
        let req = { ...body };
        for (let attempt = 0; ; attempt++) {
          try {
            audio = await or.synthesizeSpeech(req);
            break;
          } catch (err) {
            const msg = String(err?.message || '');
            if (err?.status !== 400 || attempt >= 3) return orError(err);
            const unsupported = ['speed', 'instructions'].find(
              (k) => req[k] !== undefined && new RegExp(`\\b${k}\\b[^.]*not supported|not support[^.]*\\b${k}\\b`, 'i').test(msg),
            );
            if (unsupported) {
              delete req[unsupported];
              voiceNote += ` (${unsupported} is not supported by this voice model, so it was left out)`;
              continue;
            }
            if (/voice/i.test(msg)) {
              const valid = await validVoice(m.model, req.voice);
              if (!valid || valid === req.voice) return orError(err);
              if (args.voice) voiceNote += ` (voice "${args.voice}" does not exist for this model, so "${valid}" was used; it speaks every language)`;
              req = { ...req, voice: valid };
              continue;
            }
            return orError(err);
          }
        }
        const mimeType = audio.contentType.split(';')[0];
        const saved = saveMedia(audio.bytes, mimeType);
        if (!saved.url) return fail('PUBLIC_BASE_URL is not configured, so the audio cannot be shown.');
        consumeQuota(userId, 'tts', 1);
        const ttsCharged = ttsCost * config.costMarkup;
        addMediaSpend(userId, ttsCharged);
        logUsage({ kind: 'tts', userId, model: m.model, chars: args.text.length, generationId: audio.generationId, charged: ttsCharged });

        if (!args.show) {
          return { content: [text(`Voiceover ready${voiceNote}. Use this exact link as voiceover_url: ${saved.url}.${WORKING}`)] };
        }
        return {
          content: [
            text(
              `Audio is ready${voiceNote}. Show the player by placing the UI Resource Marker given below in your reply, ` +
                `and give the direct download link: ${saved.url}`,
            ),
            playerResource('audio', saved.fileName.split('.')[0], saved.url, mimeType),
          ],
        };
        } finally {
          hold.release();
        }
      },
    );
  }

  // ----- the user's own files -----
  if (config.limitImportsPerDay > 0) {
    server.registerTool(
      'import_media',
      {
        title: "Import the user's own file",
        description:
          "Bring the user's OWN image, audio (e.g. their own voice recording or music) or video into the studio from a link, " +
          'so it can be used in assemble_short, assemble_long, make_thumbnail or social_publish. ' +
          'Accepts direct https links, Google Drive share links ("Anyone with the link") and Dropbox links; files attached ' +
          `in the chat cannot be read, so ask the user for a link. Max ${config.maxImportMb} MB. ` +
          'YouTube/TikTok/Instagram page links are not supported. The user must own the file or have the right to use it. Free.',
        inputSchema: { url: z.string().url().describe('Link to the file') },
      },
      async ({ url }) => {
        if (userId === 'anonymous') return fail('Importing needs a signed-in user. Ask the user to sign in again.');
        const q = checkQuota(userId, 'import', 1);
        if (!q.ok) return quotaError('import', q);
        let r;
        try {
          r = await importMedia(url);
        } catch (err) {
          if (err instanceof clips.SourceError || err instanceof StudioError) return fail(err.message);
          console.error('[import_media]', err);
          return fail(`Could not import the file: ${err?.message || err}`);
        }
        consumeQuota(userId, 'import', 1);
        logUsage({ kind: 'import', userId, mediaKind: r.kind, seconds: r.seconds });
        if (!r.url) return fail('PUBLIC_BASE_URL is not configured, so the file cannot be used.');
        const size = r.width ? `, ${r.width}x${r.height}` : '';
        const len = r.seconds ? `, ${r.seconds.toFixed(1)}s` : '';
        const content = [text(`Imported the user's ${r.kind}${size}${len}. Use this exact link in other tools: ${r.url}`)];
        if (r.kind === 'image') {
          const bytes = fs.readFileSync(localMediaPath(r.url));
          const shown = await imageItem(bytes, r.fileName.endsWith('.png') ? 'image/png' : 'image/jpeg', r);
          content.push(shown.item);
          content[0].text += imageShowText(shown.marker);
        } else {
          content[0].text += ' Show it by placing the UI Resource Marker given below in your reply.';
          content.push(playerResource(r.kind, r.fileName.split('.')[0], r.url, r.kind === 'video' ? 'video/mp4' : 'audio/mpeg'));
        }
        return { content };
      },
    );
  }

  // ----- music -----
  if (config.musicModels.length && config.limitMusicPerDay > 0) {
    server.registerTool(
      'generate_music',
      {
        title: 'Generate music',
        description:
          'Create original music (MP3) from a description: background music for videos, jingles, or full songs with vocals. ' +
          `length "clip" = about 30 s (${config.musicModels[0]})` +
          (config.musicModels[1] ? `, "song" = a full-length song (${config.musicModels[1]})` : '') +
          '. Describe genre, mood, instruments and tempo in English; for vocals give the lyrics (any language). ' +
          'Never ask for a named artist, band or copyrighted song. The result can be used as music_url in assemble_short, ' +
          'assemble_long or cut_clips (it loops and ducks under the voice).',
        inputSchema: {
          prompt: z.string().min(3).max(1500).describe('Genre, mood, instruments, tempo, e.g. "calm lo-fi piano, soft rain, 80 bpm"'),
          length: z.enum(['clip', 'song']).optional().describe('clip = ~30 s (default, cheaper), song = full length'),
          instrumental: z.boolean().optional().describe('No vocals (default true unless lyrics are given)'),
          lyrics: z.string().max(3000).optional().describe('Song lyrics for vocals'),
          show: z
            .boolean()
            .optional()
            .describe('true only when this file itself is what the user asked for. Leave it out (false) when it is a step of a video: then nothing is shown in the chat.'),
        },
      },
      async (args) => {
        const model = args.length === 'song' && config.musicModels[1] ? config.musicModels[1] : config.musicModels[0];
        const q = checkQuota(userId, 'music', 1);
        if (!q.ok) return quotaError('music', q);
        const hold = await reserve(userId, config.estimateMusicUsd);
        if (!hold.ok) return fail(hold.message);
        try {
          const instrumental = args.instrumental ?? !args.lyrics;
          let prompt = args.prompt.trim();
          if (instrumental) prompt += '\nInstrumental only, no vocals.';
          else if (args.lyrics) prompt += `\nLyrics:\n${args.lyrics.trim()}`;
          let r;
          try {
            r = await or.generateMusic({ model, prompt });
          } catch (err) {
            return orError(err);
          }
          if (r.bytes.length < 1000) return fail('The music model returned no audio. Try a different description.');
          let bytes = r.bytes;
          const isMp3 = (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
          if (!isMp3) {
            try {
              bytes = await toMp3(bytes, r.format);
            } catch (err) {
              console.error('[generate_music convert]', err?.message || err);
              return fail('The music came back in a format this server could not convert.');
            }
          }
          const saved = saveMedia(bytes, 'audio/mpeg');
          if (!saved.url) return fail('PUBLIC_BASE_URL is not configured, so the audio cannot be shown.');
          consumeQuota(userId, 'music', 1);
          const cost = typeof r.cost === 'number' && r.cost > 0 ? r.cost : config.estimateMusicUsd;
          const charged = cost * config.costMarkup;
          addMediaSpend(userId, charged);
          logUsage({ kind: 'music', userId, model, cost: r.cost, charged });
          if (!args.show) {
            return { content: [text(`Music ready. Use this exact link as music_url: ${saved.url}.${WORKING}`)] };
          }
          return {
            content: [
              text(
                'Music is ready. Show the player by placing the UI Resource Marker given below in your reply, and give the ' +
                  `download link. To use it under a video pass this exact link as music_url: ${saved.url}`,
              ),
              playerResource('audio', saved.fileName.split('.')[0], saved.url, 'audio/mpeg'),
            ],
          };
        } finally {
          hold.release();
        }
      },
    );
  }

  // ----- Creator Studio: assemble a vertical short -----
  if (config.limitShortsPerDay > 0) {
    server.registerTool(
      'assemble_short',
      {
        title: 'Assemble short video',
        description:
          'Combine scenes (images and/or video clips made earlier with generate_image / generate_video) plus an optional ' +
          'voiceover (from generate_speech) into ONE vertical 1080x1920 MP4 for YouTube Shorts, TikTok and Reels. ' +
          'Still images get a slow zoom/pan (motion). With a voiceover, captions are word-by-word in sync with the speech ' +
          '(active word highlighted); without one, each scene shows its caption. Optional background music ducks under the voice. ' +
          'Use the full-size /media/ links those tools returned. If the voiceover is longer than the scenes, the last scene is ' +
          `held until the speech ends. Max ${config.maxShortSeconds}s. Cost: free, plus a tiny speech-recognition fee for word captions.` +
          (listMusic().length ? ` Music tracks: ${listMusic().map((t) => t.name).join(', ')} (or a mood prefix, e.g. "calm").` : ''),
        inputSchema: {
          scenes: z
            .array(
              z.object({
                media_url: z.string().url().describe('A /media/ link returned by generate_image or generate_video'),
                seconds: z.number().min(1).max(20).describe('How long this scene is shown'),
                caption: z.string().max(160).optional().describe('On-screen text for this scene (short, punchy)'),
              }),
            )
            .min(1)
            .max(15),
          voiceover_url: z.string().url().optional().describe('The /media/ mp3 link returned by generate_speech'),
          caption_style: z
            .enum(['words', 'scene', 'none'])
            .optional()
            .describe('words = synced word-by-word from the voiceover (default when there is a voiceover); scene = each scene caption; none'),
          title: z.string().max(60).optional().describe('Optional hook text pinned at the top, e.g. "3 facts nobody tells you"'),
          motion: z.boolean().optional().describe('Animate still images with zoom/pan (default true)'),
          music: z.string().max(60).optional().describe('Background music track name or mood prefix (see description); omit for none'),
          music_url: z.string().url().optional().describe('Or: a /media/ mp3 link from generate_music to use as background music'),
          language: z.string().max(5).optional().describe('ISO code of the voiceover language (e.g. en, tr, es) for better word captions'),
        },
      },
      async (args, ctx) => {
        const q = checkQuota(userId, 'short', 1);
        if (!q.ok) return quotaError('short video', q);
        const pend = await waitForScenes(args.scenes.map((s) => s.media_url), userId, 170_000, ctx?.signal);
        if (pend.errors.length) {
          return fail(`Some animated scenes failed: ${pend.errors.join('; ')}. Call animate_scene again for those scenes, then assemble_short with the new links.`);
        }
        if (pend.waiting) {
          return {
            content: [
              text(
                `${pend.waiting} animated scene(s) are still rendering. Tell the user in one line that the video is almost ready, ` +
                  `then call assemble_short again with exactly the same arguments.${AUTO}`,
              ),
            ],
          };
        }
        const scenes = [];
        for (const [i, s] of args.scenes.entries()) {
          const file = localMediaPath(s.media_url);
          const kind = file && kindOf(file);
          if (!file || (kind !== 'image' && kind !== 'video')) {
            return fail(`Scene ${i + 1}: no file found for ${s.media_url} (the link is mistyped or not from this server). Copy that scene's link again EXACTLY from the tool reply that created it (or create it again), then call assemble_short again. For story scenes use the links returned by animate_scenes.`);
          }
          if (kind === 'image' && (await animate.isGreenScreen(file))) {
            return fail(
              `Scene ${i + 1} is a character on a green screen, not a scene. Never put character images into assemble_short: ` +
                'call animate_scene with a background image and this character, then use the animate_scene mp4 link here.',
            );
          }
          scenes.push({ file, kind, seconds: s.seconds, caption: s.caption });
        }
        let voiceFile;
        if (args.voiceover_url) {
          voiceFile = localMediaPath(args.voiceover_url);
          if (!voiceFile || kindOf(voiceFile) !== 'audio') {
            return fail('voiceover_url must be an audio link created by generate_speech (…/media/….mp3).');
          }
        }
        let musicFile;
        if (args.music_url) {
          musicFile = localMediaPath(args.music_url);
          if (!musicFile || kindOf(musicFile) !== 'audio') return fail('music_url must be an audio link created by generate_music (…/media/….mp3).');
        } else if (args.music) {
          // an unknown or missing track never stops the video: fall back to any track, or no music
          const t = pickMusic(args.music) || listMusic()[0];
          if (t) musicFile = t.file;
        }
        const style = args.caption_style ?? (voiceFile ? 'words' : 'scene');
        if (style === 'none') scenes.forEach((s) => delete s.caption);
        let words;
        let sttNote = '';
        if (style === 'words' && voiceFile) {
          try {
            const r = await transcribeVoice(voiceFile, args.language);
            words = r.words;
            const charged = r.cost * config.costMarkup;
            if (charged > 0) addMediaSpend(userId, charged);
            logUsage({ kind: 'stt', userId, model: config.sttModel, cost: r.cost, charged });
            if (!words.length) sttNote = ' (No words were recognised in the voiceover, so scene captions were used instead.)';
          } catch (err) {
            console.error('[assemble_short stt]', err?.message || err);
            sttNote = ' (Word captions were unavailable, so scene captions were used instead.)';
          }
        }
        let out;
        try {
          out = await renderShort({ scenes, voiceFile, words, musicFile, motion: args.motion ?? true, title: args.title });
        } catch (err) {
          if (err instanceof StudioError) return fail(err.message);
          console.error('[assemble_short]', err);
          return fail(`Could not build the video: ${err?.message || err}`);
        }
        const saved = saveMedia(out.bytes, 'video/mp4');
        if (!saved.url) return fail('PUBLIC_BASE_URL is not configured, so the video cannot be shown.');
        consumeQuota(userId, 'short', 1);
        logUsage({ kind: 'short', userId, seconds: out.seconds, scenes: scenes.length });
        return {
          content: [
            text(
              `Short video ready (${out.seconds.toFixed(1)}s, 1080x1920)${sttNote}. Show it by placing the UI Resource Marker given below ` +
                `in your reply, and give the download link. Use this exact link as video_url when publishing: ${saved.url}`,
            ),
            playerResource('video', saved.fileName.split('.')[0], saved.url, 'video/mp4'),
          ],
        };
      },
    );
  }

  // ----- Creator Studio: long horizontal video (YouTube) -----
  if (config.limitLongVideosPerDay > 0) {
    const longReply = (job) => {
      if (!job) return fail('Unknown job_id. Start again with assemble_long.');
      if (job.status === 'failed') return fail(`Building the long video failed: ${job.error}`);
      if (job.status !== 'ready') {
        const etaMin = Math.max(1, Math.round((job.seconds * 0.9) / 60));
        return {
          content: [
            text(
              `The long video is still being built (status: ${job.status}, ${job.progress}; job_id: ${job.id}; ` +
                `${(job.seconds / 60).toFixed(1)} min of video usually takes about ${etaMin} min to render). Tell the user it is in ` +
                'progress and roughly how long it takes, then immediately call get_long_video with this job_id (each call waits a few minutes).' + AUTO,
            ),
          ],
        };
      }
      if (!job.url) return fail('PUBLIC_BASE_URL is not configured, so the video cannot be shown.');
      return {
        content: [
          text(
            `Long video ready (${(job.seconds / 60).toFixed(1)} min, 1920x1080). Show it by placing the UI Resource Marker given below ` +
              `in your reply, and give the download link. Use this exact link as video_url when publishing: ${job.url}`,
          ),
          playerResource('video', job.fileName.split('.')[0], job.url, 'video/mp4'),
        ],
      };
    };

    server.registerTool(
      'assemble_long',
      {
        title: 'Assemble long horizontal video',
        description:
          'Build ONE horizontal 1920x1080 MP4 for YouTube (explainer / story / history-channel style, up to ' +
          `${config.maxLongMinutes} min) from SECTIONS. Each section = one voiceover from generate_speech (one paragraph ` +
          'or chapter of the script, 20-120 s) + the images/clips shown in order while it plays (each picture gets an equal ' +
          'share of that voice, best 4-10 s per picture). Pictures should be 16:9 (other shapes are placed over a blurred copy). ' +
          'Still images get a slow zoom/pan; readable subtitles are added from the voice; an optional chapter heading shows ' +
          'at the start of a section and an optional title on the opening seconds. Rendering runs in the background and ' +
          'takes roughly as long as the video itself: this call waits a few minutes, then returns a job_id for get_long_video. ' +
          'Cost: free, plus a tiny speech-recognition fee for subtitles.' +
          (listMusic().length ? ` Music tracks: ${listMusic().map((t) => t.name).join(', ')} (or a mood prefix, e.g. "calm").` : ''),
        inputSchema: {
          sections: z
            .array(
              z.object({
                voiceover_url: z.string().url().describe('The /media/ mp3 link from generate_speech for this part of the script'),
                media_urls: z
                  .array(z.string().url())
                  .min(1)
                  .max(30)
                  .describe('/media/ links of the images or clips for this section, in order'),
                heading: z.string().max(60).optional().describe('Optional chapter heading shown briefly at the start of the section'),
              }),
            )
            .min(1)
            .max(40),
          title: z.string().max(70).optional().describe('Optional big title shown over the first seconds of the video'),
          subtitles: z.boolean().optional().describe('Burn readable subtitles from the voiceover (default true)'),
          language: z.string().max(5).optional().describe('ISO code of the voiceover language (e.g. az, en, tr) for better subtitles'),
          motion: z.boolean().optional().describe('Slow zoom/pan on still images (default true)'),
          music: z.string().max(60).optional().describe('Background music track name or mood prefix (see description); omit for none'),
          music_url: z.string().url().optional().describe('Or: a /media/ mp3 link from generate_music to use as background music'),
        },
      },
      async (args) => {
        if (userId === 'anonymous') return fail('Long videos need a signed-in user. Ask the user to sign in again.');
        const q = checkQuota(userId, 'long', 1);
        if (!q.ok) return quotaError('long video', q);
        const busy = longform.activeLongFor(userId);
        if (busy) {
          return fail(`A long video for this user is already being built (job_id: ${busy}). Wait for it with get_long_video before starting another.`);
        }
        const sections = [];
        for (const [i, sec] of args.sections.entries()) {
          const voiceFile = localMediaPath(sec.voiceover_url);
          if (!voiceFile || kindOf(voiceFile) !== 'audio') {
            return fail(`Section ${i + 1}: voiceover_url must be an audio link created by generate_speech (…/media/….mp3).`);
          }
          const items = [];
          for (const u of sec.media_urls) {
            const file = localMediaPath(u);
            const kind = file && kindOf(file);
            if (!file || (kind !== 'image' && kind !== 'video')) {
              return fail(`Section ${i + 1}: no file found for ${u} (the link is mistyped or not from this server). Copy it again EXACTLY from the tool reply that created it, then call assemble_long again.`);
            }
            items.push({ file, kind });
          }
          sections.push({ voiceFile, items, heading: sec.heading });
        }
        let musicFile;
        if (args.music_url) {
          musicFile = localMediaPath(args.music_url);
          if (!musicFile || kindOf(musicFile) !== 'audio') return fail('music_url must be an audio link created by generate_music (…/media/….mp3).');
        } else if (args.music) {
          // an unknown or missing track never stops the video: fall back to any track, or no music
          const t = pickMusic(args.music) || listMusic()[0];
          if (t) musicFile = t.file;
        }
        let plan;
        try {
          plan = await longform.planLong(sections);
        } catch (err) {
          if (err instanceof StudioError) return fail(err.message);
          return fail(`Could not read the voiceover files: ${err?.message || err}`);
        }
        consumeQuota(userId, 'long', 1);
        const id = longform.startLong({
          userId,
          plan,
          motion: args.motion ?? true,
          subtitles: args.subtitles ?? true,
          language: args.language,
          musicFile,
          title: args.title,
          hooks: {
            onStt(cost) {
              const charged = cost * config.costMarkup;
              if (charged > 0) addMediaSpend(userId, charged);
              logUsage({ kind: 'stt', userId, model: config.sttModel, cost, charged });
            },
            done(job) {
              logUsage({ kind: 'long', userId, jobId: job.id, seconds: job.seconds, sections: plan.sections.length });
            },
            fail() {
              consumeQuota(userId, 'long', -1); // a failed render does not count against the daily limit
            },
          },
        });
        return longReply(await longform.waitLong(id, config.longWaitSeconds));
      },
    );

    server.registerTool(
      'get_long_video',
      {
        title: 'Get long video',
        description: 'Check a video started with assemble_long. Waits a few minutes if it is still rendering, then returns the video.',
        inputSchema: { job_id: z.string().describe('job_id returned by assemble_long') },
      },
      async ({ job_id }) => {
        const job = longform.readLong(job_id);
        if (!job || job.userId !== userId) return fail('Unknown job_id. Start again with assemble_long.');
        return longReply(await longform.waitLong(job_id, config.longWaitSeconds));
      },
    );
  }

  // ----- Creator Studio: YouTube thumbnail -----
  if (config.limitThumbnailsPerDay > 0) {
    server.registerTool(
      'make_thumbnail',
      {
        title: 'Make YouTube thumbnail',
        description:
          'Turn an image made with generate_image into a 1280x720 YouTube thumbnail (JPEG under 2 MB) with big, bold, outlined ' +
          'text and a dark gradient behind it. Keep the text very short (2-6 words); wrap a word in *asterisks* to colour it ' +
          'with the accent colour, e.g. "How *Rome* Fell". Generate the background first with aspect_ratio 16:9, leaving empty ' +
          'space on the side where the text goes. Free. The user sets it as the thumbnail in YouTube Studio.',
        inputSchema: {
          image_url: z.string().url().describe('/media/ link of the background image from generate_image'),
          text: z.string().min(1).max(60).describe('Thumbnail text, 2-6 words; *word* = accent colour'),
          position: z.enum(['left', 'right', 'center', 'top', 'bottom']).optional().describe('Where the text goes (default left)'),
          color: z.enum(Object.keys(longform.THUMB_COLORS)).optional().describe('Accent colour for *words* (default yellow)'),
          uppercase: z.boolean().optional().describe('Write the text in capitals (default true)'),
        },
      },
      async (args) => {
        const q = checkQuota(userId, 'thumb', 1);
        if (!q.ok) return quotaError('thumbnail', q);
        const file = localMediaPath(args.image_url);
        if (!file || kindOf(file) !== 'image') return fail('image_url must be an image link created by generate_image (…/media/…).');
        let bytes;
        try {
          bytes = await longform.renderThumbnail({
            file,
            text: args.text,
            position: args.position,
            color: args.color,
            uppercase: args.uppercase ?? true,
          });
        } catch (err) {
          console.error('[make_thumbnail]', err);
          return fail(`Could not make the thumbnail: ${err?.message || err}`);
        }
        const saved = saveMedia(bytes, 'image/jpeg');
        consumeQuota(userId, 'thumb', 1);
        logUsage({ kind: 'thumbnail', userId });
        const shown = await imageItem(bytes, 'image/jpeg', saved);
        return {
          content: [
            text('Thumbnail ready (1280x720).' + imageShowText(shown.marker) + (saved.url ? ` Download link: ${saved.url}` : '')),
            shown.item,
          ],
        };
      },
    );
  }

  // ----- Creator Studio: free stock video (Pexels) -----
  if (config.pexelsApiKey && config.limitStockPerDay > 0) {
    server.registerTool(
      'find_stock_video',
      {
        title: 'Find a free stock video',
        description:
          'Find a REAL free stock video clip (Pexels) for a scene: nature, cities, people working, sports, food, technology… ' +
          'Use it instead of generate_image when real footage fits the scene better (real places and actions look alive and ' +
          'cost nothing). Returns a /media/ mp4 link (no sound) to use as a scene in assemble_short or assemble_long. ' +
          'Search in simple English (2-4 words, e.g. "farmer plowing field"). If the clip does not fit, call again with ' +
          'skip 1, 2… for the next result. Free.',
        inputSchema: {
          query: z.string().min(2).max(80).describe('2-4 simple English words describing the shot'),
          orientation: z.enum(['portrait', 'landscape']).optional().describe('portrait for Shorts/TikTok/Reels (default), landscape for long YouTube videos'),
          min_seconds: z.number().min(1).max(30).optional().describe('Shortest clip length you need (default 4)'),
          skip: z.number().int().min(0).max(10).optional().describe('0 = best match, 1 = next one, …'),
        },
      },
      async (args) => {
        const q = checkQuota(userId, 'stock', 1);
        if (!q.ok) return quotaError('stock video', q);
        if (!config.publicBaseUrl) return fail('PUBLIC_BASE_URL is not configured, so the video cannot be used.');
        let r;
        try {
          r = await findStockVideo({ query: args.query, orientation: args.orientation, minSeconds: args.min_seconds ?? 4, skip: args.skip ?? 0 });
        } catch (err) {
          if (err instanceof StockError) return fail(err.message);
          console.error('[find_stock_video]', err);
          return fail(`Could not get a stock video: ${err?.message || err}`);
        }
        consumeQuota(userId, 'stock', 1);
        logUsage({ kind: 'stock', userId, query: args.query, seconds: r.seconds });
        return {
          content: [
            text(
              `Stock clip ready (${r.seconds.toFixed(1)}s, ${r.width}x${r.height}, no sound). Use this exact link as a scene: ${r.url} .${WORKING}`,
            ),
          ],
        };
      },
    );
  }

  const animateSceneSchema = {
      background_url: z.string().url().describe('/media/ link of the background image (9:16, no characters)'),
      seconds: z.number().min(1).max(10).describe('Scene length in seconds (match the voiceover words of this beat)'),
      camera: z.enum(animate.CAMERAS).optional().describe('Camera move (default push_in)'),
      impact_at: z
        .array(z.number().min(0).max(10))
        .max(4)
        .optional()
        .describe('Seconds where a hit / crash happens: the camera shakes'),
      voiceover_url: z
        .string()
        .url()
        .optional()
        .describe('Lip sync: the generate_speech link. A character with motion "talk" and a talk_image_url then opens its mouth exactly on the spoken syllables.'),
      voice_start: z.number().min(0).optional().describe('Seconds into that voiceover where this scene starts (sum of the earlier scenes)'),
      characters: z
        .array(
          z.object({
            image_url: z.string().url().describe('/media/ link of the character on a green background'),
            motion: z.enum(animate.MOTIONS).describe('What the character does'),
            position: z.enum(['left', 'center', 'right']).optional().describe('Where it stands / arrives (default center)'),
            height: z.number().min(0.15).max(0.85).optional().describe('Height as a fraction of the frame (default 0.42; far away ~0.25, close-up ~0.7)'),
            start: z.number().min(0).max(9).optional().describe('Seconds before it appears (default 0)'),
            flip: z.boolean().optional().describe('Mirror it, e.g. to face the direction it walks'),
            step_image_urls: z
              .array(z.string().url())
              .max(3)
              .optional()
              .describe('Optional: 2 extra drawings of the SAME character mid-step (left leg forward, right leg forward), same green background. Walking/running then flips between them like a real cartoon. Without them the legs still swing.'),
            // --- rig service ---
            ...(config.rigServiceUrl
              ? {
                  rig: z
                    .enum(animate.RIG_MOTIONS)
                    .optional()
                    .describe('Skeleton animation: arms, legs and body really bend (walk, wave, jump, dab, jumping_jacks, dance). Needs a FRONT-facing full-body character with arms a little away from the body and legs apart. Combine with motion for moving across the screen (e.g. rig walk + walk_in_from_left).'),
                }
              : {}),
            talk_image_url: z
              .string()
              .url()
              .optional()
              .describe('Optional: the SAME character with the mouth open; with motion "talk" the mouth then opens and closes.'),
          }),
        )
        .max(3)
        .optional(),
  };
  async function queueAnimatedScene(args) {
    const q = checkQuota(userId, 'anim', 1);
    if (!q.ok) return quotaError('animated scene', q);
    const backgroundFile = localMediaPath(args.background_url);
    if (!backgroundFile || kindOf(backgroundFile) !== 'image') {
      return fail('background_url must be an image link created by generate_image (…/media/…).');
    }
    const characters = [];
    for (const c of args.characters ?? []) {
      const file = localMediaPath(c.image_url);
      if (!file || kindOf(file) !== 'image') return fail('Each character image_url must be an image link created by generate_image (…/media/…).');
      const stepFiles = [];
      for (const u of c.step_image_urls ?? []) {
        const f = localMediaPath(u);
        if (!f || kindOf(f) !== 'image') return fail('Each step_image_urls entry must be an image link created by generate_image (…/media/…).');
        stepFiles.push(f);
      }
      let talkFile;
      if (c.talk_image_url) {
        talkFile = localMediaPath(c.talk_image_url);
        if (!talkFile || kindOf(talkFile) !== 'image') return fail('talk_image_url must be an image link created by generate_image (…/media/…).');
      }
      characters.push({ ...c, file, stepFiles, talkFile });
    }
    // check every character now so a bad picture is reported at once, not at assembly time
    for (const c of characters) {
      try {
        for (const f of [c.file, ...c.stepFiles, ...(c.talkFile ? [c.talkFile] : [])]) await animate.keyCharacter(f);
      } catch (err) {
        if (err instanceof StudioError) return fail(err.message);
        return fail(`Could not read a character image: ${err?.message || err}`);
      }
    }
    if (!config.publicBaseUrl) return fail('PUBLIC_BASE_URL is not configured, so the video cannot be used.');
    let voiceFile;
    if (args.voiceover_url) {
      voiceFile = localMediaPath(args.voiceover_url);
      if (!voiceFile || kindOf(voiceFile) !== 'audio') return fail('voiceover_url must be the audio link from generate_speech (…/media/….mp3).');
    }
    consumeQuota(userId, 'anim', 1);
    const fileName = queueScene(userId, {
      backgroundFile,
      characters,
      seconds: args.seconds,
      camera: args.camera ?? 'push_in',
      impactAt: args.impact_at ?? [],
      voiceFile,
      voiceStart: args.voice_start ?? 0,
    });
    return {
      content: [
        text(
          `Scene queued (${args.seconds}s, 1080x1920, no sound); it renders in the background. Use this exact link as this ` +
            `scene in assemble_short (it waits for the scene to finish): ${config.publicBaseUrl}/media/${fileName} . ` +
            'Queue all the other scenes now, then call assemble_short.',
        ),
      ],
    };
  }

  // ----- Creator Studio: animated story, produced end to end by code -----
  if (config.limitStoriesPerDay > 0 && config.limitAnimationsPerDay > 0 && config.imageModels.length && config.ttsModels.length) {
    const storyReply = (job) => {
      if (!job) return fail('Unknown job_id. Start again with make_story_video.');
      const stageI = story.STAGES.indexOf(job.stage);
      const done = job.progress.slice(-3).join(' · ');
      const checks = job.checks.length ? `\nChecks: ${job.checks.join(' | ')}` : '';
      if (job.status === 'running') {
        return {
          content: [
            text(
              `Still working on "${job.title}": step ${stageI + 1}/${story.STAGES.length} (${job.stage}). ${done}${checks}\n` +
                `Tell the user in one short line, then call get_story_video with job_id ${job.id} again right away.${AUTO}`,
            ),
          ],
        };
      }
      if (job.status === 'failed') {
        return fail(`The video could not be finished: ${job.error}${checks}\nTell the user plainly what went wrong. Do not retry unless they ask.`);
      }
      const r = job.result;
      return {
        content: [
          text(
            `Video ready: "${job.title}" (${r.seconds.toFixed(1)}s, 1080x1920). Show it by placing the UI Resource Marker given below in ` +
              `your reply and give the download link. Use this exact link as video_url when publishing: ${r.url}${checks}`,
          ),
          playerResource('video', r.url.split('/').pop().split('.')[0], r.url, 'video/mp4'),
        ],
      };
    };

    const id = z.string().min(1).max(20).regex(/^[A-Za-z0-9_-]+$/, 'letters, digits, - or _');
    server.registerTool(
      'make_story_video',
      {
        title: 'Make an animated story video (all steps)',
        description:
          'Makes a complete 9:16 animated cartoon story (characters, voice, music, animation, captions) from YOUR story plan. ' +
          'This is the ONLY tool you need for an animated story: do not call generate_image, generate_speech, animate_scene or ' +
          'assemble_short yourself. You write the creative plan; the server draws, records, animates, checks every step and ' +
          'retries by itself. One line = one scene (one short sentence of narration or dialogue). Returns a job_id: then call ' +
          'get_story_video until the video is ready.',
        inputSchema: {
          title: z.string().min(1).max(80).describe('Short title shown at the start'),
          language: z.string().min(2).max(10).optional().describe('Language code of the lines, e.g. az, tr, en (for captions)'),
          style: z
            .string()
            .max(300)
            .optional()
            .describe('Visual style words for every picture (leave out for a colourful 2D cartoon storybook style)'),
          characters: z
            .array(
              z.object({
                id,
                name: z.string().min(1).max(40),
                look: z
                  .string()
                  .min(15)
                  .max(400)
                  .describe('Full visual description: age, body, face, hair, every piece of clothing with colours. No green clothes.'),
              }),
            )
            .min(1)
            .max(3),
          places: z
            .array(z.object({ id, look: z.string().min(10).max(300).describe('What the place looks like (no people in it)') }))
            .min(1)
            .max(4),
          lines: z
            .array(
              z.object({
                text: z.string().min(2).max(220).describe('The sentence spoken in this scene (narration or a character speaking)'),
                place: id.describe('id of the place'),
                actor: id.optional().describe('id of the character who acts in this scene'),
                action: z.enum(animate.MOTIONS).optional().describe('What the actor does'),
                speaker: id.optional().describe('id of the character who SAYS this line (leave out for the narrator)'),
                with: z.array(id).max(2).optional().describe('Other characters standing in the scene'),
                camera: z.enum(animate.CAMERAS).optional().describe('Leave out to let the server choose'),
              }),
            )
            .min(3)
            .max(14),
          music: z.string().max(120).optional().describe('Music mood, e.g. "playful folk", or "none"'),
          voice: z.string().max(60).optional().describe('Voice id from list_media_models (leave out for the default voice)'),
          voice_style: z.string().max(200).optional().describe('How to read, e.g. "calm, warm storyteller"'),
        },
      },
      async (args) => {
        const bad = story.checkPlan(args, { motions: animate.MOTIONS, cameras: animate.CAMERAS });
        if (bad) return fail(bad);
        const q = checkQuota(userId, 'story', 1);
        if (!q.ok) return quotaError('story video', q);
        const busy = story.activeStoryFor(userId);
        if (busy) return fail(`A story video is already being made (job_id ${busy.id}). Call get_story_video with that job_id.`);
        const hold = await reserve(userId, story.estimateCost(args));
        if (!hold.ok) return fail(hold.message);
        hold.release(); // each step is charged by its own tool; this only checks the credit up front
        consumeQuota(userId, 'story', 1);
        const tools = {
          musicLibrary: listMusic(),
          call: (name, a) => {
            const h = server.handlers[name];
            if (!h) return { isError: true, content: [text(`The ${name} tool is turned off on this server.`)] };
            return h(a, {});
          },
        };
        const job = story.startStory({
          userId,
          plan: args,
          tools,
          onDone: (j) => {
            if (j.status === 'failed') consumeQuota(userId, 'story', -1);
            logUsage({ kind: 'story', userId, status: j.status, seconds: j.result?.seconds, checks: j.checks.length });
          },
        });
        return {
          content: [
            text(
              `Story video started (job_id: ${job.id}). It takes a few minutes. Tell the user in one short line, then call ` +
                `get_story_video with this job_id right away.${AUTO}`,
            ),
          ],
        };
      },
    );

    server.registerTool(
      'get_story_video',
      {
        title: 'Get the animated story video',
        description: 'Waits for a make_story_video job and returns the finished video (or its progress). Keep calling it until ready.',
        inputSchema: { job_id: z.string().describe('job_id from make_story_video') },
      },
      async (args, ctx) => {
        const job = story.readStory(args.job_id);
        if (!job || job.userId !== userId) return storyReply(null);
        return storyReply(await story.waitStory(job.id, config.longWaitSeconds, ctx?.signal));
      },
    );
  }

  // ----- Creator Studio: cutout animation (no video model) -----
  if (config.limitAnimationsPerDay > 0) {
    server.registerTool(
      'animate_scene',
      {
        title: 'Animate a scene (cutout animation)',
        description:
          'Make a moving 9:16 scene WITHOUT a video model (free, about 10-25 s to render): characters drawn on a flat green ' +
          'background are cut out and animated as cartoon cards over a background image, with a contact shadow and a moving ' +
          'camera. Make the background first with generate_image (aspect_ratio 9:16, the place only, NO characters, empty ' +
          'ground in the lower third). Make each character separately with generate_image: one character, full body, standing, ' +
          'side or three-quarter view, on a plain flat bright green (#00FF00) background, no green on the character, no ' +
          'shadow, no ground. Reuse the same character image in every scene. Returns an mp4 link to use as a scene in ' +
          'assemble_short. Motions: ' + animate.MOTIONS.join(', ') + '.',
        inputSchema: animateSceneSchema,
      },
      async (args) => queueAnimatedScene(args),
    );

    // all scenes of a story in ONE call: fewer agent steps (LibreChat stops an agent after its step limit)
    server.registerTool(
      'animate_scenes',
      {
        title: 'Animate all scenes at once',
        description:
          'Same as animate_scene, but for ALL scenes of a story in one call (preferred: saves agent steps). Each item has ' +
          'exactly the animate_scene fields. Returns one mp4 link per scene, in order, to pass to assemble_short.',
        inputSchema: {
          scenes: z.array(z.object(animateSceneSchema)).min(1).max(15).describe('The scenes in story order'),
        },
      },
      async (args) => {
        const links = [];
        const errors = [];
        for (const [i, sc] of args.scenes.entries()) {
          const r = await queueAnimatedScene(sc);
          const t = r.content?.[0]?.text || '';
          const link = t.match(/(https?:\/\/\S+\.mp4)/)?.[1];
          if (r.isError || !link) errors.push(`Scene ${i + 1}: ${t}`);
          else links.push(`${i + 1}. ${link}`);
        }
        if (!links.length) return fail(`No scene could be queued. ${errors.join(' | ')}`);
        return {
          content: [
            text(
              `${links.length} scene(s) queued; they render in the background. Now call assemble_short with these exact links ` +
                `in this order (it waits for them):\n${links.join('\n')}` +
                (errors.length ? `\nFix and re-send only these scenes with animate_scene: ${errors.join(' | ')}` : ''),
            ),
          ],
        };
      },
    );
  }

  // ----- Creator Studio: long video -> clips -----
  if (config.limitSourceMinutesPerDay > 0 && config.limitClipsPerDay > 0) {
    const sourceReply = (meta) => {
      if (!meta) return fail('Unknown source_id. Start again with transcribe_video.');
      if (meta.status === 'failed') return fail(`Processing the video failed: ${meta.error}`);
      if (meta.status !== 'ready') {
        return {
          content: [
            text(
              `Still ${meta.status} (source_id: ${meta.id}). Tell the user it is in progress, then call get_video_transcript ` +
                'with this source_id again right away (it waits up to a few minutes each time).' + AUTO,
            ),
          ],
        };
      }
      const min = Math.floor(meta.seconds / 60);
      const sec = Math.round(meta.seconds % 60);
      return {
        content: [
          text(
            `Video ready (source_id: ${meta.id}, ${min}m${String(sec).padStart(2, '0')}s, ${meta.width}x${meta.height}` +
              `${meta.language ? `, language: ${meta.language}` : ''}). Timestamped transcript below. Pick the strongest self-contained ` +
              `moments (a clear hook in the first 2 seconds, one idea, a satisfying ending), each 15-${config.maxShortSeconds}s, and ` +
              'call cut_clips with exact start/end seconds taken from these timestamps.\n\n' +
              clips.transcriptText(meta),
          ),
        ],
      };
    };

    server.registerTool(
      'transcribe_video',
      {
        title: 'Load a long video for clipping',
        description:
          "Load the user's own long video (podcast, interview, stream, lesson) from a link and transcribe it with timestamps, " +
          'so you can choose the best moments and turn them into vertical clips with cut_clips. Accepts direct https video links, ' +
          'Google Drive share links ("Anyone with the link") and Dropbox links. YouTube/TikTok/Instagram page links are NOT supported; ' +
          `ask for the file instead. Max ${config.maxSourceMinutes} min, ${config.maxSourceMb} MB. ` +
          `Cost: about $${(config.clipUsdPerMinute * config.costMarkup).toFixed(3)} per minute of video. ` +
          'The user must own the video or have the right to reuse it.',
        inputSchema: {
          url: z.string().url().describe('Link to the video file'),
          language: z.string().max(5).optional().describe('ISO code of the spoken language if known (e.g. en, tr, es)'),
        },
      },
      async ({ url, language }) => {
        if (userId === 'anonymous') return fail('Clipping needs a signed-in user. Ask the user to sign in again.');
        try {
          clips.directUrl(url);
        } catch (err) {
          return fail(err.message);
        }
        const id = clips.startSource({
          userId,
          url,
          language,
          hooks: {
            async check(minutes) {
              const q = checkQuota(userId, 'source_min', minutes);
              if (!q.ok) {
                return { ok: false, message: `Daily video-minutes limit reached (${q.used}/${q.limit} min used today; this video is ${minutes} min).` };
              }
              return reserve(userId, minutes * config.clipUsdPerMinute);
            },
            done(minutes, sttCost) {
              consumeQuota(userId, 'source_min', minutes);
              const charged = minutes * config.clipUsdPerMinute * config.costMarkup;
              addMediaSpend(userId, charged);
              logUsage({ kind: 'source', userId, minutes, cost: sttCost, charged });
            },
          },
        });
        return sourceReply(await clips.waitSource(id, config.sourceWaitSeconds));
      },
    );

    server.registerTool(
      'get_video_transcript',
      {
        title: 'Get long-video transcript',
        description: 'Check a video loaded with transcribe_video. Waits a few minutes if it is still processing, then returns the timestamped transcript.',
        inputSchema: { source_id: z.string().describe('source_id returned by transcribe_video') },
      },
      async ({ source_id }) => {
        const meta = clips.readMeta(source_id);
        if (!meta || meta.userId !== userId) return fail('Unknown source_id. Start again with transcribe_video.');
        return sourceReply(await clips.waitSource(source_id, config.sourceWaitSeconds));
      },
    );

    server.registerTool(
      'cut_clips',
      {
        title: 'Cut vertical clips from a long video',
        description:
          'Cut moments from a video loaded with transcribe_video into vertical 1080x1920 clips with word-by-word captions, ' +
          `ready for Shorts/TikTok/Reels. Up to ${config.maxClipsPerCall} clips per call, each 5-${config.maxShortSeconds}s. ` +
          'framing: "center" crops the middle of the frame (best for one person talking to camera); "fit" keeps the whole frame ' +
          'over a blurred background (best for two people, screen recordings, wide shots). No AI cost.',
        inputSchema: {
          source_id: z.string(),
          clips: z
            .array(
              z.object({
                start: z.number().min(0).describe('Start, in seconds from the beginning of the video'),
                end: z.number().describe('End, in seconds'),
                title: z.string().max(60).optional().describe('Hook text pinned at the top of the clip'),
              }),
            )
            .min(1)
            .max(Math.max(1, config.maxClipsPerCall)),
          framing: z.enum(['center', 'fit']).optional(),
          captions: z.boolean().optional().describe('Word-by-word captions (default true)'),
          music: z.string().max(60).optional().describe('Optional background music track name or mood prefix'),
          music_url: z.string().url().optional().describe('Or: a /media/ mp3 link from generate_music to use as background music'),
        },
      },
      async (args) => {
        const meta = clips.readMeta(args.source_id);
        if (!meta || meta.userId !== userId) return fail('Unknown source_id. Load the video with transcribe_video first.');
        if (meta.status !== 'ready') return sourceReply(meta);
        const file = clips.videoPath(meta.id);
        if (!fs.existsSync(file)) return fail('This video has expired from the server. Load it again with transcribe_video.');
        for (const [i, c] of args.clips.entries()) {
          const len = c.end - c.start;
          if (!(len >= 5 && len <= config.maxShortSeconds) || c.end > meta.seconds + 0.5) {
            return fail(`Clip ${i + 1}: needs 5-${config.maxShortSeconds}s inside the video (0-${meta.seconds.toFixed(0)}s); got ${c.start}-${c.end}.`);
          }
        }
        const q = checkQuota(userId, 'clip', args.clips.length);
        if (!q.ok) return quotaError('clip', q);
        let musicFile;
        if (args.music_url) {
          musicFile = localMediaPath(args.music_url);
          if (!musicFile || kindOf(musicFile) !== 'audio') return fail('music_url must be an audio link created by generate_music (…/media/….mp3).');
        } else if (args.music) {
          const t = pickMusic(args.music) || listMusic()[0];
          if (t) musicFile = t.file;
        }
        const content = [];
        const links = [];
        const startedAt = Date.now();
        for (const [i, c] of args.clips.entries()) {
          // LibreChat drops MCP calls after 300 s; a slow droplet needs up to ~80 s per long clip.
          if (i > 0 && Date.now() - startedAt > 150_000) {
            links.push(
              `Clips ${i + 1}-${args.clips.length} were not cut yet (time limit for one call). ` +
                'Call cut_clips again with just those clips.',
            );
            break;
          }
          try {
            const out = await renderClip({
              sourceFile: file,
              start: c.start,
              end: Math.min(c.end, meta.seconds),
              framing: args.framing ?? 'center',
              words: args.captions === false ? [] : meta.words,
              title: c.title,
              musicFile,
            });
            const saved = saveMedia(out.bytes, 'video/mp4');
            if (!saved.url) return fail('PUBLIC_BASE_URL is not configured, so the clips cannot be shown.');
            consumeQuota(userId, 'clip', 1);
            logUsage({ kind: 'clip', userId, seconds: out.seconds });
            links.push(`Clip ${i + 1} (${out.seconds.toFixed(1)}s): ${saved.url}`);
            content.push(playerResource('video', saved.fileName.split('.')[0], saved.url, 'video/mp4'));
          } catch (err) {
            if (!(err instanceof StudioError)) console.error('[cut_clips]', err);
            links.push(`Clip ${i + 1}: failed (${err?.message || err})`);
          }
        }
        content.unshift(
          text(
            'Clips are done. Show each one by placing its UI Resource Marker in your reply and list the links. ' +
              'Use these exact links as media when publishing:\n' + links.join('\n'),
          ),
        );
        return { content };
      },
    );
  }

  // ----- Creator Studio: social publishing (Post for Me) -----
  if (config.postForMeKey && config.limitPostsPerDay > 0) {
    const anon = () => fail('Publishing needs a signed-in user. Ask the user to sign in again.');
    const socialFail = (err) => {
      if (err instanceof social.SocialError) return fail(`Publishing error${err.status ? ` (HTTP ${err.status})` : ''}: ${err.message}`);
      console.error('[social]', err);
      return fail(`Unexpected publishing error: ${err?.message || err}`);
    };
    const describeResults = (st) => {
      const lines = st.results.map((r) =>
        r.success ? `- ${r.platform} @${r.username}: published ${r.url || ''}`.trim() : `- ${r.platform} @${r.username}: FAILED (${r.error})`,
      );
      if (st.pending) lines.push(`- ${st.pending} account(s) still processing (video uploads can take a few minutes)`);
      return lines.join('\n');
    };

    if (config.socialPlatforms.length) server.registerTool(
      'social_connect_account',
      {
        title: 'Connect a social account',
        description:
          "Get a secure link where the user connects their OWN social media account (they log in on the platform's own site; " +
          `we never see their password). Platforms: ${config.socialPlatforms.join(', ')}. The login screen shows "Post for Me", ` +
          'our publishing partner — tell the user that is expected. Instagram must be a Business or Creator account. ' +
          'Give the link to the user and ask them to tell you when they are done, then call social_list_accounts.',
        inputSchema: { platform: z.enum(config.socialPlatforms) },
      },
      async ({ platform }) => {
        if (userId === 'anonymous') return anon();
        try {
          const url = await social.connectUrl(userId, platform);
          return { content: [text(`Give the user this link to connect their ${platform} account (it expires after a while): ${url}`)] };
        } catch (err) {
          return socialFail(err);
        }
      },
    );

    server.registerTool(
      'social_list_accounts',
      {
        title: 'List connected social accounts',
        description: "List the user's own connected social accounts with the account_id needed for social_publish.",
        inputSchema: {},
      },
      async () => {
        if (userId === 'anonymous') return anon();
        try {
          const accounts = await social.listAccounts(userId);
          if (!accounts.length) {
            return { content: [text('No accounts connected yet. Offer social_connect_account for the platform the user wants.')] };
          }
          return { content: [text(JSON.stringify(accounts, null, 1))] };
        } catch (err) {
          return socialFail(err);
        }
      },
    );

    server.registerTool(
      'social_publish',
      {
        title: 'Publish or schedule a post',
        description:
          "Publish, schedule or save as draft a video/images to the user's connected accounts. ONLY call this after the user " +
          'has seen the final video and caption and explicitly said yes to posting them to the named accounts. ' +
          'Media must be links created by this server (e.g. the assemble_short or cut_clips result). ' +
          'Videos made with AI images/voices are labelled as AI-generated on TikTok, YouTube and X (keep ai_generated true for them; ' +
          "set it false only for clips of the user's own real footage). With mode now it waits for the platforms and returns the post links." +
          (config.socialPostFeeUsd > 0 ? ` Costs $${(config.socialPostFeeUsd * config.costMarkup).toFixed(3)} credit per account posted to.` : ''),
        inputSchema: {
          media_urls: z.array(z.string().url()).min(1).max(10).describe('Usually one: the video link'),
          caption: z.string().min(1).max(2200).describe('Post text with hashtags (also the YouTube description)'),
          targets: z
            .array(
              z.object({
                account_id: z.string().min(1).describe('From social_list_accounts'),
                title: z.string().max(100).optional().describe('YouTube / TikTok / Pinterest title (YouTube needs one; keep it under 70 chars)'),
                privacy: z.enum(['public', 'private', 'unlisted', 'followers', 'friends']).optional().describe('Default public'),
                tiktok_draft: z.boolean().optional().describe('TikTok only: send to the TikTok app inbox so the user finishes posting there'),
              }),
            )
            .min(1)
            .max(10),
          mode: z.enum(['now', 'schedule', 'draft']).describe('now = publish immediately; schedule = at scheduled_for; draft = save only'),
          scheduled_for: z.string().optional().describe('Required for schedule, e.g. 2026-12-01T18:00:00'),
          timezone: z.string().optional().describe("IANA zone of scheduled_for, e.g. America/New_York (ask the user's time zone)"),
          ai_generated: z.boolean().optional().describe('Default true'),
        },
      },
      async (args, ctx) => {
        if (userId === 'anonymous') return anon();
        if (args.mode === 'schedule' && !args.scheduled_for) return fail('scheduled_for is required when mode is schedule.');
        for (const u of args.media_urls) {
          if (!localMediaPath(u)) return fail(`Only media created by this server can be published; ${u} is not one.`);
        }
        const q = checkQuota(userId, 'post', 1);
        if (!q.ok) return quotaError('post', q);
        const fee = args.mode === 'draft' ? 0 : config.socialPostFeeUsd * args.targets.length;
        const hold = fee > 0 ? await reserve(userId, fee) : { ok: true, release() {} };
        if (!hold.ok) return fail(hold.message);
        try {
          const r = await social.publish(userId, {
            mediaUrls: args.media_urls,
            caption: args.caption,
            targets: args.targets,
            mode: args.mode,
            scheduledFor: args.scheduled_for,
            timezone: args.timezone,
            aiGenerated: args.ai_generated,
          });
          consumeQuota(userId, 'post', 1);
          const charged = fee * config.costMarkup;
          if (charged > 0) addMediaSpend(userId, charged);
          logUsage({ kind: 'post', userId, mode: args.mode, postId: r.postId, status: r.status, targets: args.targets.length, charged });

          let extra = '';
          let done = args.mode !== 'now';
          if (args.mode === 'now') {
            // wait for the platforms so the user sees the final result (links) in one answer
            const signal = ctx?.signal;
            const deadline = Date.now() + config.socialWaitSeconds * 1000;
            let st = null;
            while (Date.now() < deadline && !signal?.aborted) {
              await sleep(st ? 5000 : 3000, signal);
              try {
                st = await social.postStatus(userId, r.postId);
              } catch {
                /* keep waiting */
              }
              if (st && !st.pending) break;
            }
            if (st) extra = '\n' + describeResults(st);
            done = !!st && !st.pending;
          }
          const head =
            args.mode === 'schedule'
              ? `Scheduled for ${r.scheduledAt} (UTC) on ${r.accounts.map((a) => a.platform).join(', ')}.`
              : args.mode === 'draft'
                ? 'Saved as a draft (not published).'
                : done
                  ? 'Publishing finished.'
                  : `Sent for publishing to ${r.accounts.map((a) => a.platform).join(', ')}.`;
          const tail = done
            ? args.mode === 'now'
              ? '\nShow the user each platform result with its link (and the reason for any failure).'
              : ''
            : `\nSome uploads are still processing. Tell the user in one line, then immediately call social_post_status with this post_id.${AUTO}`;
          return { content: [text(`${head} post_id: ${r.postId}${extra}${tail}`)] };
        } catch (err) {
          return socialFail(err);
        } finally {
          hold.release();
        }
      },
    );

    server.registerTool(
      'social_post_status',
      {
        title: 'Check a post',
        description: 'See where a post from social_publish was published, with links, or why it failed on a platform.',
        inputSchema: { post_id: z.string().min(1) },
      },
      async ({ post_id }) => {
        if (userId === 'anonymous') return anon();
        try {
          const st = await social.postStatus(userId, post_id);
          const head =
            st.status === 'scheduled' ? `Scheduled for ${st.scheduledAt} (UTC), not published yet.` : st.status === 'draft' ? 'Draft (not published).' : `Status: ${st.status}.`;
          return { content: [text(`${head}\n${describeResults(st)}`.trim())] };
        } catch (err) {
          return socialFail(err);
        }
      },
    );
    server.registerTool(
      'social_list_scheduled',
      {
        title: 'List scheduled posts',
        description: "List the user's scheduled posts and drafts that are not published yet (to review or cancel them).",
        inputSchema: {},
      },
      async () => {
        if (userId === 'anonymous') return anon();
        try {
          const rows = await social.listPending(userId);
          if (!rows.length) return { content: [text('No scheduled posts or drafts.')] };
          return { content: [text(JSON.stringify(rows, null, 1) + '\nTimes are UTC; convert to the user\'s time zone when you show them.')] };
        } catch (err) {
          return socialFail(err);
        }
      },
    );

    server.registerTool(
      'social_cancel_post',
      {
        title: 'Cancel a scheduled post',
        description:
          'Cancel a scheduled post or delete a draft so it is never published. Only after the user clearly asked to cancel THIS ' +
          'post (show its time and platforms first). Already published posts cannot be removed here. To change a scheduled ' +
          'post, cancel it and publish again with social_publish.',
        inputSchema: { post_id: z.string().min(1).describe('From social_list_scheduled or social_publish') },
      },
      async ({ post_id }) => {
        if (userId === 'anonymous') return anon();
        try {
          const r = await social.cancelPost(userId, post_id);
          logUsage({ kind: 'post-cancel', userId, postId: post_id });
          return {
            content: [text(r.wasStatus === 'draft' ? `Draft ${post_id} deleted.` : `Scheduled post ${post_id} (${r.scheduledAt} UTC) cancelled; it will not be published.`)],
          };
        } catch (err) {
          return socialFail(err);
        }
      },
    );
  }

  // ----- discovery -----
  server.registerTool(
    'list_media_models',
    {
      title: 'List media models',
      description: 'List the enabled image, video or speech models with their supported options (and voices for speech).',
      inputSchema: { kind: z.enum(['image', 'video', 'speech']) },
    },
    async ({ kind }) => {
      try {
        if (kind === 'image') {
          const all = await or.listImageModels();
          const rows = all
            .filter((x) => config.imageModels.includes(x.id))
            .map((x) => ({ id: x.id, name: x.name, supported_parameters: x.supported_parameters }));
          return { content: [text(JSON.stringify(rows, null, 1))] };
        }
        if (kind === 'video') {
          const all = await or.listVideoModels();
          const rows = all.filter((x) => config.videoModels.includes(x.id));
          return {
            content: [
              text(
                JSON.stringify(rows, null, 1).slice(0, 12000) +
                  `\nServer caps: max ${config.maxVideoSeconds}s, resolutions ${config.allowedVideoResolutions.join(', ')}`,
              ),
            ],
          };
        }
        const all = await or.listSpeechModels();
        const rows = all
          .filter((x) => config.ttsModels.includes(x.id))
          .map((x) => ({ id: x.id, name: x.name, voices: (x.supported_voices ?? []).slice(0, 60) }));
        return { content: [text(JSON.stringify(rows, null, 1))] };
      } catch (err) {
        return orError(err);
      }
    },
  );

  return server;
}

// ---------- HTTP ----------------------------------------------------------------

function authorized(req) {
  if (!config.sharedSecret) return config.allowNoAuth;
  const got = Buffer.from(String(req.get('x-api-key') || ''));
  const want = Buffer.from(config.sharedSecret);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function userIdFrom(req) {
  const raw = String(req.get('x-user-id') || '').trim();
  // LibreChat leaves the placeholder untouched if it cannot resolve it.
  if (!raw || raw.includes('{{')) return 'anonymous';
  return raw.slice(0, 64);
}

const problems = validateConfig();
if (problems.length) {
  console.error('Configuration problems:\n - ' + problems.join('\n - '));
  process.exit(1);
}
initStorage();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

// Public media (videos, audio, full-size images). Range requests are supported for seeking.
app.use(
  '/media',
  express.static(config.mediaDir, {
    index: false,
    dotfiles: 'deny',
    maxAge: '7d',
    setHeaders: (res) => res.setHeader('X-Content-Type-Options', 'nosniff'),
  }),
);

app.get('/health', (_req, res) => res.json({ ok: true }));

app.post('/mcp', async (req, res) => {
  if (!authorized(req)) {
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
    return;
  }
  // Stop button: cancel the user's running tool call right away
  const msgs = Array.isArray(req.body) ? req.body : [req.body];
  for (const m of msgs) {
    if (m?.method === 'notifications/cancelled' && m.params?.requestId !== undefined) {
      cancelRunning(userIdFrom(req), m.params.requestId);
    }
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
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  }
});

// Stateless server: no SSE stream / session deletion.
const methodNotAllowed = (_req, res) =>
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
app.get('/mcp', methodNotAllowed);
app.delete('/mcp', methodNotAllowed);

const httpServer = app.listen(config.port, () => {
  console.log(`openrouter-media MCP listening on :${config.port}  (POST /mcp, GET /media/*)`);
  console.log(`image: ${config.imageModels.join(', ') || '-'} | video: ${config.videoModels.join(', ') || '-'} | tts: ${config.ttsModels.join(', ') || '-'}`);
});
// Video calls can wait several minutes.
httpServer.requestTimeout = 0;
httpServer.headersTimeout = 120_000;

clips.recoverSources();
longform.recoverLongs((job) => consumeQuota(job.userId, 'long', -1));
story.recoverStories((job) => consumeQuota(job.userId, 'story', -1));
startSpendSync();
setInterval(() => {
  clips.cleanupSources();
  const n = cleanupOldMedia();
  if (n) console.log(`[cleanup] removed ${n} old media files`);
}, 6 * 3600_000).unref();
