// make_map_video / map_lookup through the MCP: lookups, a real render, errors, stop, use as a make_video scene.
// Needs the map data (MAP_DATA_DIR, in the Docker image at /opt/mapdata) and python3 with numpy, scipy, Pillow.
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
const D = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-map-data`;
fs.rmSync(D, { recursive: true, force: true });
const PUB = 'http://127.0.0.1:3716';
const hash = (u) => crypto.createHmac('sha256', 'testsecret').update(u).digest('hex').slice(0, 24);
const media = (u) => path.join(D, 'users', hash(u), 'media');
const fileOf = (u, link) => path.join(media(u), link.split('/').pop());

const env = { ...process.env, PORT: '3716', MCP_SHARED_SECRET: 'testsecret', DATA_DIR: D, PUBLIC_BASE_URL: PUB, EDITS_PER_DAY: '5', MAP_WORKERS: '2' };
let log = '';
const srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
process.on('exit', (c) => {
  srv.kill();
  if (c) console.log('--- server log ---\n' + log.slice(-3000));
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
  let j = null;
  try {
    j = JSON.parse(text);
  } catch {}
  return { err: r.isError ? text : null, j };
};
const until = async (c, j) => {
  while (j.state === 'queued' || j.state === 'running') j = (await call(c, 'job_status', { job_id: j.job_id, wait_seconds: 30 })).j;
  return j;
};
const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]));
// counts render.py processes by reading /proc (the image has no pgrep)
const renderers = () => {
  let n = 0;
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      if (fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').includes('mapvideo/render.py')) n++;
    } catch {}
  }
  return n;
};

const A = await conn('alice');
const names = (await A.listTools()).tools.map((t) => t.name);
for (const t of ['map_lookup', 'make_map_video']) assert.ok(names.includes(t), t);
ok('map tools are listed');

// lookup: data years and the names to match
let r = await call(A, 'map_lookup', { query: 'ottoman', from_year: 1400, to_year: 1700 });
assert.equal(r.err, null, r.err);
for (const y of [1400, 1492, 1530, 1600, 1700]) assert.ok(r.j.years_in_range.includes(y), `year ${y}`);
assert.ok(r.j.matches.every((m) => m.states.some((s) => s.name === 'Ottoman Empire')), 'Ottoman Empire in every year');
assert.ok(r.j.dataset_years.includes(-323) && r.j.dataset_years.includes(1279));
ok(`map_lookup: ${r.j.years_in_range.length} data years 1400-1700, Ottoman Empire found in each`);

r = await call(A, 'map_lookup', { region_of: { match: ['Mongol Empire'], year: 1279 }, lookup_year: 1200 });
assert.equal(r.err, null, r.err);
const held = r.j.region.states.map((s) => s.name);
for (const s of ['Mongol Empire', 'Song Empire', 'Khwarazmian dynasty', 'Xixia']) assert.ok(held.includes(s), s);
ok(`map_lookup region_of: the Mongol land of 1279 held ${held.length} states of 1200 (Song, Khwarazm, Xixia, ...)`);

r = await call(A, 'map_lookup', { region_of: { match: ['Mongol Empire'], year: 1250 } });
assert.match(r.err, /no border data for 1250/);
ok('map_lookup: a year without data is a clear error');

// a real render: 1:1, 720p, 12 s
const before = Date.now();
r = await call(A, 'make_map_video', {
  title: 'Osmanlı İmperiyası', subtitle: 'Böyümə 1400–1600', start_year: 1400, end_year: 1600, seconds: 12, format: '1:1',
  match: ['Ottoman Empire'], exclude: ['Bulgar Khanate'], vassals: ['Crimean Khanate'], color: '#c0392b',
  cities: [{ name: 'İstanbul', lon: 28.98, lat: 41.01, year: 1453 }], events: [{ year: 1453, text: 'İstanbulun fəthi' }],
  legend: { main: 'Osmanlı', vassal: 'Vassallar' },
});
assert.equal(r.err, null, r.err);
let j = await until(A, r.j);
assert.equal(j.state, 'done', JSON.stringify(j));
assert.match(j.result.url, /\/media\/map-\d+-[0-9a-f]+\.mp4$/);
assert.deepEqual(j.result.data_years, [1400, 1492, 1500, 1530, 1600]);
const mapFile = fileOf('alice', j.result.url);
const info = probe(mapFile);
const v = info.streams.find((s) => s.codec_type === 'video');
assert.equal(v.width, 720);
assert.equal(v.height, 720);
assert.equal(v.pix_fmt, 'yuv420p');
assert.ok(!info.streams.some((s) => s.codec_type === 'audio'), 'silent');
assert.ok(Math.abs(Number(info.format.duration) - 12) < 0.2, info.format.duration);
assert.ok(!fs.readdirSync(path.join(D, 'tmp')).some((x) => x.startsWith('map-')), 'work folder removed');
ok(`make_map_video: 720x720, 12 s, silent H.264 in ${Math.round((Date.now() - before) / 1000)} s`);

// the map as a scene of make_video, with music
execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=330:d=3', '-ac', '2', path.join(media('alice'), 'music-1.mp3')]);
r = await call(A, 'make_video', { scenes: [{ url: j.result.url }], format: '1:1', music_url: `${PUB}/files/${hash('alice')}/media/music-1.mp3` });
assert.equal(r.err, null, r.err);
const e = await until(A, r.j);
assert.equal(e.state, 'done', JSON.stringify(e));
assert.ok(probe(fileOf('alice', e.result.url)).streams.some((s) => s.codec_type === 'audio'));
ok('the map is a make_video scene (music added)');

// errors the user can fix come back as the job's error, and the edit is given back
r = await call(A, 'make_map_video', { start_year: 1400, end_year: 1600, match: ['Atlantis'], seconds: 12 });
j = await until(A, r.j);
assert.equal(j.state, 'failed');
assert.match(j.result.error, /nothing in the border data matches/);
r = await call(A, 'make_map_video', { start_year: 1600, end_year: 1400, match: ['Ottoman Empire'] });
assert.match(r.err, /end_year must be after start_year/);
r = await call(A, 'make_map_video', { start_year: 1400, end_year: 1600, match: ['Ottoman Empire'], seconds: 12, snapshots: [1400, 1450] });
j = await until(A, r.j);
assert.match(j.result.error, /no year 1450/);
ok('wrong name / years / snapshot: clear errors');

// stop: the renderer and its workers end, no file is left
r = await call(A, 'make_map_video', { start_year: 1400, end_year: 1700, match: ['Ottoman Empire'], seconds: 120, quality: '1080p', wait_seconds: 0 });
for (let i = 0; i < 100; i++) {
  const s = (await call(A, 'job_status', { job_id: r.j.job_id, wait_seconds: 0 })).j;
  if (s.state === 'running' && s.progress_percent > 0) break;
  await new Promise((res) => setTimeout(res, 300));
}
assert.ok(renderers() > 0, 'renderer running');
const c = await call(A, 'cancel_job', { job_id: r.j.job_id });
assert.equal(c.j.state, 'cancelled');
for (let i = 0; i < 30 && renderers() > 0; i++) await new Promise((res) => setTimeout(res, 200));
assert.equal(renderers(), 0, 'no renderer process left');
await new Promise((res) => setTimeout(res, 300));
assert.ok(!fs.readdirSync(media('alice')).some((x) => x.startsWith('map-') && x !== path.basename(mapFile)), 'no partial file');
ok('cancel_job stops the renderer and all its workers');

// daily limit counts map videos like edits (5 a day here): 2 done + failed ones given back + cancelled one given back
const p = (await call(A, 'my_plan', {})).j;
assert.equal(p.left_today.edit, 3);
ok('map videos count in the daily edit limit; failed/cancelled ones are given back');
process.exit(0);
