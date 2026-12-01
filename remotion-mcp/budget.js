// Credit for paid media, using the user's LiteLLM customer balance (one balance for chat and media).
//
// - Calls that go THROUGH LiteLLM (pictures, music) are charged by LiteLLM itself (we send `user`).
//   Only the markup part, if COST_MARKUP > 1, is charged here.
// - Calls that go DIRECT to OpenRouter (video, speech, some picture models) are charged here:
//   the customer's max_budget is lowered by the cost (POST /customer/update), so the balance shows it.
//   Charges are kept in a ledger until LiteLLM confirms them, and retried every minute.
// - Before any paid call the balance is checked: max_budget - spend - pending charges - running holds.

import fs from 'node:fs';
import path from 'node:path';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const URL_ = env('LITELLM_URL', '').replace(/\/+$/, '');
const ADMIN_KEY = env('LITELLM_ADMIN_KEY', env('LITELLM_CUSTOMER_KEY', ''));
export const MARKUP = Number(env('COST_MARKUP', '1')) || 1;
const DIRECT_PER_DAY = Number(env('DIRECT_USD_PER_DAY', '30'));
export const enabled = Boolean(URL_ && ADMIN_KEY) && env('BUDGET_DISABLED', '') !== 'true';

export class CreditError extends Error {}

let LEDGER = '';
let led = { pending: {}, days: {} };
export function initBudget(dataDir) {
  LEDGER = path.join(dataDir, 'ledger.json');
  try {
    led = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  } catch {}
  led.pending ??= {};
  led.days ??= {};
  setInterval(() => {
    for (const uid of Object.keys(led.pending)) flush(uid);
  }, 60_000).unref();
}
const save = () => {
  fs.writeFileSync(LEDGER + '.tmp', JSON.stringify(led));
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

/** Remaining USD for media, or throws CreditError with a message for the user. */
export async function available(uid) {
  if (!enabled) return Infinity;
  let c;
  try {
    c = await customer(uid);
  } catch (err) {
    throw new CreditError(`Could not check your credit right now (${err.message}). Try again in a minute.`);
  }
  if (!c.found) throw new CreditError('No credit on this account yet. Buy a credit pack to use media tools.');
  if (c.blocked) throw new CreditError('This account is blocked.');
  if (c.freePlan) throw new CreditError('Media tools need a paid credit pack (the free plan covers chat only).');
  if (c.maxBudget === null) throw new CreditError('This account has no credit limit set. Buy a credit pack to use media tools.');
  return r6(c.maxBudget - c.spend - (led.pending[uid] || 0) - (holds.get(uid) || 0));
}

/** Reserve an estimated cost for a paid call. Returns release(). The hold is taken before the balance is
 * read, so parallel calls of one user cannot all pass the same check. */
export async function hold(uid, usd, { direct = false } = {}) {
  if (direct && DIRECT_PER_DAY > 0 && (led.days[today()] || 0) + usd > DIRECT_PER_DAY) {
    throw new CreditError('The media service reached its daily safety limit. Try again tomorrow.');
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
    left = await available(uid); // already includes this hold
  } catch (err) {
    release();
    throw err;
  }
  if (left < 0) {
    release();
    throw new CreditError(`Not enough credit: about $${usd.toFixed(2)} needed, $${Math.max(0, left + usd).toFixed(2)} left.`);
  }
  return release;
}

/** Charge (or with a negative amount, give back) USD on the user's LiteLLM balance.
 * Kept in the ledger until LiteLLM confirms it. */
export function charge(uid, usd, { direct = false } = {}) {
  if (!usd || Math.abs(usd) < 0.000001) return;
  if (direct && usd > 0) {
    const d = today();
    led.days = { [d]: r6((led.days[d] || 0) + usd) };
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
  if (c.budgetId && (await budgetShareCount(c.budgetId)) > 1) {
    const row = c.budgetRow || {};
    const keep = Object.fromEntries(
      ['budget_duration', 'soft_budget', 'tpm_limit', 'rpm_limit', 'max_parallel_requests', 'model_max_budget', 'budget_reset_at']
        .filter((k) => row[k] !== null && row[k] !== undefined)
        .map((k) => [k, row[k]]),
    );
    const nb = await post('/budget/new', { ...keep, max_budget: newMax });
    if (!nb.ok) throw new Error(`LiteLLM /budget/new HTTP ${nb.status}`);
    const budgetId = (await nb.json())?.budget_id;
    if (!budgetId) throw new Error('LiteLLM /budget/new returned no budget_id');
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
const lastTarget = new Map(); // uid -> { from, to, amount } of an update whose answer we did not get
function flush(uid) {
  const next = (queues.get(uid) || Promise.resolve()).then(async () => {
    let amount = led.pending[uid] || 0;
    if (Math.abs(amount) < 0.000001 || !enabled) return;
    const c = await customer(uid);
    if (!c.found || c.maxBudget === null) return;
    // an earlier update may have been applied although its answer was lost: do not apply it twice
    const lt = lastTarget.get(uid);
    if (lt && Math.abs(c.maxBudget - lt.to) < 0.000001 && Math.abs(lt.to - lt.from) > 0.000001) {
      led.pending[uid] = r6(amount - lt.amount);
      lastTarget.delete(uid);
      save();
      amount = led.pending[uid] || 0;
      if (Math.abs(amount) < 0.000001) return;
    }
    let newMax = r6(c.maxBudget - amount);
    if (newMax < 0) {
      console.error(`[credit] ${uid}: balance would go below 0 by $${(-newMax).toFixed(4)}; set to 0`);
      newMax = 0;
    }
    lastTarget.set(uid, { from: c.maxBudget, to: newMax, amount });
    try {
      await setMaxBudget(uid, c, newMax);
    } catch (err) {
      if (!/abort|timeout/i.test(String(err?.name) + String(err?.message))) lastTarget.delete(uid); // a clear refusal: nothing applied
      throw err;
    }
    lastTarget.delete(uid);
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
    fs.appendFileSync(path.join(path.dirname(LEDGER), 'usage.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch {}
}
