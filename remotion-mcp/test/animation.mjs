// make_animation through the MCP: listed, a real render (length, size, no sound), 16:9 size, spec errors.
// Needs python3 with Pillow and ffmpeg.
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
const D = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-anim-data`;
fs.rmSync(D, { recursive: true, force: true });
const PUB = 'http://127.0.0.1:3717';
const hash = (u) => crypto.createHmac('sha256', 'testsecret').update(u).digest('hex').slice(0, 24);
const fileOf = (u, link) => path.join(D, 'users', hash(u), 'media', link.split('/').pop());
const env = { ...process.env, PORT: '3717', MCP_SHARED_SECRET: 'testsecret', DATA_DIR: D, PUBLIC_BASE_URL: PUB, EDITS_PER_DAY: '5', MAP_WORKERS: '2' };
let log = '';
const srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
process.on('exit', (c) => {
  srv.kill();
  if (c) console.log('--- server log ---\n' + log.slice(-3000));
});
for (let i = 0; i < 50 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
const c = new Client({ name: 't', version: '1' });
await c.connect(new StreamableHTTPClientTransport(new URL(`${PUB}/mcp`), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': 'animuser' } } }));
const call = async (name, args) => {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content.find((x) => x.type === 'text')?.text || '';
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { err: r.isError ? text : null, j };
};
const until = async (j) => {
  while (j.state === 'queued' || j.state === 'running') j = (await call('job_status', { job_id: j.job_id, wait_seconds: 30 })).j;
  return j;
};
const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]));

const names = (await c.listTools()).tools.map((t) => t.name);
assert.ok(names.includes('make_animation'));
ok('make_animation is listed');

const spec = { scenes: [
  { seconds: 3, items: [{ type: 'text', text: 'Radiator vs floor', y: 0.2, enter: 'pop' }, { type: 'icon', name: 'radiator', x: 0.3, size: 0.3 },
    { type: 'icon', name: 'floor_heat', x: 0.7, size: 0.3, enter: 'grow' }] },
  { seconds: 3, items: [{ type: 'fill', w: 0.8, h: 1.2, level: 1, enter: 'grow' }, { type: 'heat', w: 0.6, h: 0.8 },
    { type: 'counter', start: 16, end: 22, suffix: '°C', y: 0.15 }, { type: 'arrow', x: 0.2, y: 0.8, x2: 0.2, y2: 0.4, enter: 'draw' },
    { type: 'bar', label: 'Cost', value: 60, y: 0.9 }, { type: 'emoji_row', name: 'coin', count: 4, filled: 2, y: 0.05 }] },
] };
let r = await call('make_animation', { ...spec, wait_seconds: 0 });
assert.equal(r.err, null, r.err);
let j = await until(r.j);
assert.equal(j.state, 'done', JSON.stringify(j));
assert.ok(j.result.ok && /anim-/.test(j.result.url));
assert.match(j.next, /make_video/);
const p = probe(fileOf('animuser', j.result.url));
assert.equal(p.streams.filter((s) => s.codec_type === 'video').length, 1);
assert.equal(p.streams.filter((s) => s.codec_type === 'audio').length, 0);
assert.equal(`${p.streams[0].width}x${p.streams[0].height}`, '720x1280');
assert.ok(Math.abs(Number(p.format.duration) - 6) < 0.1, p.format.duration);
ok(`real render: 6 s 720x1280 silent mp4 (${p.format.duration} s)`);

r = await call('make_animation', { format: '16:9', scenes: [{ seconds: 2, items: [{ type: 'text', text: 'Wide' }] }] });
j = await until(r.j);
const p2 = probe(fileOf('animuser', j.result.url));
assert.equal(`${p2.streams[0].width}x${p2.streams[0].height}`, '1280x720');
ok('16:9 is 1280x720');

r = await call('make_animation', { scenes: [{ seconds: 2, items: [{ type: 'text', text: '' }] }] });
j = r.err ? null : await until(r.j);
assert.ok(r.err || j.state === 'failed', 'empty text refused');
assert.match(r.err || JSON.stringify(j.result || j.error), /text is empty/);
assert.match(j ? j.next : 'make_animation', /make_animation/);
ok('a spec problem comes back as a fixable message');

r = await call('make_animation', { scenes: [{ seconds: 2, items: [{ type: 'arrow' }] }] });
j = r.err ? null : await until(r.j);
assert.match(r.err || JSON.stringify(j.result || j.error), /x2/);
ok('arrow without end point is refused with the field name');

process.exit(0);
