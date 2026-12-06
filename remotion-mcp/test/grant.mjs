// grant-credit.mjs: a gift raises the balance by exactly the amount, on a personal row or a shared row (nobody else
// changes); free-plan users, unknown users and silly amounts are refused without changing anything.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { budgets, customers, maxOf, start } from './mock.mjs';

process.chdir(new URL('..', import.meta.url).pathname);
let n = 0;
const ok = (m) => console.log(`ok ${++n} - ${m}`);
const D = `${process.env.TEST_DATA_ROOT || '/tmp'}/rm-grant-data`;
fs.rmSync(D, { recursive: true, force: true });
fs.mkdirSync(D, { recursive: true });
await start();
const env = { ...process.env, LITELLM_URL: 'http://127.0.0.1:4778', LITELLM_ADMIN_KEY: 'admin-key', DATA_DIR: D };
// async: the mock LiteLLM runs in this process and must keep answering while the script runs
const grant = (uid, usd, extra = {}) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, ['grant-credit.mjs', uid, String(usd)], { env: { ...env, ...extra } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });

customers.set('own', { spend: 1, max_budget: 10 });
let r = await grant('own', 5);
assert.equal(r.code, 0, r.out);
assert.ok(Math.abs(maxOf('own') - 15) < 1e-9 && /OK: \+\$5/.test(r.out) && /balance \$9\.0000 -> \$14\.0000/.test(r.out), r.out + maxOf('own'));
ok('personal budget row: balance 9 -> 14 (limit 10 -> 15)');

budgets.set('paid', { max_budget: 30, budget_duration: null });
customers.set('shared1', { spend: 2, budget_id: 'paid' });
customers.set('shared2', { spend: 0, budget_id: 'paid' });
r = await grant('shared1', 2.5);
assert.equal(r.code, 0, r.out);
assert.ok(Math.abs(maxOf('shared1') - 32.5) < 1e-9, r.out);
assert.equal(maxOf('shared2'), 30, 'the other customer on the shared row must not change');
assert.equal(budgets.get('paid').max_budget, 30);
ok('shared budget row: the user got a personal row (30 -> 32.5); the other user still has 30');

customers.set('free', { spend: 0, max_budget: 1, models: ['gemma'] });
r = await grant('free', 5);
assert.equal(r.code, 1);
assert.ok(/free plan/.test(r.out) && maxOf('free') === 1, r.out);
ok('free-plan user refused, nothing changed');

r = await grant('nobody', 5);
assert.equal(r.code, 1);
assert.ok(/no LiteLLM customer/.test(r.out), r.out);
ok('unknown user refused');

for (const bad of ['0', '-3', 'abc']) {
  r = await grant('own', bad);
  assert.equal(r.code, 1, bad);
}
r = await grant('own', 500);
assert.equal(r.code, 1);
assert.ok(/safety limit/.test(r.out) && maxOf('own') === 15, r.out);
ok('zero, negative, text and over-limit amounts refused; balance unchanged');

console.log('ALL ' + n + ' CHECKS PASSED');
process.exit(0);
