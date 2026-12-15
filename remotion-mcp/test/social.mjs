// Social posting (Post for Me) against a fake Post for Me: own accounts only, own files only, preview + confirm.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.chdir(new URL('..', import.meta.url).pathname);
let n = 0;
const ok = (m) => console.log(`ok ${++n} - ${m}`);

// fake Post for Me
const accounts = [];
const posts = new Map();
const pfm = express();
pfm.use(express.json());
pfm.use((req, res, next) => (req.headers.authorization === 'Bearer pfm-test' ? next() : res.status(401).json({ message: 'bad key' })));
pfm.post('/v1/social-accounts/auth-url', (req, res) => {
  const id = `spc_${accounts.length + 1}`;
  accounts.push({ id, platform: req.body.platform, username: `user${accounts.length + 1}`, status: 'connected', external_id: req.body.external_id });
  res.json({ platform: req.body.platform, url: `https://connect.example/${id}` });
});
pfm.get('/v1/social-accounts', (req, res) => {
  const ext = String(req.query.external_id || '').split(',').filter(Boolean);
  res.json({ data: accounts.filter((a) => !ext.length || ext.includes(a.external_id)), meta: {} });
});
pfm.post('/v1/social-posts', (req, res) => {
  // like the real API since 2026-10-18 (post-for-me#380): platform_configurations -> HTTP 500
  if ('platform_configurations' in req.body) return res.status(500).json({ message: 'Internal server error' });
  const id = `sp_${posts.size + 1}`;
  posts.set(id, { id, status: req.body.scheduled_at ? 'scheduled' : 'processed', ...req.body });
  res.json(posts.get(id));
});
pfm.get('/v1/social-posts', (req, res) => res.json({ data: [...posts.values()].filter((p) => (!req.query.external_id || p.external_id === req.query.external_id) && (!req.query.status || p.status === req.query.status)) }));
pfm.delete('/v1/social-posts/:id', (req, res) => (posts.delete(req.params.id) ? res.json({ success: true }) : res.status(404).json({ message: 'not found' })));
pfm.get('/v1/social-posts/:id', (req, res) => (posts.has(req.params.id) ? res.json(posts.get(req.params.id)) : res.status(404).json({ message: 'not found' })));
pfm.get('/v1/social-post-results', (req, res) => {
  const p = posts.get(req.query.post_id);
  res.json({ data: (p?.social_accounts || []).map((a) => ({ social_account_id: a, success: true, platform_data: { url: `https://social.example/${a}` } })) });
});
await new Promise((r) => pfm.listen(4779, r));

const DATA = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-social-data`;
fs.rmSync(DATA, { recursive: true, force: true });
const env = { ...process.env, PORT: '3713', EGRESS_PORT: '3733', MCP_SHARED_SECRET: 'testsecret', DATA_DIR: DATA, PUBLIC_BASE_URL: 'http://127.0.0.1:3713', CLEANUP_DELAY_MS: '999999999',
  POSTFORME_API_KEY: 'pfm-test', POSTFORME_BASE_URL: 'http://127.0.0.1:4779', POSTS_PER_DAY: '2' };
let log = '';
const srv = spawn(process.execPath, ['server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));
process.on('exit', (c) => { srv.kill(); if (c) console.log('--- server log ---\n' + log.slice(-2000)); });
for (let i = 0; i < 50 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));

async function conn(user) {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3713/mcp'), { requestInit: { headers: { 'x-api-key': 'testsecret', 'x-user-id': user } } }));
  return c;
}
const call = async (c, name, args) => {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content.find((x) => x.type === 'text')?.text || '';
  return { err: r.isError ? text : null, j: r.isError ? null : JSON.parse(text) };
};

const A = await conn('alice');
const B = await conn('bob');
const names = (await A.listTools()).tools.map((t) => t.name);
for (const t of ['social_accounts', 'social_connect_account', 'social_post', 'social_post_status']) assert.ok(names.includes(t), t);
ok('social tools are listed when a Post for Me key is set');

let r = await call(A, 'social_accounts', {});
assert.deepEqual(r.j.accounts, []);
r = await call(A, 'social_connect_account', { platform: 'tiktok' });
assert.ok(r.j.url.startsWith('https://connect.example/'));
await call(B, 'social_connect_account', { platform: 'instagram' });
const aAcc = (await call(A, 'social_accounts', {})).j.accounts;
const bAcc = (await call(B, 'social_accounts', {})).j.accounts;
assert.equal(aAcc.length, 1);
assert.equal(bAcc.length, 1);
assert.notEqual(accounts[0].external_id, accounts[1].external_id);
assert.ok(!/alice|bob/.test(accounts[0].external_id + accounts[1].external_id), 'raw user ids must not be sent');
ok('each user connects and sees only their own accounts (owner key is a hash, not the user id)');

// an own file: a preview frame
let ed = (await call(A, 'make_video', { scenes: [{ color: '#202040', seconds: 1, text: 'hi' }], wait_seconds: 60 })).j;
const stillUrl = ed?.result?.url;
assert.ok(stillUrl, JSON.stringify(ed).slice(0, 400));

r = await call(A, 'social_post', { caption: 'hi', media_urls: [stillUrl], account_ids: [bAcc[0].id] });
assert.ok(r.err && /not this user's/.test(r.err), r.err);
r = await call(B, 'social_post', { caption: 'hi', media_urls: [stillUrl], account_ids: [bAcc[0].id] });
assert.ok(r.err && /Only files made in this chat/.test(r.err), r.err);
r = await call(A, 'social_post', { caption: 'hi', media_urls: ['https://evil.example/x.mp4'], account_ids: [aAcc[0].id] });
assert.ok(r.err && /Only files made in this chat/.test(r.err), r.err);
ok("refused: another user's account, another user's file, a foreign link");

r = await call(A, 'social_post', { caption: 'Hello from Velorafy', media_urls: [stillUrl], account_ids: [aAcc[0].id] });
assert.equal(r.j.published, false);
assert.equal(posts.size, 0);
const token = r.j.confirm_token;
ok('first call = preview only, nothing posted');

r = await call(A, 'social_post', { caption: 'Changed text', media_urls: [stillUrl], account_ids: [aAcc[0].id], confirm_token: token });
assert.ok(r.err && /changed after the preview/.test(r.err), r.err);
r = await call(B, 'social_post', { caption: 'Hello from Velorafy', media_urls: [stillUrl], account_ids: [aAcc[0].id], confirm_token: token });
assert.ok(r.err, 'bob cannot use alice token');
assert.equal(posts.size, 0);
ok('a token does not work for changed content or for another user');

r = await call(A, 'social_post', { caption: 'Hello from Velorafy', media_urls: [stillUrl], account_ids: [aAcc[0].id], confirm_token: token });
assert.equal(r.j.published, true, JSON.stringify(r));
const sent = posts.get(r.j.post_id);
assert.equal(sent.external_id, accounts[0].external_id);
assert.deepEqual(sent.social_accounts, [aAcc[0].id]);
r = await call(A, 'social_post', { caption: 'Hello from Velorafy', media_urls: [stillUrl], account_ids: [aAcc[0].id], confirm_token: token });
assert.ok(r.err && /expired/.test(r.err), 'a token is used once');
ok('confirmed post published once, to the right account');

const s = await call(A, 'social_post_status', { post_id: 'sp_1' });
assert.equal(s.j.results[0].success, true);
assert.ok((await call(B, 'social_post_status', { post_id: 'sp_1' })).err);
ok("post status with link; another user cannot read it");

for (let i = 0; i < 2; i++) {
  const t = (await call(A, 'social_post', { caption: `n${i}`, media_urls: [stillUrl], account_ids: [aAcc[0].id] })).j.confirm_token;
  const x = await call(A, 'social_post', { caption: `n${i}`, media_urls: [stillUrl], account_ids: [aAcc[0].id], confirm_token: t });
  if (i === 1) assert.ok(x.err && /Daily limit of posts/.test(x.err), x.err);
}
ok('daily post limit per user');
const later = new Date(Date.now() + 86400_000).toISOString();
const bStill = (await call(B, 'make_video', { scenes: [{ color: '#402020', seconds: 1 }], wait_seconds: 60 })).j.result.url;
const bt = (await call(B, 'social_post', { caption: 'Sabah', media_urls: [bStill], account_ids: [bAcc[0].id], scheduled_at: later })).j.confirm_token;
const bp = await call(B, 'social_post', { caption: 'Sabah', media_urls: [bStill], account_ids: [bAcc[0].id], scheduled_at: later, confirm_token: bt });
assert.equal(bp.j.published, true, JSON.stringify(bp));
let sch = await call(B, 'social_scheduled', {});
assert.deepEqual(sch.j.posts.map((p) => p.post_id), [bp.j.post_id]);
assert.equal((await call(A, 'social_scheduled', {})).j.posts.length, 0, 'alice does not see bob posts');
assert.ok((await call(A, 'social_cancel_post', { post_id: bp.j.post_id })).err, 'alice cannot cancel bob post');
assert.ok(/only scheduled/.test((await call(A, 'social_cancel_post', { post_id: 'sp_1' })).err), 'a published post cannot be cancelled');
const cx = await call(B, 'social_cancel_post', { post_id: bp.j.post_id });
assert.equal(cx.j.cancelled, true);
assert.equal((await call(B, 'social_scheduled', {})).j.posts.length, 0);
ok('scheduled posts: listed per user, cancelled only by the owner, published ones refused');

// ---- auto-posting (scheduled tasks)
const C = await conn('carol');
for (const pl of ['tiktok', 'youtube', 'instagram']) await call(C, 'social_connect_account', { platform: pl });
const cAcc = (await call(C, 'social_accounts', {})).j.accounts;
const cId = (pl) => cAcc.find((x) => x.platform === pl).id;
const cStill = (await call(C, 'make_video', { scenes: [{ color: '#204020', seconds: 1 }], wait_seconds: 60 })).j.result.url;
assert.deepEqual((await call(C, 'social_autopost', { action: 'status' })).j.auto_posting, { on: false });
r = await call(C, 'social_post', { caption: 'auto', media_urls: [cStill], account_ids: [cId('tiktok')], auto: true });
assert.ok(r.err && /Auto-posting is off/.test(r.err), r.err);
const before = posts.size;
ok('auto: true is refused while auto-posting is off');

r = await call(C, 'social_autopost', { action: 'on', account_ids: [cId('tiktok'), cId('instagram')], visibility: 'only_me' });
assert.ok(r.err && /only on YouTube and TikTok/.test(r.err), r.err);
r = await call(C, 'social_autopost', { action: 'on', account_ids: [bAcc[0].id], visibility: 'public' });
assert.ok(r.err && /Not this user's/.test(r.err), r.err);
r = await call(C, 'social_autopost', { action: 'on', account_ids: [cId('tiktok'), cId('youtube')], visibility: 'only_me' });
assert.equal(r.j.switched_on, false);
const apTok = r.j.confirm_token;
assert.equal((await call(C, 'social_autopost', { action: 'status' })).j.auto_posting.on, false);
assert.ok((await call(C, 'social_autopost', { action: 'on', account_ids: [cId('tiktok')], visibility: 'only_me', confirm_token: apTok })).err, 'changed accounts need a new preview');
assert.ok((await call(A, 'social_autopost', { action: 'on', account_ids: [cId('tiktok'), cId('youtube')], visibility: 'only_me', confirm_token: apTok })).err, 'another user cannot use the token');
r = await call(C, 'social_autopost', { action: 'on', account_ids: [cId('youtube'), cId('tiktok')], visibility: 'only_me', confirm_token: apTok });
assert.equal(r.j.auto_posting.on, true, JSON.stringify(r));
assert.equal((await call(A, 'social_autopost', { action: 'status' })).j.auto_posting.on, false, 'alice unaffected');
ok('switching on: own accounts only, only_me only on YouTube/TikTok, preview + yes, token bound to user and content');

r = await call(C, 'social_post', { caption: 'Tarix: Otrar 1218', title: 'Otrar 1218', media_urls: [cStill], account_ids: [cId('tiktok'), cId('youtube')], auto: true, visibility: 'public' });
assert.equal(r.j.published, true, JSON.stringify(r));
const autoSent = posts.get(r.j.post_id);
assert.equal(posts.size, before + 1);
assert.ok(!('platform_configurations' in autoSent));
const cfg = Object.fromEntries(autoSent.account_configurations.map((x) => [x.social_account_id, x.configuration]));
assert.equal(cfg[cId('tiktok')].privacy_status, 'private');
assert.equal(cfg[cId('youtube')].privacy_status, 'private', 'visibility comes from the setting, not the call');
assert.equal(cfg[cId('youtube')].title, 'Otrar 1218');
assert.equal(cfg[cId('tiktok')].is_ai_generated, true);
ok('auto post published at once, private on YouTube and TikTok, per-account settings (no platform_configurations)');

r = await call(C, 'social_post', { caption: 'x', media_urls: [cStill], account_ids: [cId('instagram')], auto: true });
assert.ok(r.err && /covers only/.test(r.err), r.err);
r = await call(C, 'social_post', { caption: 'x', media_urls: [stillUrl], account_ids: [cId('tiktok')], auto: true });
assert.ok(r.err && /Only files made in this chat/.test(r.err), r.err);
await call(C, 'social_post', { caption: 'two', media_urls: [cStill], account_ids: [cId('tiktok')], auto: true });
r = await call(C, 'social_post', { caption: 'three', media_urls: [cStill], account_ids: [cId('tiktok')], auto: true });
assert.ok(r.err && /Daily limit of posts/.test(r.err), r.err);
ok('auto post: only covered accounts, only own files, daily limit still applies');

const pv = await call(C, 'social_post', { caption: 'manual', media_urls: [cStill], account_ids: [cId('instagram')] });
assert.equal(pv.j.published, false, 'without auto: preview as before');
assert.equal((await call(C, 'social_autopost', { action: 'off' })).j.auto_posting.on, false);
r = await call(C, 'social_post', { caption: 'x', media_urls: [cStill], account_ids: [cId('tiktok')], auto: true });
assert.ok(r.err && /Auto-posting is off/.test(r.err), r.err);
ok('manual posts still preview first; switching off stops auto posts');
console.log('ALL SOCIAL CHECKS PASSED');
process.exit(0);
