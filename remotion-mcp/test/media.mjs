// Paid media through the MCP: LiteLLM-routed pictures/music, direct video/speech, credit, and a render using them.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { start, customers, budgets, maxOf, updates, seen, frames } from './mock.mjs';

await start();
customers.set('user-1', { spend: 0, max_budget: 2 });
customers.set('poor', { spend: 0, max_budget: 0.02 });
customers.set('free', { spend: 0, max_budget: 0.0012, models: ['gemma'] });
budgets.set('paid-tier', { max_budget: 5, budget_duration: '30d' });
customers.set('tier-a', { spend: 0, budget_id: 'paid-tier' });
customers.set('tier-b', { spend: 0, budget_id: 'paid-tier' });

const MD = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-media-data`;
fs.rmSync(MD, { recursive: true, force: true });
const env = { ...process.env, PORT: '3712', MCP_SHARED_SECRET: 'testsecret', DATA_DIR: MD, PUBLIC_BASE_URL: 'http://127.0.0.1:3712', MEDIA_INFO_ALLOW_HOSTS: '127.0.0.1:3712',
  LITELLM_URL: 'http://127.0.0.1:4778', LITELLM_MEDIA_KEY: 'media-key', LITELLM_ADMIN_KEY: 'admin-key', OPENROUTER_API_KEY: 'or-key',
  OPENROUTER_BASE_URL: 'http://127.0.0.1:4777', VIDEO_MODELS: 'google/veo-3.1-lite', TTS_MODELS: 'google/gemini-3.8-flash-tts', COST_MARKUP: '1.5' };
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete env[k];
let srv;
let log = '';
async function startServer() {
  log = '';
  srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', (d) => (log += d));
  srv.stderr.on('data', (d) => (log += d));
process.on('exit', (c) => { if (c) console.log('--- server log ---\n' + log.slice(-2500)); });
  for (let i = 0; i < 50 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
}
await startServer();

let n = 0;
const ok = (m) => console.log(`ok ${++n} - ${m}`);
const conn = async (uid) => {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3712/mcp'), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': uid } } }));
  return c;
};
const call = (c, name, args) => c.callTool({ name, arguments: args }, undefined, { timeout: 600000 });
const J = (r) => JSON.parse(r.content[0].text);
const wait = async (c, v) => {
  while (v.state === 'queued' || v.state === 'running') v = J(await call(c, 'job_status', { job_id: v.job_id, wait_seconds: 20 }));
  return v;
};
const settle = async () => {
  for (let i = 0; i < 30; i++) {
    const r = J(await call(c, 'credit_status', {}));
    if (r.pending_charges_usd === 0) return r;
    await new Promise((x) => setTimeout(x, 200));
  }
};
let c = await conn('user-1');

const names = (await c.listTools()).tools.map((t) => t.name);
for (const t of ['generate_image', 'generate_video', 'generate_speech', 'generate_music', 'credit_status', 'make_video', 'extend_audio', 'job_status']) assert.ok(names.includes(t), t);
ok('tools: ' + names.length);

// picture through LiteLLM: LiteLLM charges 0.007 itself, the MCP charges the markup part (0.0035)
let r = J(await call(c, 'generate_image', { prompt: 'a red apple', aspect_ratio: '9:16' }));
assert.equal(r.ok, true, JSON.stringify(r));
let s = seen.findLast((x) => x.path === '/v1/images/generations');
assert.equal(s.body.user, undefined);
assert.equal(s.body.model, 'recraft-v4.1-flash-v2');
assert.deepEqual(s.body.image_config, { aspect_ratio: '9:16' });
assert.equal((await fetch(r.url)).headers.get('content-type'), 'image/png');
const pic = r.url;
await settle();
assert.equal(customers.get('user-1').spend, 0);
assert.ok(Math.abs(maxOf('user-1') - (2 - 0.0105)) < 1e-6, String(maxOf('user-1')));
ok(`picture via LiteLLM without user id; 0.007 x 1.5 = 0.0105 charged by the MCP; link serves png`);

// picture direct (Flux 3 Klein): charged cost x 1.5 = 0.045
const before = maxOf('user-1');
r = J(await call(c, 'generate_image', { prompt: 'a pear', model: 'black-forest-labs/flux-3-image-klein' }));
assert.equal(r.ok, true);
assert.equal(seen.findLast((x) => x.path === '/images').body.model, 'black-forest-labs/flux-3-image-klein');
await settle();
assert.ok(Math.abs(before - maxOf('user-1') - 0.045) < 1e-6);
ok('picture direct to OpenRouter, 0.045 taken off the LiteLLM balance');

r = J(await call(c, 'generate_image', { prompt: 'the same apple on a beach', reference_image_urls: [pic] }));
assert.equal(r.ok, true, JSON.stringify(r));
const rb = seen.findLast((x) => x.path === '/images').body;
assert.equal(rb.model, 'black-forest-labs/flux-3-image-klein');
assert.ok(rb.input_references[0].image_url.url.startsWith('data:image/png;base64'));
await settle();
ok('reference picture -> model that accepts references, own picture sent as data');

await settle();
const beforeSpeech = maxOf('user-1');
r = J(await call(c, 'generate_speech', { text: 'Hello world, this is a test.' }));
assert.equal(r.ok, true);
assert.ok((await fetch(r.url)).ok);
const voice = r.url;
assert.equal(r.voice, 'Kore');
assert.ok(r.url.endsWith('.wav'), r.url);
assert.equal(seen.findLast((x) => x.path === '/audio/speech').body.response_format, 'wav');
await new Promise((res) => setTimeout(res, 3500)); // the real cost is read from OpenRouter after the call
await settle();
assert.ok(Math.abs(beforeSpeech - maxOf('user-1') - 0.0021 * 1.5) < 1e-6, String(beforeSpeech - maxOf('user-1')));
ok('speech (Gemini TTS), missing voice -> retried with a listed voice; charged the real OpenRouter cost 0.0021 x 1.5');

// an invented voice name and a long text (several requests joined into one file)
r = J(await call(c, 'generate_speech', { text: 'Bu uzun bir cümlədir və səsləndirmə üçün yazılıb. '.repeat(90), voice: 'Azerbaijani female' }));
assert.equal(r.ok, true, JSON.stringify(r));
assert.equal(r.voice, 'Kore');
assert.ok(/does not exist/.test(r.note), r.note);
const sp = seen.filter((x) => x.path === '/audio/speech').slice(-4);
assert.ok(sp.every((x) => x.body.input.length <= 1200 && x.body.voice === 'Kore'), JSON.stringify(sp.map((x) => [x.body.input.length, x.body.voice])));
assert.ok(r.url.endsWith('.wav') && (await fetch(r.url)).ok);
ok(`speech: unknown voice replaced by the default (Kore), ${'Bu uzun bir cümlədir və səsləndirmə üçün yazılıb. '.length * 90} chars read in pieces and joined`);

await settle();
const beforeMusic = maxOf('user-1');
r = J(await call(c, 'generate_music', { prompt: 'calm piano, instrumental' }));
assert.equal(r.ok, true, JSON.stringify(r));
assert.equal(seen.findLast((x) => x.path === '/v1/chat/completions').body.user, undefined);
assert.equal(seen.findLast((x) => x.path === '/v1/chat/completions').body.model, 'lyria-3-clip-preview'); // cheapest by default
const music = r.url;
const mi = J(await call(c, 'get_media_info', { url: music }));
assert.ok(mi.seconds > 2.5 && mi.has_audio, JSON.stringify(mi));
await settle();
assert.ok(Math.abs(beforeMusic - maxOf('user-1') - 0.06) < 1e-6, String(beforeMusic - maxOf('user-1')));
assert.equal(customers.get('user-1').spend, 0);
ok('music through LiteLLM (streamed audio), 0.04 x 1.5 = 0.06 charged once by the MCP ' + JSON.stringify(mi));

let v = J(await call(c, 'generate_video', { prompt: 'waves', first_frame_url: pic, duration: 5, wait_seconds: 2 }));
assert.ok(['running', 'done'].includes(v.state), JSON.stringify(v));
v = await wait(c, v);
assert.equal(v.state, 'done', JSON.stringify(v));
const vb = seen.findLast((x) => x.path === '/videos').body;
assert.ok(vb.frame_images[0].image_url.url.startsWith('data:image/jpeg;base64'));
assert.equal(vb.duration, 4); // nearest supported to 5 (4 and 6 tie -> first)
const clip = v.result.url;
assert.equal(v.result.cost_usd, undefined); // the agent is not shown prices
ok(`video job done (first frame sent as data, duration snapped to ${vb.duration}s), no price shown to the agent`);
const cs = await settle();
ok('credit_status ' + JSON.stringify(cs));

// poor user cannot afford a video, free user gets nothing
const cp = await conn('poor');
r = await call(cp, 'generate_video', { prompt: 'waves at sea', wait_seconds: 30 });
let txt = r.content[0].text;
let pv = JSON.parse(txt.startsWith('{') ? txt : '{}');
if (pv.job_id) pv = await wait(cp, pv);
assert.ok(r.isError || pv.state === 'failed', txt);
assert.match(r.isError ? txt : pv.result.error, /Not enough credit/);
const cf = await conn('free');
r = await call(cf, 'generate_image', { prompt: 'a red apple' });
assert.ok(r.isError && /paid credit pack/.test(r.content[0].text));
ok('not enough credit -> refused; free plan -> refused');

// a video survives a server restart: same job id, finished after the restart, charged once
{
  const b0 = maxOf('user-1');
  let v2 = J(await call(c, 'generate_video', { prompt: 'rain on a window', duration: 6, wait_seconds: 1 }));
  assert.equal(v2.state, 'running', JSON.stringify(v2));
  for (let i = 0; i < 40 && !fs.existsSync(`${MD}/videos.json`); i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(JSON.parse(fs.readFileSync(`${MD}/videos.json`, 'utf8')).some((r) => r.jobId === v2.job_id));
  srv.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 500));
  await startServer();
  assert.match(log, /resumed/);
  c = await conn('user-1');
  v2 = await wait(c, J(await call(c, 'job_status', { job_id: v2.job_id, wait_seconds: 1 })));
  assert.equal(v2.state, 'done', JSON.stringify(v2));
  await settle();
  assert.ok(Math.abs(b0 - maxOf('user-1') - 0.6) < 1e-6, `charged ${b0 - maxOf('user-1')}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(`${MD}/videos.json`, 'utf8')), []);
  ok('video resumed after a server restart (same job id), charged once: ' + (b0 - maxOf('user-1')).toFixed(4));
  const cn = await call(c, 'cancel_job', { job_id: v2.job_id });
  assert.ok(cn.isError && /cannot be stopped/.test(cn.content[0].text));
  ok('an AI video cannot be cancelled once sent');
}

// MUSIC_VIA=direct: music goes to OpenRouter and the MCP charges it (cost x markup)
{
  srv.kill();
  env.MUSIC_VIA = 'direct';
  await startServer();
  c = await conn('user-1');
  const b0 = maxOf('user-1');
  const m2 = J(await call(c, 'generate_music', { prompt: 'calm piano, instrumental' }));
  assert.equal(m2.ok, true, JSON.stringify(m2));
  const sb = seen.findLast((x) => x.path === '/chat/completions' && x.api === 'or').body;
  assert.equal(sb.model, 'google/lyria-3-clip-preview'); // the cheapest is the default
  await settle();
  assert.ok(Math.abs(b0 - maxOf('user-1') - 0.075) < 1e-6, String(b0 - maxOf('user-1')));
  ok('MUSIC_VIA=direct: music from OpenRouter, 0.05 x 1.5 = 0.075 charged by the MCP');
  srv.kill();
  delete env.MUSIC_VIA;
  await startServer();
  c = await conn('user-1');
}

// a customer on a shared budget row gets its own row; the others on that row are not charged
{
  const ca = await conn('tier-a');
  const r2 = J(await call(ca, 'generate_image', { prompt: 'a red apple', model: 'black-forest-labs/flux-3-image-klein' }));
  assert.equal(r2.ok, true, JSON.stringify(r2));
  for (let i = 0; i < 30 && customers.get('tier-a').budget_id === 'paid-tier'; i++) await new Promise((x) => setTimeout(x, 200));
  assert.notEqual(customers.get('tier-a').budget_id, 'paid-tier');
  assert.ok(Math.abs(maxOf('tier-a') - (5 - 0.045)) < 1e-6, String(maxOf('tier-a')));
  // the reset period is not copied: a reset would give back the media spend as well
  assert.equal(budgets.get(customers.get('tier-a').budget_id).budget_duration ?? null, null);
  assert.equal(maxOf('tier-b'), 5);
  ok('shared budget row: the user got an own row (5 -> 4.955, no reset period); the other user on the row still has 5');
}

// use all of it in a Remotion video
v = J(await call(c, 'make_video', {
  format: '9:16',
  scenes: [
    { color: '#0b1020', seconds: 1.5, text: 'Velorafy — bütün AI modelləri', text_position: 'center' },
    { url: pic, seconds: 1.5, text: 'Sənin dilində' },
    { url: clip, keep_audio: false },
  ],
  music_url: music, voice_url: voice, wait_seconds: 200,
}));
v = await wait(c, v);
assert.equal(v.state, 'done', JSON.stringify(v));
const f = '/tmp/rm-media.mp4';
fs.writeFileSync(f, Buffer.from(await (await fetch(v.result.url)).arrayBuffer()));
const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]));
assert.ok(info.streams.some((x) => x.codec_type === 'audio'));
execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-ss', '1', '-i', f, '-frames:v', '1', '/tmp/rm-media-a.png']);
execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-ss', '3', '-i', f, '-frames:v', '1', '/tmp/rm-media-b.png']);
ok(`edited a video (FFmpeg) from a colour scene, the AI picture, clip, music and voice: ${info.format.duration}s with sound`);

// ---- the errors seen in production
await settle();
customers.get('user-1').max_budget += 5; // the checks above used the test balance
const probeData = (dataUrl) => {
  const f = '/tmp/rm-frame-check';
  fs.writeFileSync(f, Buffer.from(dataUrl.split(',')[1], 'base64'));
  return execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'csv=p=0', f]).toString().trim();
};
// 1. "scene 3: ... is not a file made in this chat": the model dropped 2 characters of the folder part when copying
const hash = pic.match(/files\/([0-9a-f]{24})\//)[1];
const typo = (u) => u.replace(hash, hash.slice(0, 11) + hash.slice(13));
assert.equal(typo(pic).match(/files\/([0-9a-f]+)\//)[1].length, 22);
{
  let t = J(await call(c, 'make_video', { scenes: [{ color: '#000000', seconds: 1 }, { url: pic, seconds: 1 }, { url: typo(clip) }], music_url: typo(music), voice_url: typo(voice), wait_seconds: 200 }));
  t = await wait(c, t);
  assert.equal(t.state, 'done', JSON.stringify(t));
  const gi = J(await call(c, 'get_media_info', { url: typo(clip) }));
  assert.ok(gi.seconds === 4 && gi.width === 720, JSON.stringify(gi));
  const im = J(await call(c, 'import_media', { url: typo(clip) }));
  assert.equal(im.url, clip, JSON.stringify(im));
  ok('mistyped link (22 characters, as in the screenshot) in scenes, music, voice and get_media_info -> the right file');
  const missing = clip.replace(/[^/]+$/, 'clip-1-000000.mp4');
  const e = await call(c, 'make_video', { scenes: [{ url: missing }] });
  assert.ok(e.isError && /not a file made in this chat/.test(e.content[0].text) && e.content[0].text.includes(`/files/${hash}/media/`), e.content[0].text);
  const other = await conn('tier-b');
  const e2 = await call(other, 'make_video', { scenes: [{ url: pic }] });
  assert.ok(e2.isError && !e2.content[0].text.split('newest')[1]?.includes(hash), e2.content[0].text);
  ok('a name that does not exist -> error lists the real links; another user still cannot use my file');
}
// 2. "Video failed: Invalid PNG image": what reaches the video model is now always a freshly written JPEG
{
  const dir = `${MD}/users/${hash}/media`;
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=3001x1999', '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2', `${dir}/img-wrongtype.png`]); // JPEG bytes named .png
  fs.writeFileSync(`${dir}/img-broken.png`, Buffer.concat([fs.readFileSync(`${dir}/${pic.split('/').pop()}`).subarray(0, 200), Buffer.alloc(50)]));
  fs.writeFileSync(`${dir}/img-html.png`, '<html>404</html>');
  const base = pic.replace(/[^/]+$/, '');
  let t = await wait(c, J(await call(c, 'generate_video', { prompt: 'waves', first_frame_url: typo(base + 'img-wrongtype.png'), duration: 4, wait_seconds: 2 })));
  assert.equal(t.state, 'done', JSON.stringify(t));
  assert.ok(frames.at(-1).startsWith('data:image/jpeg;base64,/9j/'));
  assert.match(probeData(frames.at(-1)), /^mjpeg,yuvj420p/);
  ok('first frame with wrong content type and mistyped link -> sent as a real JPEG ' + probeData(frames.at(-1)));
  await settle();
  const b0 = maxOf('user-1');
  const sent = frames.length;
  for (const bad of [base + 'img-broken.png', base + 'img-html.png', base + 'img-gone.png', 'http://10.0.0.1/a.png']) {
    const r3 = await call(c, 'generate_video', { prompt: 'waves', first_frame_url: bad, duration: 4, wait_seconds: 30 });
    let x = r3.content[0].text;
    if (x.startsWith('{')) x = JSON.stringify(await wait(c, JSON.parse(x)));
    assert.match(x, /broken|not a png|not a file made|internal address/, bad + ' ' + x);
  }
  await settle();
  assert.equal(frames.length, sent);
  assert.ok(Math.abs(maxOf('user-1') - b0) < 1e-6);
  ok('broken / html / missing / internal first frame -> clear error, nothing sent to the video model, nothing charged');
  const br = await call(c, 'generate_image', { prompt: 'BROKEN picture', model: 'black-forest-labs/flux-3-image-klein' });
  assert.ok(br.isError && /unreadable picture/.test(br.content[0].text), br.content[0].text);
  await settle();
  assert.ok(Math.abs(maxOf('user-1') - b0) < 1e-6);
  ok('a broken picture from a provider is not saved and not charged');
}
// 3. "Music failed: no audio in the answer"
{
  await settle();
  let b0 = maxOf('user-1');
  const count = () => seen.filter((x) => x.path.endsWith('chat/completions')).length;
  let k = count();
  let m = J(await call(c, 'generate_music', { prompt: 'SILENT calm piano' }));
  assert.equal(m.ok, true, JSON.stringify(m));
  assert.equal(count() - k, 2);
  assert.equal(seen.findLast((x) => x.path.endsWith('chat/completions')).api, 'or');
  await settle();
  assert.ok(Math.abs(b0 - maxOf('user-1') - 0.075) < 1e-6, String(b0 - maxOf('user-1')));
  ok('no audio through LiteLLM -> asked once more directly, charged once');
  for (const p of ['PLAINJSON piano', 'NOLINEEND piano']) assert.equal(J(await call(c, 'generate_music', { prompt: p })).ok, true, p);
  ok('answer as plain JSON, or without the last line end -> audio read');
  await settle();
  b0 = maxOf('user-1');
  k = count();
  const rf = await call(c, 'generate_music', { prompt: 'REFUSE this' });
  assert.ok(rf.isError && /cannot imitate that artist/.test(rf.content[0].text) && /content_filter/.test(rf.content[0].text), rf.content[0].text);
  assert.equal(count() - k, 1);
  const nv = await call(c, 'generate_music', { prompt: 'NEVER_AUDIO' });
  assert.ok(nv.isError && /500 INTERNAL/.test(nv.content[0].text), nv.content[0].text);
  await settle();
  assert.ok(Math.abs(maxOf('user-1') - b0) < 1e-6);
  assert.match(log, /\[music\].*no audio/);
  ok('refusal / provider error -> the real reason is shown and logged, nothing charged');
}

console.log(`ALL ${n} CHECKS PASSED`);
srv.kill();
process.exit(0);
