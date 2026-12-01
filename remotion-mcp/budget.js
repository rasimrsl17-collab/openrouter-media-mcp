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
const save = () => fs.writeFileSync(LEDGER, JSON.stringify(led));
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
  if (c.maxBudget === null) return Infinity;
  return r6(c.maxBudget - c.spend - (led.pending[uid] || 0) - (holds.get(uid) || 0));
}

/** Reserve an estimated cost for a paid call. Returns release(). */
export async function hold(uid, usd, { direct = false } = {}) {
  if (direct && DIRECT_PER_DAY > 0 && (led.days[today()] || 0) + usd > DIRECT_PER_DAY) {
    throw new CreditError('The media service reached its daily safety limit. Try again tomorrow.');
  }
  const left = await available(uid);
  if (left < usd) {
    throw new CreditError(`Not enough credit: about $${usd.toFixed(2)} needed, $${Math.max(0, left).toFixed(2)} left.`);
  }
  holds.set(uid, r6((holds.get(uid) || 0) + usd));
  let done = false;
  return () => {
    if (done) return;
    done = true;
    holds.set(uid, Math.max(0, r6((holds.get(uid) || 0) - usd)));
  };
}

/** Charge USD to the user's LiteLLM balance (kept in the ledger until LiteLLM confirms it). */
export function charge(uid, usd, { direct = false } = {}) {
  if (!(usd > 0)) return;
  if (direct) {
    const d = today();
    led.days = { [d]: r6((led.days[d] || 0) + usd) };
  }
  if (!enabled) return save();
  led.pending[uid] = r6((led.pending[uid] || 0) + usd);
  save();
  flush(uid);
}

const queues = new Map();
function flush(uid) {
  const next = (queues.get(uid) || Promise.resolve()).then(async () => {
    const amount = led.pending[uid] || 0;
    if (amount < 0.000001 || !enabled) return;
    const c = await customer(uid);
    if (!c.found || c.maxBudget === null) return;
    const newMax = r6(Math.max(0, c.maxBudget - amount));
    const res = await fetch(`${URL_}/customer/update`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: uid, max_budget: newMax }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`LiteLLM /customer/update HTTP ${res.status}`);
    led.pending[uid] = r6((led.pending[uid] || 0) - amount);
    if (led.pending[uid] < 0.000001) delete led.pending[uid];
    save();
    console.log(`[credit] ${uid}: $${amount.toFixed(4)} charged (max_budget ${c.maxBudget} -> ${newMax})`);
  });
  const safe = next.catch((err) => console.error('[credit] charge will be retried:', uid, err.message));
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
