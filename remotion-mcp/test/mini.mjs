// $1 Studio Mini pack: a model-list LiteLLM customer whose billing tier is "mini".
// Every paid AI kind is refused (picture, music, voice, speech-to-text, AI video), even with TRIAL_KINDS set;
// my_plan says mini, 60 s; a 70 s video is refused and a 50 s one is made; a free trial user still gets trial kinds.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { start, customers, seen } from './mock.mjs';

process.chdir(new URL('..', import.meta.url).pathname);
let n = 0;
const ok = (m) => console.log(`ok ${++n} - ${m}`);
customers.set('mini-1', { spend: 0, max_budget: 1.5, models: ['glm-5.3-flash', 'gemma-3-4b-it'] });
customers.set('trial-1', { spend: 0, max_budget: 0.3, models: ['gemma-3-4b-it', 'gpt-6-luna-pro'] });
customers.set('paid-1', { spend: 0, max_budget: 3.5 });
await start();
const PACKS = { 'mini-1': 'mini', 'trial-1': 'starter', 'paid-1': 'starter' };
const billing = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.headers['x-studio-key'] !== 'tierkey') return res.writeHead(403).end();
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ tier: PACKS[u.searchParams.get('uid')] || 'starter' }));
});
await new Promise((r) => billing.listen(3798, '127.0.0.1', r));

const D = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-mini-data`;
fs.rmSync(D, { recursive: true, force: true });
const env = { ...process.env, PORT: '3763', MCP_SHARED_SECRET: 'testsecret', DATA_DIR: D, PUBLIC_BASE_URL: 'http://127.0.0.1:3763',
  LITELLM_URL: 'http://127.0.0.1:4778', LITELLM_MEDIA_KEY: 'media-key', LITELLM_ADMIN_KEY: 'admin-key', OPENROUTER_API_KEY: 'or-key',
  OPENROUTER_BASE_URL: 'http://127.0.0.1:4777', VIDEO_MODELS: 'google/veo-3.1-lite', TTS_MODELS: 'google/gemini-3.8-flash-tts',
  BILLING_TIER_URL: 'http://127.0.0.1:3798/tier', BILLING_TIER_KEY: 'tierkey', TOPUP_URL: 'https://example.test/pricing',
  TRIAL_KINDS: 'image,speech,stt', EDIT_PARALLEL: '1', CLEANUP_DELAY_MS: '999999999' };
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) delete env[k];
let log = '';
const srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
process.on('exit', (c) => { srv.kill(); billing.close(); if (c) console.log('--- server log ---\n' + log.slice(-3000)); process.exit(c); });
for (let i = 0; i < 80 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));

const conn = async (uid) => {
  const c = new Client({ name: uid, version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3763/mcp'), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': uid } } }));
  return async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args });
    const t = r.content?.map((x) => x.text).join('\n') || '';
    let j; try { j = JSON.parse(t); } catch { j = { text: t }; }
    return { err: Boolean(r.isError), ...j, raw: t };
  };
};
const M = await conn('mini-1');
const before = seen.length;
for (const [tool, args] of [
  ['generate_image', { prompt: 'a red apple' }],
  ['generate_music', { prompt: 'calm piano' }],
  ['generate_speech', { text: 'Hello there.' }],
  ['generate_video', { prompt: 'waves', duration: 5, wait_seconds: 1 }],
]) {
  const r = await M(tool, args);
  assert.match(r.raw, /not part of the Studio Mini pack/, `${tool}: ${r.raw}`);
}
assert.equal(seen.length, before, 'no call reached OpenRouter or LiteLLM media');
assert.equal(customers.get('mini-1').spend, 0);
ok('mini: picture, music, voice and AI video refused; nothing sent to a provider, nothing charged');

let p = await M('my_plan');
assert.equal(p.pack, 'Studio Mini', p.raw);
assert.equal(p.longest_video_seconds, 60);
assert.equal(p.ai_media, false);
assert.equal(p.hd_1080p, false);
assert.equal(p.social_posting, false);
ok('mini: my_plan = Studio Mini, 60 s, 720p, no AI media, no posting');

let r = await M('make_video', { scenes: [{ color: '#202040', seconds: 70 }], wait_seconds: 0 });
assert.match(r.raw, /60|1 min/, r.raw);
assert.equal(r.job_id, undefined, r.raw);
ok('mini: 70 s video refused: ' + r.raw.slice(0, 120));
r = await M('make_video', { scenes: [{ color: '#202040', seconds: 50 }], wait_seconds: 120 });
for (let i = 0; i < 60 && r.state !== 'done' && r.job_id; i++) r = await M('job_status', { job_id: r.job_id, wait_seconds: 30 });
assert.equal(r.state, 'done', r.raw);
ok('mini: 50 s colour video made (free FFmpeg edit)');

const T = await conn('trial-1');
r = await T('generate_image', { prompt: 'a pear' });
assert.doesNotMatch(r.raw, /Studio Mini/, r.raw);
assert.equal(r.ok, true, r.raw);
ok('free-trial account (not mini) still gets its trial picture');
const P = await conn('paid-1');
p = await P('my_plan');
assert.equal(p.pack, 'Starter', p.raw);
assert.equal(p.longest_video_seconds, 300);
r = await P('generate_image', { prompt: 'a plum' });
assert.equal(r.ok, true, r.raw);
ok('Starter pack unchanged: 300 s, AI pictures work');
// cartoon tools: listed for every account (one agent for everyone), usable only by CARTOON_USERS
const lc = new Client({ name: 'list', version: '1' });
await lc.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3763/mcp'), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': 'mini-1' } } }));
const names = (await lc.listTools()).tools.map((t) => t.name);
assert.ok(names.includes('make_cartoon_short') && names.includes('cartoon_status'), names.join(','));
r = await M('make_cartoon_short', { title: 'x', lines: [] });
assert.match(r.raw, /not available on this account|lines/, r.raw);
r = await M('cartoon_status');
assert.match(r.raw, /not available on this account/, r.raw);
ok('cartoon tools listed for a Mini account but refused (not a cartoon user)');
process.exit(0);
