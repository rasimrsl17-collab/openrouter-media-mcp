// Edit queue: with one lane, a short job of another user goes before a long job queued earlier, a queued job
// tells its place and an estimate, and every job still finishes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.chdir(new URL('..', import.meta.url).pathname);
let n = 0;
const ok = (m) => console.log(`ok ${++n} - ${m}`);
const D = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-queue-data`;
fs.rmSync(D, { recursive: true, force: true });
const env = { ...process.env, PORT: '3761', EGRESS_PORT: '3781', MCP_SHARED_SECRET: 'testsecret', DATA_DIR: D, PUBLIC_BASE_URL: 'http://127.0.0.1:3761', EDIT_PARALLEL: '1', CLEANUP_DELAY_MS: '999999999' };
let log = '';
const srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
process.on('exit', (c) => { srv.kill(); if (c) console.log('--- server log ---\n' + log.slice(-2000)); });
for (let i = 0; i < 80 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));

const client = async (uid) => {
  const c = new Client({ name: uid, version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3761/mcp'), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': uid } } }));
  return async (name, args) => JSON.parse((await c.callTool({ name, arguments: args })).content[0].text);
};
const A = await client('alice');
const B = await client('bob');
const long = { scenes: Array.from({ length: 6 }, (_, i) => ({ color: `#20${i}040`, seconds: 5, text: `Uzun ${i}` })), wait_seconds: 0 };

const a1 = await A('make_video', long); // starts at once (one lane)
const a2 = await A('make_video', long); // queued
const b1 = await B('make_video', { scenes: [{ color: '#402020', seconds: 2 }], wait_seconds: 0 }); // queued after a2
assert.equal(a1.state, 'running');
const sa2 = await A('job_status', { job_id: a2.job_id, wait_seconds: 0 });
const sb1 = await B('job_status', { job_id: b1.job_id, wait_seconds: 0 });
assert.equal(sb1.queue_position, 1, JSON.stringify(sb1));
assert.equal(sa2.queue_position, 2, JSON.stringify(sa2));
assert.ok(sb1.ready_in_seconds > 0 && sa2.ready_in_seconds > sb1.ready_in_seconds, JSON.stringify([sa2, sb1]));
ok('queued jobs: the short job of another user is first in line; places and time estimates are given');

const wait = async (call, j) => {
  while (j.state === 'queued' || j.state === 'running') j = await call('job_status', { job_id: j.job_id, wait_seconds: 20 });
  return j;
};
const [ra1, ra2, rb1] = await Promise.all([wait(A, a1), wait(A, a2), wait(B, b1)]);
for (const r of [ra1, ra2, rb1]) assert.equal(r.state, 'done', JSON.stringify(r));
const jobs = JSON.parse(JSON.stringify([ra2, rb1]));
assert.ok(jobs.every((x) => x.result.ok));
ok('all jobs finish');
console.log(`ALL ${n} QUEUE CHECKS PASSED`);
process.exit(0);
