// Limits by pack: a fake billing says each user's pack; checks the limits, the upsell line, 720p fallback,
// sound-effect count, social posting and scheduling, the Business priority lane, and billing down = Starter.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.chdir(new URL('..', import.meta.url).pathname);
let n = 0;
const ok = (m) => console.log(`ok ${++n} - ${m}`);
const D = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-tiers-data`;
fs.rmSync(D, { recursive: true, force: true });

// fake billing: /tier?uid=... with the key header
const PACKS = { sam: 'starter', pia: 'pro', bob: 'business' };
let billingCalls = 0;
const billing = http.createServer((req, res) => {
  billingCalls++;
  const u = new URL(req.url, 'http://x');
  if (req.headers['x-studio-key'] !== 'tierkey') return res.writeHead(403).end();
  const t = PACKS[u.searchParams.get('uid')];
  if (!t) return res.writeHead(500).end();
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ tier: t }));
});
await new Promise((r) => billing.listen(3799, '127.0.0.1', r));

// fake Post for Me: every user has one connected account
const posts = new Map();
const pfm = express();
pfm.use(express.json());
pfm.post('/v1/social-accounts/auth-url', (req, res) => res.json({ url: 'https://connect.example/x' }));
pfm.get('/v1/social-accounts', (req, res) => res.json({ data: [{ id: `acc_${req.query.external_id.slice(0, 6)}`, platform: 'instagram', username: 'u', status: 'connected', external_id: req.query.external_id }] }));
pfm.post('/v1/social-posts', (req, res) => {
  const id = `sp_${posts.size + 1}`;
  posts.set(id, { id, status: req.body.scheduled_at ? 'scheduled' : 'processed', ...req.body });
  res.json(posts.get(id));
});
pfm.get('/v1/social-posts/:id', (req, res) => (posts.has(req.params.id) ? res.json(posts.get(req.params.id)) : res.status(404).json({})));
pfm.delete('/v1/social-posts/:id', (req, res) => (posts.delete(req.params.id) ? res.json({ success: true }) : res.status(404).json({})));
const pfmServer = await new Promise((r) => { const x = pfm.listen(4799, '127.0.0.1', () => r(x)); });

const env = {
  ...process.env, PORT: '3762', EGRESS_PORT: '3782', MCP_SHARED_SECRET: 'testsecret', DATA_DIR: D, PUBLIC_BASE_URL: 'http://127.0.0.1:3762',
  EDIT_PARALLEL: '1', CLEANUP_DELAY_MS: '999999999', BILLING_TIER_URL: 'http://127.0.0.1:3799/tier', BILLING_TIER_KEY: 'tierkey',
  TOPUP_URL: 'https://example.test/pricing', POSTFORME_API_KEY: 'x', POSTFORME_BASE_URL: 'http://127.0.0.1:4799',
};
let log = '';
const srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
process.on('exit', (c) => { srv.kill(); billing.close(); pfmServer.close(); if (c) console.log('--- server log ---\n' + log.slice(-2000)); });
for (let i = 0; i < 80 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));

const client = async (uid) => {
  const c = new Client({ name: uid, version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3762/mcp'), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': uid } } }));
  return async (name, args = {}) => {
    const r = await c.callTool({ name, arguments: args });
    const t = r.content[0].text;
    if (r.isError) {
      try {
        return { error: JSON.parse(t).result?.error || t };
      } catch {
        return { error: t };
      }
    }
    return JSON.parse(t);
  };
};
const wait = async (call, j) => {
  while (j.state === 'queued' || j.state === 'running') j = await call('job_status', { job_id: j.job_id, wait_seconds: 20 });
  return j;
};
const S = await client('sam');
const P = await client('pia');
const B = await client('bob');
const X = await client('nobody'); // billing answers 500

let p = await S('my_plan');
assert.equal(p.pack, 'Starter');
assert.equal(p.left_today.edit, 10);
assert.equal(p.left_today.stock, 20);
assert.equal(p.left_today.sfx, 20);
assert.equal(p.longest_video_seconds, 300);
assert.equal(p.longest_long_video_minutes, 30);
assert.equal(p.social_posting, false);
assert.equal(p.hd_1080p, false);
p = await P('my_plan');
assert.equal(p.pack, 'Pro');
assert.deepEqual([p.left_today.edit, p.left_today.stock, p.left_today.sfx], [30, 90, 90]);
assert.equal(p.posts, '1 post a day on 3 days a week');
assert.equal(p.longest_video_seconds, 900);
assert.ok(p.hd_1080p && p.scheduled_posts && !p.priority_queue);
p = await B('my_plan');
assert.equal(p.pack, 'Business');
assert.deepEqual([p.left_today.edit, p.left_today.stock, p.left_today.sfx], [60, 300, 300]);
assert.equal(p.posts, '3 posts a day, every day');
assert.ok(p.priority_queue);
p = await X('my_plan');
assert.equal(p.pack, 'Starter');
ok('my_plan: Starter 10/20/20, 5 min, no 1080p, no posts; Pro 30/90/90, 15 min, 1 post a day on 3 days a week; Business 60/300/300, 3 posts every day, priority; billing error = Starter');

let r = await S('make_video', { scenes: [{ color: '#202040', seconds: 310 }], wait_seconds: 0 });
assert.match(r.error, /longest is 300 s/);
assert.match(r.error, /Pro \(\$30\) pack has videos up to 15 min/);
assert.match(r.error, /https:\/\/example\.test\/pricing/);
assert.match(r.error, /no prices/);
r = await P('make_video', { scenes: [{ color: '#202040', seconds: 600 }, { color: '#202040', seconds: 310 }], wait_seconds: 0 });
assert.match(r.error, /longest is 900 s.*Business \(\$100\) pack has videos up to 30 min/);
ok('video length: Starter 300 s, Pro 900 s, with the next pack and the pricing link');

r = await wait(S, await S('make_video', { scenes: [{ color: '#203040', seconds: 1 }], quality: '1080p', wait_seconds: 0 }));
assert.equal(r.state, 'done', JSON.stringify(r));
assert.equal(r.result.size, '720x1280');
assert.match(r.result.note, /720p: 1080p is not in this pack.*Pro/);
r = await wait(P, await P('make_video', { scenes: [{ color: '#203040', seconds: 1 }], quality: '1080p', wait_seconds: 0 }));
assert.equal(r.result.size, '1080x1920', JSON.stringify(r));
ok('1080p: Starter gets 720p with a note (the video is still made), Pro gets 1080p');

const sfxScenes = (k) => Array.from({ length: k }, (_, i) => ({ color: `#3020${10 + i}`, seconds: 0.5, sfx: 'pop' }));
r = await wait(S, await S('make_video', { scenes: sfxScenes(12), fade: false, wait_seconds: 0 }));
assert.equal(r.state, 'done', JSON.stringify(r));
r = await S('make_video', { scenes: sfxScenes(9), fade: false, wait_seconds: 0 });
assert.match(r.error, /sound effects reached \(20 a day, 8 left\)/);
assert.match(r.error, /Pro \(\$30\) pack has 90 sound effects a day/);
p = await S('my_plan');
assert.equal(p.left_today.sfx, 8);
assert.equal(p.left_today.edit, 8);
ok('sound effects: each effect counts; 12 used, 9 more refused with 8 left; failed checks use nothing');

r = await S('social_post', { caption: 'x', media_urls: ['http://127.0.0.1:3762/files/none.mp4'], account_ids: ['acc'] });
assert.match(r.error, /Only files made in this chat|not in this pack/);
const own = (await S('make_video', { scenes: [{ color: '#101010', seconds: 1 }], wait_seconds: 20 }));
const url = (await wait(S, own)).result.url;
r = await S('social_post', { caption: 'x', media_urls: [url], account_ids: ['acc'] });
assert.match(r.error, /Posting to social media is not in this pack.*Pro \(\$30\) pack has posting to 10 social networks \(1 post a day on 3 days a week\)/);
r = await S('social_autopost', { action: 'on', account_ids: ['acc'], visibility: 'public' });
assert.match(r.error, /Posting to social media is not in this pack/);
r = await S('social_post', { caption: 'x', media_urls: [url], account_ids: ['acc'], auto: true });
assert.match(r.error, /Auto-posting is off/);
ok('social posting: refused in Starter with the Pro upsell (auto-posting cannot be switched on)');

// Pro: 1 post a day on 3 days of a week (Mon-Sun, UTC); a cancelled post frees its day
const proUrl = (await wait(P, await P('make_video', { scenes: [{ color: '#101010', seconds: 1 }], wait_seconds: 20 }))).result.url;
const acc = (await P('social_accounts')).accounts?.[0]?.id || (await P('social_accounts'))[0]?.id;
assert.ok(acc, 'account');
const monday = new Date();
monday.setUTCDate(monday.getUTCDate() + ((8 - monday.getUTCDay()) % 7 || 7)); // next Monday
const at = (plusDays, h = 9) => { const d = new Date(monday); d.setUTCDate(d.getUTCDate() + plusDays); d.setUTCHours(h, 0, 0, 0); return d.toISOString(); };
const postAt = async (call, when, caption = 'x') => {
  const base = { caption, media_urls: [proUrl], account_ids: [acc], scheduled_at: when };
  const pv = await call('social_post', base);
  if (pv.error) return pv;
  return call('social_post', { ...base, confirm_token: pv.confirm_token });
};
const ids = [];
for (const d of [0, 2, 4]) {
  r = await postAt(P, at(d));
  assert.ok(r.published, JSON.stringify(r));
  ids.push(r.post_id);
}
r = await postAt(P, at(0, 15));
assert.match(r.error, /already a post on .* \(this pack: 1 a day\)/);
r = await postAt(P, at(5));
assert.match(r.error, /already has posts on 3 days.*3 days a week/);
assert.match(r.error, /Business \(\$100\) pack has 3 posts a day, every day/);
r = await postAt(P, at(7));
assert.ok(r.published, 'next week is free again');
await P('social_cancel_post', { post_id: ids[2] });
r = await postAt(P, at(5));
assert.ok(r.published, 'a cancelled post frees its day: ' + JSON.stringify(r));
ok('Pro posts: 1 a day on 3 days a week; 4th day and 2nd post on a day refused with the Business line; next week free; cancel frees a day');

const bizUrl = (await wait(B, await B('make_video', { scenes: [{ color: '#101010', seconds: 1 }], wait_seconds: 20 }))).result.url;
const bacc = (await B('social_accounts')).accounts[0].id;
const bpost = async (when) => {
  const base = { caption: 'b', media_urls: [bizUrl], account_ids: [bacc], scheduled_at: when };
  const pv = await B('social_post', base);
  return pv.error ? pv : B('social_post', { ...base, confirm_token: pv.confirm_token });
};
for (let d = 0; d < 7; d++) for (let k = 0; k < 3; k++) assert.ok((await bpost(at(d, 8 + k))).published, `business day ${d} post ${k}`);
assert.match((await bpost(at(3, 20))).error, /already 3 posts on/);
ok('Business posts: 3 a day on all 7 days; a 4th on a day is refused');

// priority lane: one lane; Sam's long job runs, Sam's second job waits, Bob's (Business) job, queued last, goes first
const long = { scenes: Array.from({ length: 6 }, (_, i) => ({ color: `#20${i}040`, seconds: 8 })), wait_seconds: 0 };
const s1 = await S('make_video', { ...long, scenes: long.scenes.slice(0, 4) });
const s2 = await S('make_video', { scenes: [{ color: '#402020', seconds: 1 }], wait_seconds: 0 });
const b1 = await B('make_video', { ...long, scenes: long.scenes.slice(0, 5) });
const qb = await B('job_status', { job_id: b1.job_id, wait_seconds: 0 });
const qs = await S('job_status', { job_id: s2.job_id, wait_seconds: 0 });
assert.equal(qb.queue_position, 1, JSON.stringify(qb));
assert.equal(qs.queue_position, 2, JSON.stringify(qs));
await Promise.all([wait(S, s1), wait(S, s2), wait(B, b1)]);
ok('Business priority lane: a longer Business job queued later is first in line');

const calls = billingCalls;
await S('my_plan');
assert.equal(billingCalls, calls);
ok('the pack is cached (no billing call for each tool call)');
console.log(`ALL ${n} TIER CHECKS PASSED`);
process.exit(0);
