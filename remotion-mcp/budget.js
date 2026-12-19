// Credit for paid media, using the user's LiteLLM customer balance (one balance for chat and media).
//
// - Every paid media call is charged here, including the ones that go through LiteLLM (pictures, music): those
//   are sent without `user`, so LiteLLM does not charge the customer a second time (it has no price for some of
//   these models and would charge 0).
// - Calls that go DIRECT to OpenRouter (video, speech, some picture models) are charged here:
//   the customer's max_budget is lowered by the cost (POST /customer/update), so the balance shows it.
//   Charges are kept in a ledger until LiteLLM confirms them, and retried every minute.
// - Before any paid call the balance is checked: max_budget - spend - pending charges - running holds.

import fs from 'node:fs';
import path from 'node:path';
import * as trial from './trial.js';
import * as tiers from './tiers.js';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const URL_ = env('LITELLM_URL', '').replace(/\/+$/, '');
const ADMIN_KEY = env('LITELLM_ADMIN_KEY', env('LITELLM_CUSTOMER_KEY', ''));
export const MARKUP = Number(env('COST_MARKUP', '1')) || 1;
const DIRECT_PER_USER_DAY = Number(env('DIRECT_USD_PER_USER_DAY', '10')); // one user
export const enabled = Boolean(URL_ && ADMIN_KEY) && env('BUDGET_DISABLED', '') !== 'true';

const TOPUP = env('TOPUP_URL', '');
export class CreditError extends Error {
  constructor(msg, { topup = true } = {}) {
    super(TOPUP && topup ? `${msg} Add credit: ${TOPUP}` : msg);
  }
}

let LEDGER = '';
let led = { pending: {}, days: {}, userDays: {}, last: {}, ownBudgets: [] };
export function initBudget(dataDir) {
  LEDGER = path.join(dataDir, 'ledger.json');
  try {
    led = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  } catch {}
  led.pending ??= {};
  led.days ??= {};
  led.userDays ??= {};
  led.last ??= {}; // uid -> last max_budget update whose answer did not arrive
  led.ownBudgets ??= []; // budget rows this server created (personal rows)
  setInterval(() => {
    for (const uid of Object.keys(led.pending)) flush(uid);
  }, 60_000).unref();
}
const save = () => {
  fs.writeFileSync(LEDGER + '.tmp', JSON.stringify(led), { mode: 0o600 }); // not readable by the render user
  fs.renameSync(LEDGER + '.tmp', LEDGER); // never a half-written ledger
};
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const today = () => new Date().toISOString().slice(0, 10);

const holds = new Map(); // uid -> USD held by running calls

async function customer(uid) {
  const res = await fetch(`${URL_}/customer/info?end_user_id=${encodeURIComponent(uid)}`, {
    headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 400 || res.status === 404) return { found: false };
  if (!res.ok) throw new Error(`LiteLLM /customer/info HTTP ${res.status}`);
  const j = await res.json();
  const maxBudget = j?.litellm_budget_table?.max_budget ?? j?.max_budget ?? null;
  return {
    found: true,
    budgetId: j?.litellm_budget_table?.budget_id ?? j?.budget_id ?? null,
    budgetRow: j?.litellm_budget_table ?? null,
    blocked: Boolean(j?.blocked),
    maxBudget: typeof maxBudget === 'number' ? maxBudget : null,
    spend: Number(j?.spend) || 0,
    freePlan: Array.isArray(j?.models) && j.models.length > 0, // free users are limited to a model list
  };
}

const MINI_NO_AI =
  'AI pictures, AI video, AI music and AI voice are not part of the Studio Mini pack. Make the video without them: ' +
  'code animation (make_map_video, colour scenes with text), free stock videos and photos (find_stock) and sound effects. ' +
  `Only if the user asked for AI media, tell them in one short line that it needs a bigger credit pack${TOPUP ? ` (${TOPUP})` : ''} (no prices).`;

/** Remaining USD for media, or throws CreditError with a message for the user. */
export async function available(uid, { kind } = {}) {
  if (!enabled) return Infinity;
  let c;
  try {
    c = await customer(uid);
  } catch (err) {
    throw new CreditError(`Could not check your credit right now (${err.message}). Try again in a minute.`, { topup: false });
  }
  if (!c.found) throw new CreditError('No credit on this account yet. Buy a credit pack to use media tools.');
  if (c.blocked) throw new CreditError('This account is blocked.', { topup: false });
  if (c.freePlan) {
    // free trial (trial.js): only the trial kinds, never AI video, nothing after the trial video
    if (kind === 'status') return r6((c.maxBudget ?? c.spend) - c.spend - (led.pending[uid] || 0) - (holds.get(uid) || 0));
    // $1 Studio Mini pack (2026-12-19): no paid AI media of any kind
    if ((await tiers.tierOf(uid).catch(() => null)) === 'mini') throw new CreditError(MINI_NO_AI, { topup: false });
    if (kind === 'video') {
      throw new CreditError('AI video is not part of the free trial; it needs a credit pack. In one short line tell the user this and give the link (no prices). Make the video from pictures instead.');
    }
    if (!kind || !trial.KINDS.includes(kind)) {
      const what = trial.KINDS.filter((k) => k !== 'stt');
      throw new CreditError(`This needs a paid credit pack (the free trial covers ${what.length ? `AI ${what.join(' and ')}` : 'chat only'}).`);
    }
    if (trial.used(uid) >= trial.VIDEOS) throw new CreditError('The free trial is used up (it includes one video). In one short line tell the user and give the link (no prices).');
    if (Number.isFinite(trial.MAX[kind]) && trial.mediaUsed(uid, kind) >= trial.MAX[kind]) {
      throw new CreditError(`The free trial allows ${trial.MAX[kind]} of these (${kind}); use the ones already made.`, { topup: false });
    }
  }
  if (c.maxBudget === null) throw new CreditError('This account has no credit limit set. Buy a credit pack to use media tools.');
  return r6(c.maxBudget - c.spend - (led.pending[uid] || 0) - (holds.get(uid) || 0));
}

/** Reserve an estimated cost for a paid call. Returns release(). The hold is taken before the balance is
 * read, so parallel calls of one user cannot all pass the same check. */
export async function hold(uid, usd, { direct = false, kind } = {}) {
  if (direct && DIRECT_PER_USER_DAY > 0 && (led.userDays[today()]?.[uid] || 0) + usd > DIRECT_PER_USER_DAY) {
    throw new CreditError(`Daily media limit for this account reached ($${DIRECT_PER_USER_DAY}). Try again tomorrow.`);
  }
  holds.set(uid, r6((holds.get(uid) || 0) + usd));
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    holds.set(uid, Math.max(0, r6((holds.get(uid) || 0) - usd)));
  };
  let left;
  try {
    left = await available(uid, { kind }); // already includes this hold
  } catch (err) {
    release();
    throw err;
  }
  if (left < 0) {
    release();
    throw new CreditError(`Not enough credit: about $${usd.toFixed(2)} needed, $${Math.max(0, left + usd).toFixed(2)} left.`);
  }
  if (kind && (await isRestricted(uid).catch(() => false))) trial.countMedia(uid, kind);
  return release;
}

const restrictedCache = new Map(); // uid -> { yes, at }
/** True for a free / trial account (LiteLLM customer with a model list). Cached 60 s. */
export async function isRestricted(uid) {
  if (!enabled || !uid) return false;
  const c = restrictedCache.get(uid);
  if (c && Date.now() - c.at < 60_000) return c.yes;
  let info;
  try {
    info = await customer(uid);
  } catch (err) {
    throw new CreditError(`Could not check your plan right now (${err.message}). Try again in a minute.`, { topup: false });
  }
  const yes = Boolean(info.found && info.freePlan);
  restrictedCache.set(uid, { yes, at: Date.now() });
  return yes;
}

/** After the trial video: take back the rest of the trial balance, except trial.KEEP_USD (the agent's last answer). */
export async function endTrial(uid) {
  if (!enabled) return;
  const left = await available(uid, { kind: 'status' });
  const back = r6(left - trial.KEEP_USD);
  if (back > 0.000001) {
    charge(uid, back);
    logUsage({ uid, kind: 'trial_end', cost: 0, charged: back });
    console.log(`[trial] ${uid}: trial video made; $${back.toFixed(4)} of the trial balance taken back`);
  }
}

/** Charge (or with a negative amount, give back) USD on the user's LiteLLM balance.
 * Kept in the ledger until LiteLLM confirms it. */
export function charge(uid, usd, { direct = false } = {}) {
  if (!usd || Math.abs(usd) < 0.000001) return;
  if (direct || usd < 0) {
    // refunds count back (a refunded video does not use up the daily limits)
    const d = today();
    const ud = led.userDays[d] || {};
    ud[uid] = Math.max(0, r6((ud[uid] || 0) + usd));
    led.userDays = { [d]: ud };
  }
  if (!enabled) return save();
  led.pending[uid] = r6((led.pending[uid] || 0) + usd);
  save();
  flush(uid);
}

// LiteLLM's /customer/update changes the customer's budget ROW. If that row is shared by several customers
// (a tier like "paid"), lowering it would lower everyone's balance. So a customer on a shared row first gets
// a personal budget row (same settings, new amount); only personal rows are updated in place.
let sharedCache = { at: 0, counts: new Map() };
async function budgetShareCount(budgetId) {
  if (Date.now() - sharedCache.at > 600_000) {
    const res = await fetch(`${URL_}/customer/list`, { headers: { Authorization: `Bearer ${ADMIN_KEY}` }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`LiteLLM /customer/list HTTP ${res.status}`);
    const counts = new Map();
    for (const c of await res.json()) {
      const b = c?.litellm_budget_table?.budget_id ?? c?.budget_id;
      if (b) counts.set(b, (counts.get(b) || 0) + 1);
    }
    sharedCache = { at: Date.now(), counts };
  }
  return sharedCache.counts.get(budgetId) || 0;
}

async function setMaxBudget(uid, c, newMax) {
  const post = (p, body) =>
    fetch(`${URL_}${p}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  const row = c.budgetRow || {};
  if (row.budget_duration) {
    console.error(`[credit] ${uid}: budget ${c.budgetId} resets every ${row.budget_duration}; a lowered max_budget stays lowered across resets`);
  }
  if (c.budgetId && !led.ownBudgets.includes(c.budgetId) && (await budgetShareCount(c.budgetId)) > 1) {
    const keep = Object.fromEntries(
      ['soft_budget', 'tpm_limit', 'rpm_limit', 'max_parallel_requests', 'model_max_budget']
        .filter((k) => row[k] !== null && row[k] !== undefined)
        .map((k) => [k, row[k]]),
    );
    const nb = await post('/budget/new', { ...keep, max_budget: newMax });
    if (!nb.ok) throw new Error(`LiteLLM /budget/new HTTP ${nb.status}`);
    const budgetId = (await nb.json())?.budget_id;
    if (!budgetId) throw new Error('LiteLLM /budget/new returned no budget_id');
    led.ownBudgets.push(budgetId);
    save();
    const up = await post('/customer/update', { user_id: uid, budget_id: budgetId });
    if (!up.ok) throw new Error(`LiteLLM /customer/update (budget_id) HTTP ${up.status}`);
    sharedCache.at = 0; // counts changed
    console.log(`[credit] ${uid}: moved from shared budget ${c.budgetId} to own budget ${budgetId}`);
    return;
  }
  const res = await post('/customer/update', { user_id: uid, max_budget: newMax });
  if (!res.ok) throw new Error(`LiteLLM /customer/update HTTP ${res.status}`);
}

const queues = new Map();
function flush(uid) {
  const next = (queues.get(uid) || Promise.resolve()).then(async () => {
    let amount = led.pending[uid] || 0;
    if (Math.abs(amount) < 0.000001 || !enabled) return;
    const c = await customer(uid);
    if (!c.found || c.maxBudget === null) return;
    // an earlier update may have been applied although its answer was lost: do not apply it twice
    // an earlier update may have been applied although its answer was lost: do not apply it twice
    const lt = led.last[uid];
    if (lt) {
      delete led.last[uid];
      if (Math.abs(c.maxBudget - lt.to) < 0.000001 && Math.abs(lt.to - lt.from) > 0.000001) {
        led.pending[uid] = r6((led.pending[uid] || 0) - lt.amount); // charges added meanwhile are kept
        if (Math.abs(led.pending[uid]) < 0.000001) delete led.pending[uid];
      }
      save();
      amount = led.pending[uid] || 0;
      if (Math.abs(amount) < 0.000001) return;
    }
    let newMax = r6(c.maxBudget - amount);
    // LiteLLM ignores max_budget 0 (treats it as "not sent"): the lowest is the user's spend, i.e. nothing left
    const floor = Math.max(r6(c.spend), 0.000001);
    if (newMax < floor) {
      if (newMax < 0) console.error(`[credit] ${uid}: owes $${(-newMax).toFixed(4)} more than the balance; balance set to 0 left`);
      newMax = floor;
    }
    led.last[uid] = { from: c.maxBudget, to: newMax, amount };
    save();
    try {
      await setMaxBudget(uid, c, newMax);
    } catch (err) {
      if (!/abort|timeout/i.test(String(err?.name) + String(err?.message))) {
        delete led.last[uid]; // a clear refusal: nothing was applied
        save();
      }
      throw err;
    }
    delete led.last[uid];
    led.pending[uid] = r6((led.pending[uid] || 0) - amount);
    if (Math.abs(led.pending[uid]) < 0.000001) delete led.pending[uid];
    save();
    console.log(`[credit] ${uid}: $${amount.toFixed(4)} ${amount > 0 ? 'charged' : 'given back'} (max_budget ${c.maxBudget} -> ${newMax})`);
  });
  const safe = next.catch((err) => console.error('[credit] will retry:', uid, err.message));
  queues.set(uid, safe);
  safe.finally(() => queues.get(uid) === safe && queues.delete(uid));
  return safe;
}

export const pendingFor = (uid) => led.pending[uid] || 0;

/** One line per paid call in DATA_DIR/usage.jsonl (for checking costs later). */
export function logUsage(entry) {
  try {
    fs.appendFileSync(path.join(path.dirname(LEDGER), 'usage.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
  } catch {}
}
