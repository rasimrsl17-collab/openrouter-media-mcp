// Real-environment check, run INSIDE the installed container against the running server, with the real
// OpenRouter / LiteLLM / disks. Every tool once, cheapest settings. Exit code 0 = all good.
//   docker exec -e SMOKE_USER_ID=<LibreChat user id> remotion-mcp node test/smoke.mjs
// Costs a few cents (picture, short music, short voice, a 2-3 s 480p clip), taken from that user's balance.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const UID = process.env.SMOKE_USER_ID;
const PORT = process.env.PORT || '3700';
const LOCAL = `http://127.0.0.1:${PORT}`;
const PUBLIC = (process.env.PUBLIC_BASE_URL || LOCAL).replace(/\/+$/, '');
const SKIP_VIDEO = process.env.SMOKE_SKIP_VIDEO === '1';
if (!UID) {
  console.error('SMOKE_USER_ID is required (a LibreChat user id with credit)');
  process.exit(2);
}
let n = 0;
let failed = 0;
const t0 = Date.now();
const ok = (m) => console.log(`OK   ${++n}. ${m}`);
async function step(name, fn) {
  try {
    const m = await fn();
    ok(`${name}${m ? ` — ${m}` : ''}`);
  } catch (err) {
    failed++;
    console.log(`FAIL ${++n}. ${name} — ${String(err?.message || err).slice(0, 400)}`);
  }
}

const c = new Client({ name: 'smoke', version: '1' });
await c.connect(new StreamableHTTPClientTransport(new URL(`${LOCAL}/mcp`), { requestInit: { headers: { 'x-api-key': process.env.MCP_SHARED_SECRET, 'x-user-id': UID } } }));
async function call(name, args) {
  const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 600_000 });
  const text = r.content.find((x) => x.type === 'text')?.text || '';
  if (r.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
}
async function until(j) {
  while (j.state === 'queued' || j.state === 'running') j = await call('job_status', { job_id: j.job_id, wait_seconds: 60 });
  if (j.state !== 'done') throw new Error(`${j.kind} ${j.state}: ${JSON.stringify(j.result)}`);
  return j.result;
}
/** The file behind one of our links must exist and be readable by ffprobe (read locally, nginx is not needed). */
function check(url, { minSeconds, video, audio } = {}) {
  assert.ok(String(url).startsWith(`${PUBLIC}/files/`), `unexpected link ${url}`);
  const f = `/tmp/smoke-${n}`;
  return fetch(url.replace(PUBLIC, LOCAL)).then(async (res) => {
    assert.equal(res.status, 200, `${url} -> HTTP ${res.status}`);
    fs.writeFileSync(f, Buffer.from(await res.arrayBuffer()));
    const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]));
    fs.rmSync(f, { force: true });
    if (video) assert.ok(j.streams.some((s) => s.codec_type === 'video'), 'no picture/video stream');
    if (audio) assert.ok(j.streams.some((s) => s.codec_type === 'audio'), 'no sound');
    if (minSeconds) assert.ok(Number(j.format.duration) >= minSeconds, `only ${j.format.duration} s`);
    return j;
  });
}

const tools = (await c.listTools()).tools.map((t) => t.name);
const before = (await call('credit_status', {})).remaining_usd;
console.log(`user ${UID}: balance before $${before} | tools: ${tools.length}`);
if (before !== null && before < 0.5) {
  console.error('Not enough balance for the check (need about $0.50).');
  process.exit(2);
}

let img, music, voice, clip;
await step('generate_image (default = cheapest model)', async () => {
  img = (await call('generate_image', { prompt: 'a red apple on a white table, studio light, no text', aspect_ratio: '9:16' })).url;
  await check(img, { video: true });
});
await step('generate_music (short clip model)', async () => {
  const models = (await c.listTools()).tools.find((t) => t.name === 'generate_music').inputSchema.properties.model?.enum || [];
  music = (await call('generate_music', { prompt: 'calm piano, instrumental, 10 seconds', ...(models.find((m) => /clip/.test(m)) ? { model: models.find((m) => /clip/.test(m)) } : {}) })).url;
  await check(music, { audio: true, minSeconds: 1 });
});
await step('generate_speech (Azerbaijani)', async () => {
  voice = (await call('generate_speech', { text: 'Salam! Velorafy Studio yoxlaması.' })).url;
  await check(voice, { audio: true, minSeconds: 0.5 });
  // an invented voice name (agents do this) must not fail
  const r = await call('generate_speech', { text: 'Səs adı səhv verilsə də işləməlidir.', voice: 'Azerbaijani female' });
  await check(r.url, { audio: true, minSeconds: 0.5 });
  return `invented voice -> ${r.voice}`;
});
if (!SKIP_VIDEO) {
  await step('generate_video (default = cheapest model, lowest resolution, 3 s)', async () => {
    const r = await until(await call('generate_video', { prompt: 'slow camera push-in on a cup of coffee on a wooden table', duration: 3, aspect_ratio: '9:16', wait_seconds: 120 }));
    clip = r.url;
    await check(clip, { video: true });
    return `${r.resolution || '?'}, ${r.seconds} s`;
  });
}
await step('get_media_info', async () => {
  const i = await call('get_media_info', { url: voice || img });
  assert.ok(i.seconds !== null || i.width, JSON.stringify(i));
});
await step('make_video with music + voice + text', async () => {
  const scenes = [{ color: '#0b1020', seconds: 1.5, text: 'Velorafy — ə ğ ş ç ö ü ı', text_position: 'center' }];
  if (img) scenes.push({ url: img, seconds: 1.5, text: 'Yoxlama' });
  if (clip) scenes.push({ url: clip, seconds: 2 });
  const r = await until(await call('make_video', { scenes, format: '9:16', ...(music ? { music_url: music } : {}), ...(voice ? { voice_url: voice } : {}), wait_seconds: 120 }));
  await check(r.url, { video: true, audio: true, minSeconds: 2 });
  return `${r.seconds} s ${r.size}`;
});
await step('make_video without music/voice (16:9)', async () => {
  const r = await until(await call('make_video', { scenes: [{ color: '#202040', seconds: 1, text: 'OK' }, ...(img ? [{ url: img, seconds: 1 }] : [])], format: '16:9', wait_seconds: 120 }));
  await check(r.url, { video: true });
  return r.size;
});
await step('extend_audio to 20 s', async () => {
  if (!music) throw new Error('no music from the earlier step');
  const r = await until(await call('extend_audio', { url: music, seconds: 20, wait_seconds: 120 }));
  await check(r.url, { audio: true, minSeconds: 19 });
});
await step('read_website + import_media', async () => {
  const w = await call('read_website', { url: 'https://example.com' });
  assert.ok(w.title, 'no title');
  const im = await call('import_media', { url: process.env.SMOKE_IMPORT_URL || 'https://www.google.com/images/branding/googlelogo/1x/googlelogo_color_272x92dp.png' });
  await check(im.url, { video: true });
  return w.title;
});
await step('find_stock (free Pixabay clip)', async () => {
  const tools = (await c.listTools()).tools.map((t) => t.name);
  if (!tools.includes('find_stock')) return 'no Pixabay key on this server - skipped';
  const r = await call('find_stock', { query: 'city night', orientation: 'vertical', count: 1 });
  assert.ok(r.ok && r.results.length, JSON.stringify(r));
  await check(r.results[0].url, { video: true });
  return `${r.results[0].width}x${r.results[0].height}, ${r.results[0].seconds} s`;
});
let spoken;
await step('make_video with captions (real speech-to-text of the voice-over)', async () => {
  if (!voice) throw new Error('no voice from the earlier step');
  const r = await until(await call('make_video', { scenes: [{ color: '#203040', seconds: 4, sfx: 'whoosh' }], voice_url: voice, captions: true, captions_language: 'az', wait_seconds: 180 }));
  if (r.note) throw new Error(r.note);
  await check(r.url, { video: true, audio: true });
  spoken = r.url;
});
await step('load_video + cut_clips (long video -> clips)', async () => {
  if (!spoken) throw new Error('no video from the earlier step');
  const l = await until(await call('load_video', { url: spoken, language: 'az', wait_seconds: 180 }));
  assert.ok(l.transcript && /\d/.test(l.transcript), 'empty transcript');
  const c2 = await until(await call('cut_clips', { video_id: l.video_id, clips: [{ start: 0, end: Math.min(4, l.seconds), title: 'Test' }], wait_seconds: 180 }));
  await check(c2.clips[0].url, { video: true, audio: true });
  return l.transcript.split('\n')[0].slice(0, 80);
});
await step('make_thumbnail', async () => {
  if (!spoken) throw new Error('no video from the earlier step');
  const th = await call('make_thumbnail', { url: spoken, at: 1, text: 'TEST' });
  await check(th.url, { video: true });
});
await step('credit taken from the balance', async () => {
  await new Promise((r) => setTimeout(r, 15_000)); // speech real cost and balance updates arrive a little later
  const s = await call('credit_status', {});
  if (before === null) return 'balance not limited for this user';
  const spent = before - s.remaining_usd;
  assert.ok(spent > 0, `balance did not go down (before ${before}, now ${s.remaining_usd})`);
  assert.ok(spent < 2, `spent $${spent.toFixed(4)} — more than expected`);
  return `spent $${spent.toFixed(4)}, pending $${s.pending_charges_usd}`;
});

console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${n - failed}/${n} in ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(failed ? 1 : 0);
