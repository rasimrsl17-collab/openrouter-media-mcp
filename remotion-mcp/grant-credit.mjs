// Gives a user credit that was not paid for: raises the customer's max_budget in LiteLLM by USD.
// Uses the same code as the Studio charges (budget.js), so a user on a shared budget row gets a personal row
// and nobody else's balance changes.
//   node grant-credit.mjs <user_id> <usd>        (run inside the studio container: deploy/grant-credit.sh)
// The balance shown on the billing page is max_budget - spend, so it rises by exactly <usd>.
// A gift does not change the Studio pack (Starter / Pro / Business come from paid credit).
import path from 'node:path';
import { charge, enabled, initBudget, pendingFor } from './budget.js';

const [uid, amountText] = process.argv.slice(2);
const usd = Number(amountText);
const URL_ = (process.env.LITELLM_URL || '').replace(/\/+$/, '');
const KEY = (process.env.LITELLM_ADMIN_KEY || process.env.LITELLM_CUSTOMER_KEY || '').trim();
const MAX_GIFT = Number(process.env.MAX_GIFT_USD || 200);
const fail = (m) => {
  console.error('ERROR: ' + m);
  process.exit(1);
};

if (!uid || !Number.isFinite(usd) || usd <= 0) fail('usage: grant-credit.mjs <user_id> <usd>   (usd > 0, e.g. 5 or 2.5)');
if (usd > MAX_GIFT) fail(`$${usd} is more than the safety limit $${MAX_GIFT} (MAX_GIFT_USD=... to change it).`);
if (!enabled) fail('credit control is off (LITELLM_URL / LITELLM_ADMIN_KEY missing, or BUDGET_DISABLED=true).');

async function info() {
  const r = await fetch(`${URL_}/customer/info?end_user_id=${encodeURIComponent(uid)}`, { headers: { Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(10_000) });
  if (r.status === 400 || r.status === 404) return null;
  if (!r.ok) fail(`LiteLLM /customer/info HTTP ${r.status}`);
  const j = await r.json();
  const max = j?.litellm_budget_table?.max_budget ?? j?.max_budget;
  return { max: typeof max === 'number' ? max : null, spend: Number(j?.spend) || 0, models: Array.isArray(j?.models) ? j.models : [], blocked: Boolean(j?.blocked) };
}

initBudget(process.env.DATA_DIR || '/data/remotion');
const before = await info();
if (!before) fail(`no LiteLLM customer with id ${uid}. The user must sign in once (or buy a pack) first, and the id must be the LibreChat user id.`);
if (before.max === null) fail('this customer has no credit limit set; buy a pack for it first.');
if (before.models.length) fail('this customer is on the free plan (limited to a model list); the gift would not unlock other models or Studio. Not changed.');
if (Math.abs(pendingFor(uid)) > 0.000001) fail('this user has charges not yet written to LiteLLM; run again in 2 minutes. Not changed.');

charge(uid, -usd); // a negative charge is "given back": max_budget goes up
for (let i = 0; i < 40 && Math.abs(pendingFor(uid)) > 0.000001; i++) await new Promise((r) => setTimeout(r, 500));
const after = await info();
const left = (x) => (x.max - x.spend).toFixed(4);
console.log(`user ${uid}: balance $${left(before)} -> $${left(after)} (limit ${before.max} -> ${after.max}, spend ${after.spend})`);
if (Math.abs(after.max - before.max - usd) > 0.00001) fail(`the limit did not rise by $${usd}; check with: bash deploy/credit-audit.sh ${uid}`);
console.log(`OK: +$${usd} added.`);
process.exit(0);
