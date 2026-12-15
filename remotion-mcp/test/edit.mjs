// make_video / extend_audio through the MCP (no AI calls): own files only, limits, output, cancel, retention.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.chdir(new URL('..', import.meta.url).pathname);
let n = 0;
const ok = (m) => console.log(`ok ${++n} - ${m}`);
// TEST_DATA_ROOT: put the data dir on another disk than /tmp (CI: a Docker volume) to catch cross-disk bugs
const D = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-edit-data`;
fs.rmSync(D, { recursive: true, force: true });
const PUB = 'http://127.0.0.1:3714';
const hash = (u) => crypto.createHmac('sha256', 'testsecret').update(u).digest('hex').slice(0, 24);
const media = (u) => path.join(D, 'users', hash(u), 'media');
const url = (u, name) => `${PUB}/files/${hash(u)}/media/${name}`;
const make = (file, args) => execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args, file]);

// the user's own files, as the AI tools would have saved them
fs.mkdirSync(media('alice'), { recursive: true });
make(path.join(media('alice'), 'img-1.webp'), ['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:d=1', '-frames:v', '1']);
make(path.join(media('alice'), 'clip-1.mp4'), ['-f', 'lavfi', '-i', 'testsrc2=s=640x480:r=24:d=5', '-f', 'lavfi', '-i', 'sine=f=300:d=5', '-shortest']);
make(path.join(media('alice'), 'music-1.mp3'), ['-f', 'lavfi', '-i', 'sine=f=330:d=3', '-ac', '2']);
make(path.join(media('alice'), 'voice-1.wav'), ['-f', 'lavfi', '-i', 'sine=f=500:d=2']);
// an old file for the retention check
fs.writeFileSync(path.join(media('alice'), 'old.png'), 'x');
const old = new Date(Date.now() - 20 * 86400000);
fs.utimesSync(path.join(media('alice'), 'old.png'), old, old);

// a small web site for read_website / import_media
import http from 'node:http';
const PNG = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', '-f', 'image2', '-c:v', 'png', '-']);
const site = http.createServer((req, res) => {
  if (req.url === '/') {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    return res.end(`<html lang="az"><head><title>Velorafy — AI söhbət</title><meta name="description" content="Bütün AI modelləri bir yerdə">
<meta property="og:image" content="/hero.png"></head><body><script>var x=1</script><h1>Bütün AI modelləri</h1><h2>Qiymət: 9 AZN</h2>
<p>Sənin dilində &amp; sürətli.</p><img src="/hero.png"><img src="/logo.svg"><a href="/pricing">Qiymətlər</a></body></html>`);
  }
  if (req.url === '/hero.png') return res.end(PNG);
  if (req.url === '/page.html') return res.end('<html></html>');
  res.statusCode = 404;
  res.end();
});
await new Promise((r) => site.listen(8767, '127.0.0.1', r));
const env = { ...process.env, PORT: '3714', MCP_SHARED_SECRET: 'testsecret', DATA_DIR: D, PUBLIC_BASE_URL: PUB, CLEANUP_DELAY_MS: '1500', EDITS_PER_DAY: '6', WEB_TEST_HOSTS: '127.0.0.1:8767' };
let log = '';
const srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
process.on('exit', (c) => {
  srv.kill();
  if (c) console.log('--- server log ---\n' + log.slice(-2000));
});
for (let i = 0; i < 50 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));

async function conn(user) {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${PUB}/mcp`), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': user } } }));
  return c;
}
const call = async (c, name, args) => {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content.find((x) => x.type === 'text')?.text || '';
  return { err: r.isError ? text : null, j: r.isError ? null : JSON.parse(text) };
};
const until = async (c, j) => {
  while (j.state === 'queued' || j.state === 'running') j = (await call(c, 'job_status', { job_id: j.job_id, wait_seconds: 30 })).j;
  return j;
};
const A = await conn('alice');
const B = await conn('bob');

const names = (await A.listTools()).tools.map((t) => t.name);
for (const t of ['studio_guide', 'make_video', 'extend_audio', 'job_status', 'cancel_job', 'generate_image', 'get_media_info']) assert.ok(names.includes(t), t);
for (const t of ['create_project', 'write_files', 'render_video', 'render_still', 'check_project', 'remotion_guide']) assert.ok(!names.includes(t), t);
ok(`tools: ${names.length}, no Remotion tools`);

const t0 = Date.now();
let r = await call(A, 'make_video', {
  format: '9:16',
  scenes: [
    { color: '#0b1020', seconds: 2, text: 'Velorafy — bütün AI modelləri bir yerdə', text_position: 'center' },
    { url: url('alice', 'img-1.webp'), seconds: 3, text: 'Sənin dilində' },
    { url: url('alice', 'clip-1.mp4'), start: 1 },
  ],
  music_url: url('alice', 'music-1.mp3'),
  voice_url: url('alice', 'voice-1.wav'),
  voice_start: 1,
  wait_seconds: 120,
});
assert.ok(!r.err, r.err);
let j = await until(A, r.j);
assert.equal(j.state, 'done', JSON.stringify(j));
assert.equal(j.result.seconds, 9);
assert.equal(j.result.size, '720x1280'); // 720p by default (fast)
const out = '/tmp/rm-edit.mp4';
const res = await fetch(j.result.url);
assert.equal(res.status, 200);
fs.writeFileSync(out, Buffer.from(await res.arrayBuffer()));
const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', out]));
const v = info.streams.find((s) => s.codec_type === 'video');
assert.equal(`${v.width}x${v.height}`, '720x1280');
assert.ok(info.streams.some((s) => s.codec_type === 'audio'));
assert.ok(Math.abs(Number(info.format.duration) - 9) < 0.3, info.format.duration);
ok(`colour + picture + clip (cut from 1 s) + text + music + voice -> 9 s 720x1280 (default size) with sound in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

// without music and voice (the joined file is moved, possibly across file systems: temp dir vs data volume)
r = await call(A, 'make_video', { format: '16:9', quality: '1080p', scenes: [{ color: '#101a2b', seconds: 2, text: 'Başlıq' }, { url: url('alice', 'img-1.webp'), seconds: 2 }], wait_seconds: 60 });
j = await until(A, r.j);
assert.equal(j.state, 'done', JSON.stringify(j));
assert.equal((await fetch(j.result.url)).status, 200);
assert.equal(j.result.size, '1920x1080');
ok('video without music/voice (16:9, 1080p when asked) is saved');

r = await call(B, 'make_video', { scenes: [{ url: url('alice', 'img-1.webp') }] });
assert.ok(r.err && /not a file made in this chat/.test(r.err), r.err);
r = await call(A, 'make_video', { scenes: [{ url: 'https://example.com/a.png' }] });
assert.ok(r.err && /not a file made in this chat/.test(r.err), r.err);
r = await call(A, 'make_video', { scenes: [{ url: url('alice', '../ledger.json') }] });
assert.ok(r.err, 'path trick refused');
ok("another user's file, a foreign link and a path trick are refused");

r = await call(A, 'make_video', { scenes: Array.from({ length: 4 }, () => ({ color: '#000000', seconds: 600 })) });
assert.ok(r.err && /longest is 1800 s/.test(r.err), r.err);
ok('more than 30 minutes is refused');

r = await call(A, 'extend_audio', { url: url('alice', 'music-1.mp3'), seconds: 20, wait_seconds: 60 });
j = await until(A, r.j);
assert.equal(j.state, 'done', JSON.stringify(j));
fs.writeFileSync('/tmp/rm-long.mp3', Buffer.from(await (await fetch(j.result.url)).arrayBuffer()));
const li = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', '/tmp/rm-long.mp3']));
assert.ok(Math.abs(Number(li.format.duration) - 20) < 0.5, li.format.duration);
ok('extend_audio: 3 s music -> 20 s track');

r = await call(A, 'make_video', { scenes: Array.from({ length: 30 }, () => ({ url: url('alice', 'img-1.webp'), seconds: 5 })), wait_seconds: 0 });
const c = await call(A, 'cancel_job', { job_id: r.j.job_id });
j = await until(A, c.j);
assert.equal(j.state, 'cancelled', JSON.stringify(j));
ok('a long edit can be cancelled');

// daily limit: 6 per day in this test: 2 used, the cancelled one given back, 4 more
for (let i = 0; i < 4; i++) await until(A, (await call(A, 'make_video', { scenes: [{ color: '#111111', seconds: 0.5 }], wait_seconds: 30 })).j);
r = await call(A, 'make_video', { scenes: [{ color: '#111111', seconds: 0.5 }] });
assert.ok(r.err && /Daily limit of edited videos/.test(r.err), r.err);
ok('daily limit of edits');

let w = await call(A, 'read_website', { url: 'http://127.0.0.1:8767/' });
assert.ok(!w.err, w.err);
assert.equal(w.j.title, 'Velorafy — AI söhbət');
assert.equal(w.j.description, 'Bütün AI modelləri bir yerdə');
assert.equal(w.j.language, 'az');
assert.ok(w.j.headings.includes('h2: Qiymət: 9 AZN'), JSON.stringify(w.j.headings));
assert.ok(w.j.text.includes('Sənin dilində & sürətli.') && !w.j.text.includes('var x'), w.j.text);
assert.deepEqual(w.j.images, ['http://127.0.0.1:8767/hero.png']);
assert.equal(w.j.links[0].url, 'http://127.0.0.1:8767/pricing');
w = await call(A, 'import_media', { url: w.j.images[0] });
assert.ok(w.j.url.endsWith('.png') && w.j.width === 64, JSON.stringify(w));
const imp = w.j.url;
w = await call(A, 'import_media', { url: 'http://127.0.0.1:8767/page.html' });
assert.ok(w.err && /not a png\/jpg\/webp/.test(w.err), w.err);
w = await call(A, 'read_website', { url: 'http://169.254.169.254/latest/meta-data/' });
assert.ok(w.err && /internal address/.test(w.err), w.err);
ok('read_website: title, description, headings, text, pictures, links; import_media saves a site picture; html and internal addresses refused');
r = await call(A, 'make_video', { scenes: [{ url: imp, seconds: 1, text: 'Velorafy' }], wait_seconds: 60 });
assert.ok(r.err && /Daily limit/.test(r.err), 'edit limit already reached in this test');

assert.ok(!fs.existsSync(path.join(media('alice'), 'old.png')), 'old file removed');
assert.ok(fs.existsSync(path.join(media('alice'), 'img-1.webp')), 'recent file kept');
ok('files older than 14 days are removed, recent ones kept');

console.log(`ALL ${n} EDIT CHECKS PASSED`);
process.exit(0);
