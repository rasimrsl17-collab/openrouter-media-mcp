#!/usr/bin/env bash
# Read-only: what the studio MCP charged each user for AI media, and each user's balance in LiteLLM now.
#   bash deploy/credit-audit.sh            -> last 24 hours, all users
#   bash deploy/credit-audit.sh <user_id>  -> one user, with the last 15 charges
# Test: run it, make one picture in LibreChat, run it again: that user's "qalıq" must drop by about the "tutuldu" amount.
set -u
NAME="${NAME:-remotion-mcp}"
docker exec -i -e ONE="${1:-}" "$NAME" node - <<'JS'
const fs = require('fs');
const e = process.env;
const DIR = e.DATA_DIR || '/data/remotion';
const since = Date.now() - 24 * 3600_000;
const read = (f) => { try { return fs.readFileSync(`${DIR}/${f}`, 'utf8'); } catch { return ''; } };
const usage = read('usage.jsonl').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const ledger = (() => { try { return JSON.parse(read('ledger.json')); } catch { return { pending: {} }; } })();
const recent = usage.filter((u) => (e.ONE ? u.uid === e.ONE : Date.parse(u.at) >= since));
const users = [...new Set(recent.map((u) => u.uid))];
if (e.ONE && !users.includes(e.ONE)) users.push(e.ONE);
console.log(`Markup (COST_MARKUP): ${e.COST_MARKUP || '1'} | qeydlər: ${recent.length}${e.ONE ? '' : ' (son 24 saat)'}`);
(async () => {
  for (const uid of users) {
    const mine = recent.filter((u) => u.uid === uid);
    const cost = mine.reduce((s, u) => s + (Number(u.cost) || 0), 0);
    const charged = mine.reduce((s, u) => s + (Number(u.charged) || 0), 0);
    let bal = 'LiteLLM-dən oxunmadı';
    try {
      const r = await fetch(`${e.LITELLM_URL.replace(/\/$/, '')}/customer/info?end_user_id=${encodeURIComponent(uid)}`, { headers: { Authorization: `Bearer ${e.LITELLM_ADMIN_KEY}` }, signal: AbortSignal.timeout(10000) });
      if (r.ok) {
        const j = await r.json();
        const max = j?.litellm_budget_table?.max_budget ?? j?.max_budget;
        bal = `limit $${max} | xərc $${(+j.spend || 0).toFixed(4)} | qalıq $${(max - (+j.spend || 0)).toFixed(4)}`;
      } else bal = `LiteLLM HTTP ${r.status}`;
    } catch (err) { bal = err.message; }
    const pend = ledger.pending?.[uid] || 0;
    console.log(`\nİstifadəçi ${uid}`);
    console.log(`  provayder xərci $${cost.toFixed(4)} | istifadəçidən tutuldu $${charged.toFixed(4)} | hələ balansa yazılmayan $${(+pend).toFixed(4)}`);
    console.log(`  LiteLLM indi: ${bal}`);
    if (e.ONE) for (const u of mine.slice(-15)) console.log(`   ${u.at.slice(0, 19)} ${u.kind} ${u.model} via ${u.via} xərc $${(+u.cost || 0).toFixed(4)} tutuldu $${(+u.charged || 0).toFixed(4)}${u.status ? ' ' + u.status : ''}`);
  }
  if (!users.length) console.log('Bu müddətdə AI media istifadəsi yoxdur.');
})();
JS
echo "--- balansa yazılma qeydləri (son 10) ---"
docker logs --since 24h "$NAME" 2>&1 | grep "\[credit\]" | tail -10
