// Free stock clips/photos (Pixabay) against a fake Pixabay: shape filter, quality pick, files saved locally,
// 24 h cache, key never shown, daily limit, clip usable in make_video, tool hidden without a key.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.chdir(new URL('..', import.meta.url).pathname);
let n = 0;
const ok = (m) => console.log(`ok ${++n} - ${m}`);
const DATA = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-stock-data`;
fs.rmSync(DATA, { recursive: true, force: true });
const FIX = `${DATA}-fix`;
fs.mkdirSync(FIX, { recursive: true });
const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
ff(['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=2', '-pix_fmt', 'yuv420p', `${FIX}/h360.mp4`]);
ff(['-f', 'lavfi', '-i', 'testsrc=size=960x540:rate=25:duration=2', '-pix_fmt', 'yuv420p', `${FIX}/h540.mp4`]);
ff(['-f', 'lavfi', '-i', 'testsrc=size=540x960:rate=25:duration=2', '-pix_fmt', 'yuv420p', `${FIX}/v540.mp4`]);
ff(['-f', 'lavfi', '-i', 'testsrc=size=1280x720:duration=1', '-frames:v', '1', `${FIX}/p.jpg`]);

// fake Pixabay
const P = 'http://127.0.0.1:4781';
const calls = [];
const fake = express();
const vid = (id, w, h, file, duration) => ({
  id, duration, tags: 'city, night', user: 'someone', pageURL: `https://pixabay.com/videos/${id}/`,
  videos: { large: { url: '', width: 0, height: 0, size: 0 }, medium: { url: `${P}/f/${file}`, width: w * 2, height: h * 2 }, small: { url: `${P}/f/${file}`, width: w, height: h }, tiny: { url: `${P}/f/${file}`, width: w, height: h } },
});
fake.get('/api/videos/', (req, res) => {
  calls.push(req.query);
  if (req.query.key !== 'pix-test') return res.status(400).send('[ERROR 400] "key" is invalid');
  const off = { ...vid(4, 540, 960, 'v540.mp4', 6), tags: 'flower, garden, spring' }; // popular but unrelated
  res.json({ total: 4, totalHits: 4, hits: [off, vid(1, 640, 360, 'h360.mp4', 12), vid(2, 960, 540, 'h540.mp4', 40), vid(3, 540, 960, 'v540.mp4', 8)] });
});
fake.get('/api/', (req, res) => {
  calls.push(req.query);
  res.json({ total: 1, totalHits: 1, hits: [{ id: 9, tags: 'office', user: 'x', pageURL: 'https://pixabay.com/photos/9/', imageWidth: 1280, imageHeight: 720, largeImageURL: `${P}/f/p.jpg` }] });
});
fake.use('/f', express.static(FIX));
await new Promise((r) => fake.listen(4781, '127.0.0.1', r));

const base = { ...process.env, MCP_SHARED_SECRET: 'testsecret', DATA_DIR: DATA, CLEANUP_DELAY_MS: '999999999', STOCK_TEST_HOSTS: '127.0.0.1:4781' };
const servers = [];
let log = '';
async function start(port, extra) {
  const srv = spawn(process.execPath, ['server.js'], { env: { ...base, PORT: String(port), EGRESS_PORT: String(port + 20), PUBLIC_BASE_URL: `http://127.0.0.1:${port}`, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  let l = '';
  srv.stdout.on('data', (d) => ((l += d), (log += d)));
  srv.stderr.on('data', (d) => ((l += d), (log += d)));
  servers.push(srv);
  for (let i = 0; i < 80 && !l.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': 'alice' } } }));
  return c;
}
process.on('exit', (c) => { servers.forEach((s) => s.kill()); if (c) console.log('--- server log ---\n' + log.slice(-2000)); });
const call = async (c, name, args) => {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content.find((x) => x.type === 'text')?.text || '';
  return { err: r.isError ? text : null, j: r.isError ? null : JSON.parse(text), text };
};

const off = await start(3741, {});
assert.ok(!(await off.listTools()).tools.some((t) => t.name === 'find_stock'));
ok('no Pixabay key -> no find_stock tool');

const c = await start(3742, { PIXABAY_API_KEY: 'pix-test', PIXABAY_BASE_URL: `${P}/api`, STOCK_SEARCHES_PER_DAY: '4' });
assert.ok((await c.listTools()).tools.some((t) => t.name === 'find_stock'));

let r = await call(c, 'find_stock', { query: 'city night', orientation: 'vertical', count: 1 });
assert.equal(r.j.ok, true, r.text);
assert.equal(r.j.results.length, 1);
assert.equal(r.j.results[0].height, 960, 'the vertical clip comes first');
assert.ok(!r.text.includes('pix-test'), 'key must not be shown');
assert.equal(calls.at(-1).key, 'pix-test');
assert.equal(calls.at(-1).safesearch, 'true');
assert.notEqual(r.j.results[0].tags, 'flower, garden, spring');
ok('unrelated popular clip (tags without the search words) skipped; vertical asked -> the vertical clip; key sent to Pixabay, not shown to the agent; safe search on');

const api0 = calls.length;
r = await call(c, 'find_stock', { query: 'city night', orientation: 'vertical', count: 3, max_seconds: 30 });
assert.equal(calls.length, api0, 'same search must come from the 24 h cache');
assert.deepEqual(r.j.results.map((x) => x.seconds), [8, 12], '40 s clip is over max_seconds');
assert.ok(r.j.results[1].other_shape, 'a horizontal clip is marked as another shape');
assert.ok(!r.j.results[0].other_shape);
ok('same search served from the cache; too long clip skipped; other shapes added when too few, and marked');

const local = `${DATA}/users`;
const files = fs.readdirSync(local, { recursive: true }).filter((f) => String(f).includes('stock-'));
assert.ok(files.length >= 3, 'clips are saved on the server (Pixabay does not allow hotlinking)');
const res = await fetch(r.j.results[0].url);
assert.equal(res.status, 200);
ok('clips saved on our server and served from our own links');

r = await call(c, 'find_stock', { query: 'office', kind: 'photo', orientation: 'horizontal' });
assert.equal(r.j.ok, true, r.text);
assert.equal(calls.at(-1).image_type, 'photo');
assert.ok(calls.some((q) => q.orientation === 'horizontal' && q.image_type === 'photo'));
const v = r.j.results[0].url;
ok('photo search');

const m = await call(c, 'make_video', { scenes: [{ url: (await call(c, 'find_stock', { query: 'city night', orientation: 'vertical', count: 1 })).j.results[0].url, seconds: 1.5 }, { url: v, seconds: 1 }], format: '9:16', wait_seconds: 120 });
assert.equal(m.j?.state, 'done', m.text);
ok('a stock clip and a stock photo edited into a 9:16 video');

r = await call(c, 'find_stock', { query: 'city night' });
assert.ok(r.err && /Daily limit of stock searches/.test(r.err), r.text);
ok('daily stock search limit');

console.log(`ALL ${n} STOCK CHECKS PASSED`);
process.exit(0);
