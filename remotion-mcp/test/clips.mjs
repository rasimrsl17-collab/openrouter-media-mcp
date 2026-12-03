// Long video -> clips (load_video, get_video_transcript, cut_clips) and voice-over captions in make_video,
// against the fake OpenRouter speech-to-text. Real ffmpeg cutting, captions burned with libass.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { start, customers, maxOf, seen } from './mock.mjs';
import { alignWords } from '../clips.js';
import { spokenText } from '../media.js';

process.chdir(new URL('..', import.meta.url).pathname);
await start();
customers.set('u1', { spend: 0, max_budget: 3 });
let n = 0;
const ok = (m) => console.log(`ok ${++n} - ${m}`);

const D = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-clips-data`;
fs.rmSync(D, { recursive: true, force: true });
const SRC = `${D}-src`;
fs.mkdirSync(SRC, { recursive: true });
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25:d=70', '-f', 'lavfi', '-i', 'sine=f=220:d=70', '-shortest', '-pix_fmt', 'yuv420p', '-c:a', 'aac', `${SRC}/long.mp4`]);
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=300:d=5', '-c:a', 'libmp3lame', `${SRC}/voice.mp3`]);
fs.writeFileSync(`${SRC}/page.html`, '<!doctype html><html><body>Sign in to Google Drive</body></html>');
const web = express();
web.use(express.static(SRC));
await new Promise((r) => web.listen(4795, '127.0.0.1', r));

const env = { ...process.env, PORT: '3751', EGRESS_PORT: '3771', MCP_SHARED_SECRET: 'testsecret', DATA_DIR: D, PUBLIC_BASE_URL: 'http://127.0.0.1:3751', CLEANUP_DELAY_MS: '999999999',
  WEB_TEST_HOSTS: '127.0.0.1:4795', LITELLM_URL: 'http://127.0.0.1:4778', LITELLM_MEDIA_KEY: 'media-key', LITELLM_ADMIN_KEY: 'admin-key', OPENROUTER_API_KEY: 'or-key',
  OPENROUTER_BASE_URL: 'http://127.0.0.1:4777', COST_MARKUP: '1.5', SOURCE_MINUTES_PER_DAY: '4', EDITS_PER_DAY: '50', LC_UPLOADS_DIR: `${D}-lcup` };
const LCU = 'abcdef0123456789abcdef01';
fs.mkdirSync(`${D}-lcup/${LCU}`, { recursive: true });
fs.copyFileSync(`${SRC}/voice.mp3`, `${D}-lcup/${LCU}/3f2a1b4c-1111-2222-3333-444455556666__3f2a1b4c-1111-2222-3333-444455556666-old song.mp3`);
fs.mkdirSync(`${D}-lcup/someoneelse`, { recursive: true });
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete env[k];
let log = '';
const srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
process.on('exit', (c) => { srv.kill(); if (c) console.log('--- server log ---\n' + log.slice(-2500)); });
for (let i = 0; i < 80 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));

const c = new Client({ name: 't', version: '1' });
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3751/mcp'), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': 'u1' } } }));
const call = async (name, args) => {
  const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 600000 });
  const text = r.content.find((x) => x.type === 'text')?.text || '';
  if (!r.isError) return JSON.parse(text);
  try {
    const j = JSON.parse(text);
    if (j.job_id) return j; // a finished job that failed comes back as an error result
  } catch {}
  return { error: text };
};
const wait = async (v) => {
  while (v.state === 'queued' || v.state === 'running') v = await call('job_status', { job_id: v.job_id, wait_seconds: 30 });
  return v;
};
const local = (url) => `${D}/users/${url.split('/files/')[1]}`;
const info = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]));

const names = (await c.listTools()).tools.map((t) => t.name);
for (const t of ['load_video', 'get_video_transcript', 'cut_clips']) assert.ok(names.includes(t), t);
ok('clip tools listed');

let r = await call('load_video', { url: 'https://www.youtube.com/watch?v=abc' });
assert.match(r.error, /YouTube/);
ok('YouTube page links refused with a clear message');

r = await wait(await call('load_video', { url: 'http://127.0.0.1:4795/page.html' }));
assert.equal(r.state, 'failed');
assert.match(r.result.error, /web page|not a video/);
ok('a link that opens a web page fails with advice (Drive sharing)');

const b0 = maxOf('u1');
r = await wait(await call('load_video', { url: 'http://127.0.0.1:4795/long.mp4', language: 'az' }));
assert.equal(r.state, 'done', JSON.stringify(r));
const vid = r.result.video_id;
assert.ok(Math.abs(r.result.seconds - 70) < 0.5);
assert.match(r.result.transcript, /\[0:00-0:0\d \| 0\.2-[\d.]+s\] söz0 söz1 söz2 söz3\./);
const stt = seen.filter((x) => x.path === '/audio/transcriptions');
assert.ok(stt.length >= 1 && stt.every((x) => x.body.model === 'openai/whisper-large-v3' && x.body.language === 'az'));
assert.match(r.next, /cut_clips/);
for (let i = 0; i < 40 && maxOf('u1') === b0; i++) await new Promise((x) => setTimeout(x, 250));
const charged = b0 - maxOf('u1');
assert.ok(Math.abs(charged - 70 * 0.000008 * 1.5) < 0.0002, `charged ${charged}`);
ok(`long video loaded and transcribed (Whisper, language az), real cost x markup charged: $${charged.toFixed(6)}`);

r = await call('get_video_transcript', { video_id: vid, from_seconds: 30, to_seconds: 40 });
assert.ok(r.transcript.split('\n').every((l) => { const [, a, b] = /\| ([\d.]+)-([\d.]+)s\]/.exec(l); return Number(b) > 30 && Number(a) < 40; }));
ok('transcript of one part of the video');

r = await wait(await call('cut_clips', { video_id: vid, quality: '1080p', clips: [{ start: 10.3, end: 31, title: 'Bunu bilmirdiniz!' }, { start: 40, end: 52 }] }));
assert.equal(r.state, 'done', JSON.stringify(r));
assert.equal(r.result.clips.length, 2);
for (const cl of r.result.clips) {
  const j = info(local(cl.url));
  const v = j.streams.find((s) => s.codec_type === 'video');
  assert.equal(`${v.width}x${v.height}`, '1080x1920');
  assert.ok(j.streams.some((s) => s.codec_type === 'audio'));
  assert.ok(Math.abs(Number(j.format.duration) - cl.seconds) < 0.15, `${j.format.duration} vs ${cl.seconds}`);
}
assert.ok(r.result.clips[0].start <= 10.2, 'start moved to the beginning of the word being spoken');
ok('two vertical 1080x1920 clips with captions and a hook title; cut points on word edges');

const f1 = `${SRC}/frame.png`;
execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '2', '-i', local(r.result.clips[0].url), '-frames:v', '1', '-vf', 'crop=1080:300:0:1100', f1]);
const plain = `${SRC}/frame0.png`;
execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '12.3', '-i', `${SRC}/long.mp4`, '-frames:v', '1', '-vf', 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,crop=1080:300:0:1100', plain]);
assert.ok(fs.statSync(f1).size !== fs.statSync(plain).size, 'caption area differs from the plain picture');
ok('captions are drawn in the caption area');

r = await wait(await call('cut_clips', { video_id: vid, clips: [{ start: 0, end: 8 }], format: '16:9', framing: 'fit', captions: false }));
assert.equal(r.state, 'done', JSON.stringify(r));
const v2 = info(local(r.result.clips[0].url)).streams.find((s) => s.codec_type === 'video');
assert.equal(`${v2.width}x${v2.height}`, '1280x720');
ok('16:9 clip with fit framing, no captions, 720p by default');

r = await call('cut_clips', { video_id: vid, clips: [{ start: 69, end: 69.5 }] });
assert.match(r.error, /3-180 s/);
ok('too short clip refused');

const im = await call('import_media', { url: 'http://127.0.0.1:4795/voice.mp3' });
const before = seen.filter((x) => x.path === '/audio/transcriptions').length;
r = await wait(await call('make_video', { quality: '1080p', scenes: [{ color: '#203040', seconds: 3, text: 'Yuxarı', text_position: 'top' }, { color: '#402030', seconds: 3 }], voice_url: im.url, captions: true, captions_language: 'az' }));
assert.equal(r.state, 'done', JSON.stringify(r));
assert.ok(!r.result.note, r.result.note);
assert.equal(seen.filter((x) => x.path === '/audio/transcriptions').length, before + 1);
const cap = `${SRC}/cap.png`;
execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '1.5', '-i', local(r.result.url), '-frames:v', '1', '-vf', 'crop=1080:300:0:1100', cap]);
const flat = `${SRC}/flat.png`;
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x203040:s=1080x300', '-frames:v', '1', flat]);
assert.ok(fs.statSync(cap).size > fs.statSync(flat).size * 3, 'caption text on the flat colour');
r = await call('make_video', { scenes: [{ color: '#000000', seconds: 2 }], captions: true });
assert.match(r.error, /voice_url/);
ok('make_video: word-by-word captions from the voice-over (speech-to-text once); captions without a voice refused');

r = await wait(await call('load_video', { url: 'http://127.0.0.1:4795/long.mp4' }));
assert.equal(r.state, 'done');
const quiet = await wait(await call('make_video', { scenes: [{ color: '#101010', seconds: 2 }] }));
const fx = await wait(await call('make_video', { scenes: [{ color: '#101010', seconds: 2, sfx: 'whoosh' }, { color: '#202020', seconds: 2.5, sfx: 'riser' }] }));
assert.equal(fx.state, 'done', JSON.stringify(fx));
const volOf = (url) => { const o = execFileSync('sh', ['-c', `ffmpeg -i '${local(url)}' -af volumedetect -f null - 2>&1 | grep max_volume || true`]).toString(); return Number(/max_volume: (-?[\d.]+)/.exec(o)?.[1] ?? -99); };
assert.ok(volOf(fx.result.url) > volOf(quiet.result.url) + 20, `${volOf(fx.result.url)} vs ${volOf(quiet.result.url)}`);
r = await call('make_video', { scenes: [{ color: '#101010', seconds: 2, sfx: 'explosion' }] });
assert.ok(r.error, 'unknown sound effect refused');
const cats = await call('sound_effects', {});
assert.deepEqual(cats.categories.map((c) => c.category), ['basic', 'ui', 'digital', 'jingle', 'rpg', 'casino']);
assert.ok(cats.categories.every((c) => c.count > 5), JSON.stringify(cats));
const jn = (await call('sound_effects', { category: 'jingle' })).names;
assert.ok(jn.includes('jingle/nes03') && jn.length >= 80);
const kfx = await wait(await call('make_video', { scenes: [{ color: '#101010', seconds: 2, sfx: 'ui/click1' }, { color: '#202020', seconds: 2.5, sfx: 'jingle/nes03' }] }));
assert.equal(kfx.state, 'done', JSON.stringify(kfx));
assert.ok(volOf(kfx.result.url) > volOf(quiet.result.url) + 20);
ok('sound effects on scenes (whoosh, riser, Kenney ui/click1, jingle/nes03); 300+ effects in 6 groups; unknown name refused');

const th = await call('make_thumbnail', { url: fx.result.url, at: 1, text: 'BU SƏHVİ ETMƏYİN!' });
const tj = info(local(th.url)).streams[0];
assert.equal(`${tj.width}x${tj.height}`, '1280x720');
assert.ok(th.url.endsWith('.jpg') && fs.statSync(local(th.url)).size < 2_000_000);
ok('YouTube thumbnail 1280x720 jpg from a video frame with text');

r = await call('load_video', { url: 'http://127.0.0.1:4795/long.mp4' });
assert.match(r.error || (await wait(r)).result.error, /min of loading is left|Daily limit/);
ok('daily limit of loaded minutes');

const u2 = new Client({ name: 't2', version: '1' });
await u2.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3751/mcp'), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': LCU } } }));
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=3', '-f', 'lavfi', '-i', 'sine=d=3', '-shortest', '-pix_fmt', 'yuv420p', `${D}-lcup/${LCU}/9a8b7c6d-1111-2222-3333-444455556666__9a8b7c6d-1111-2222-3333-444455556666-my clip.mp4`]);
const ucall = async (name, args) => { const x = await u2.callTool({ name, arguments: args }); const tx = x.content[0].text; return x.isError ? { error: tx } : JSON.parse(tx); };
let up = await ucall('my_uploads', {});
assert.deepEqual(up.files.map((f) => f.name), ['my clip.mp4', 'old song.mp3'], JSON.stringify(up));
up = await ucall('my_uploads', { name: 'my clip.mp4' });
assert.ok(up.ok && up.seconds > 2.5 && up.size === '640x360', JSON.stringify(up));
assert.equal(fs.statSync(`${D}/users/${up.url.split('/files/')[1]}`).size, fs.statSync(`${D}-lcup/${LCU}/9a8b7c6d-1111-2222-3333-444455556666__9a8b7c6d-1111-2222-3333-444455556666-my clip.mp4`).size);
assert.ok((await ucall('my_uploads', { name: '../someoneelse' })).error);
assert.equal((await call('my_uploads', {})).error ? 'refused' : 'listed', 'refused', 'a non-LibreChat id cannot list uploads');
ok("chat uploads: listed newest first with their real names, copied into the chat as a usable link; other users' folders unreachable");

{
  const heard = [['Salam,', 0, 0.4], ['velografi', 0.5, 1.1], ['studiya', 1.2, 1.7], ['yoxlaması.', 1.8, 2.5]].map(([word, start, end]) => ({ word, start, end }));
  const al = alignWords('Salam! Velorafy Studio yoxlaması.', heard);
  assert.deepEqual(al.map((w) => w.word), ['Salam!', 'Velorafy', 'Studio', 'yoxlaması.']);
  assert.deepEqual(al.map((w) => w.start), [0, 0.5, 1.2, 1.8]);
  const gap = alignWords('Bu gün Velorafy ilə video hazırlayın', [['Bu', 0, 0.2], ['hazırlayın', 3, 3.6]].map(([word, start, end]) => ({ word, start, end })));
  assert.equal(gap.length, 6);
  assert.ok(gap.every((w, i) => i === 0 || w.start >= gap[i - 1].start), 'times in order');
  assert.ok(gap[2].start > 0.2 && gap[2].end < 3, 'missing words spread between neighbours');
  assert.equal(spokenText('Velorafy Studio, velorafy.com', [{ word: 'Velorafy', as: 'Velorafay' }]), 'Velorafay Studio, Velorafay.com');
  ok('captions show the script words with heard times (brand names spelled right); pronunciation list changes only the spoken text');
}

console.log(`ALL ${n} CLIP CHECKS PASSED`);
process.exit(0);
