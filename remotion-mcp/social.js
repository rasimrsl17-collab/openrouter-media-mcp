// Social posting through Post for Me (https://api.postforme.dev), one API key for the whole site.
// Every LibreChat user connects and uses only their OWN social accounts: accounts are created with
// external_id = owner key (an HMAC of the LibreChat user id), and every call checks that key, so one user can never
// list, post to or read posts of another user's accounts.
// Posting needs two calls: the first returns a preview and a confirm_token; only a second call with that token
// and exactly the same content publishes (the agent must show the preview to the user in between).

import crypto from 'node:crypto';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const KEY = env('POSTFORME_API_KEY', '');
const BASE = env('POSTFORME_BASE_URL', 'https://api.postforme.dev').replace(/\/$/, '');
export const socialEnabled = Boolean(KEY);
export const PLATFORMS = ['tiktok', 'tiktok_business', 'instagram', 'facebook', 'youtube', 'x', 'linkedin', 'threads', 'pinterest', 'bluesky'];

export class SocialError extends Error {}

async function api(method, p, { query, body } = {}) {
  const u = new URL(BASE + p);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined) u.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
  const res = await fetch(u, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    j = { raw: text.slice(0, 300) };
  }
  if (!res.ok) {
    const msg = j?.message || j?.error?.message || j?.error || j?.raw || `HTTP ${res.status}`;
    throw new SocialError(`Post for Me: ${typeof msg === 'string' ? msg : JSON.stringify(msg).slice(0, 300)} (HTTP ${res.status})`);
  }
  return j;
}

const pick = (a) => ({ id: a.id, platform: a.platform, username: a.username, status: a.status });

/** The user's own accounts (connected ones unless all = true). */
export async function listAccounts(owner, { all = false } = {}) {
  const j = await api('GET', '/v1/social-accounts', { query: { external_id: owner, limit: 100, ...(all ? {} : { status: 'connected' }) } });
  // the filter is applied by Post for Me; check it again here: never hand out another user's account
  return (j.data || []).filter((a) => a.external_id === owner).map(pick);
}

/** A link the user opens to connect one of their social accounts. */
export async function connectUrl(owner, platform) {
  if (!PLATFORMS.includes(platform)) throw new SocialError(`Unknown platform ${platform}. Use one of: ${PLATFORMS.join(', ')}`);
  const j = await api('POST', '/v1/social-accounts/auth-url', { body: { platform, external_id: owner, permissions: ['posts'] } });
  if (!j?.url) throw new SocialError('Post for Me returned no link');
  return j.url;
}

const pending = new Map(); // token -> { owner, digest, at }
const digestOf = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex');

// Visibility: 'public' or 'only_me'. Only YouTube and TikTok have a private post; other platforms are always public.
export const PRIVATE_PLATFORMS = ['youtube', 'tiktok', 'tiktok_business'];
const privacyOf = (v) => (v === 'only_me' ? 'private' : 'public');

/** Per-account settings. Sent as account_configurations: Post for Me answered HTTP 500 to any body with
 *  platform_configurations since 2026-10-18 (DayMoonDevelopment/post-for-me#380); account_configurations works. */
function accountConfigs(p, accounts) {
  const caption = p.caption.trim();
  const video = p.media_urls.some((u) => /\.mp4($|\?)/i.test(u));
  const privacy_status = privacyOf(p.visibility);
  const out = [];
  for (const a of accounts) {
    let c = null;
    if (a.platform === 'youtube') c = { title: (p.title || caption.split('\n')[0]).slice(0, 100), privacy_status, made_for_kids: false };
    else if (a.platform === 'tiktok' || a.platform === 'tiktok_business') c = { privacy_status, is_ai_generated: Boolean(p.ai_generated) };
    else if (a.platform === 'instagram' && video) c = { placement: 'reels', share_to_feed: true };
    if (c) out.push({ social_account_id: a.id, configuration: { localizations: null, ...c } });
  }
  return out;
}

function buildPost(owner, p, accounts) {
  const configs = accountConfigs(p, accounts);
  return {
    caption: p.caption.trim(),
    social_accounts: p.account_ids,
    media: p.media_urls.map((url) => ({ url })),
    external_id: owner,
    ...(p.scheduled_at ? { scheduled_at: p.scheduled_at } : {}),
    ...(configs.length ? { account_configurations: configs } : {}),
  };
}

/** Step 1 without confirm_token: checks everything, returns a preview and a token. Step 2 with the token: publishes.
 *  direct = true (auto-posting the user switched on earlier, checked by the caller): publishes at once, no preview. */
export async function post(owner, p, { direct = false } = {}) {
  const mine = await listAccounts(owner);
  const byId = new Map(mine.map((a) => [a.id, a]));
  const bad = p.account_ids.filter((id) => !byId.has(id));
  if (bad.length) {
    throw new SocialError(
      `These accounts are not this user's connected accounts: ${bad.join(', ')}. ` +
        (mine.length ? `Connected: ${mine.map((a) => `${a.id} (${a.platform} @${a.username})`).join(', ')}` : 'No account is connected yet: use social_connect_account.'),
    );
  }
  if (p.scheduled_at && !(Date.parse(p.scheduled_at) > Date.now())) throw new SocialError('scheduled_at must be a future time (ISO 8601, e.g. 2026-12-03T09:00:00Z)');
  const accounts = p.account_ids.map((id) => byId.get(id));
  if (p.visibility === 'only_me') {
    const pub = accounts.filter((a) => !PRIVATE_PLATFORMS.includes(a.platform));
    if (pub.length) throw new SocialError(`"Only me" exists only on YouTube and TikTok; these accounts always post publicly: ${pub.map((a) => `${a.platform} @${a.username}`).join(', ')}.`);
  }
  const body = buildPost(owner, p, accounts);
  const digest = digestOf(body);
  if (direct) {
    const j = await api('POST', '/v1/social-posts', { body });
    return { published: true, post_id: j.id, status: j.status, accounts, visibility: p.visibility || 'public' };
  }
  if (!p.confirm_token) {
    for (const [t, v] of pending) if (Date.now() - v.at > 3600_000) pending.delete(t);
    const token = crypto.randomBytes(9).toString('hex');
    pending.set(token, { owner, digest, at: Date.now() });
    return {
      published: false,
      preview: { caption: body.caption, media: p.media_urls, accounts, when: p.scheduled_at || 'now', visibility: p.visibility || 'public' },
      confirm_token: token,
      next:
        'NOT POSTED YET. Show this preview (caption, media, accounts, time) to the user and ask for a clear yes. ' +
        'Only after the user says yes, call social_post again with exactly the same arguments plus this confirm_token.',
    };
  }
  const ok = pending.get(p.confirm_token);
  if (!ok || ok.owner !== owner) throw new SocialError('Unknown or expired confirm_token: call social_post without it to get a new preview.');
  if (ok.digest !== digest) throw new SocialError('The content changed after the preview: call social_post without confirm_token for a new preview and confirm again.');
  pending.delete(p.confirm_token);
  const j = await api('POST', '/v1/social-posts', { body });
  return { published: true, post_id: j.id, status: j.status, accounts, next: 'Call social_post_status with this post_id to get the links of the published posts.' };
}

/** Status and per-account results of one of the user's posts. */
export async function postStatus(owner, postId) {
  if (!/^[A-Za-z0-9_-]{3,80}$/.test(postId)) throw new SocialError('Bad post_id');
  const p = await api('GET', `/v1/social-posts/${encodeURIComponent(postId)}`);
  if (p.external_id !== owner) throw new SocialError('Unknown post_id');
  const r = await api('GET', '/v1/social-post-results', { query: { post_id: postId, limit: 50 } });
  return {
    post_id: postId,
    status: p.status,
    results: (r.data || []).map((x) => ({ account: x.social_account_id, success: x.success, url: x.platform_data?.url || null, error: x.error || null })),
  };
}

/** The user's posts waiting for their time (newest first). */
export async function listScheduled(owner) {
  const j = await api('GET', '/v1/social-posts', { query: { external_id: owner, status: 'scheduled', limit: 50 } });
  return (j.data || [])
    .filter((p) => p.external_id === owner && p.status === 'scheduled')
    .map((p) => ({ post_id: p.id, scheduled_at: p.scheduled_at ?? null, caption: String(p.caption || '').slice(0, 120), accounts: (p.social_accounts || []).map((a) => (typeof a === 'string' ? a : `${a.platform} @${a.username}`)) }));
}

/** Cancels one of the user's scheduled posts (a published post has to be deleted on the platform itself). */
export async function cancelPost(owner, postId) {
  if (!/^[A-Za-z0-9_-]{3,80}$/.test(postId)) throw new SocialError('Bad post_id');
  const p = await api('GET', `/v1/social-posts/${encodeURIComponent(postId)}`);
  if (p.external_id !== owner) throw new SocialError('Unknown post_id');
  if (p.status !== 'scheduled') throw new SocialError(`This post is ${p.status}; only scheduled posts can be cancelled. A published post is deleted on the platform itself.`);
  await api('DELETE', `/v1/social-posts/${encodeURIComponent(postId)}`);
  return { cancelled: true, post_id: postId, was_scheduled_at: p.scheduled_at ?? null };
}
