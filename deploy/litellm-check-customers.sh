#!/usr/bin/env bash
# Run on the LiteLLM server. Read-only: shows how customer budgets are set up
# (own budget per customer, or shared budget rows such as a "paid" tier).
set -uo pipefail
CFG="$(grep -l '^model_list:' /opt/litellm/*.yaml /opt/litellm/*.yml 2>/dev/null | head -1 || true)"
C="$(docker ps --format '{{.Names}}' | grep -i litellm | grep -vi -e db -e postgres -e redis | head -1 || true)"
MK_RAW="$(grep -E '^\s+master_key:' "$CFG" 2>/dev/null | head -1 | sed -E 's/^\s+master_key:\s*//; s/^"//; s/"$//' || true)"
case "$MK_RAW" in
  os.environ/*) MK="$(docker exec "$C" printenv "${MK_RAW#os.environ/}" 2>/dev/null || true)" ;;
  *) MK="$MK_RAW" ;;
esac
[ -n "$MK" ] || { read -rs -p "LiteLLM master key: " MK; echo; }
curl -s -m 60 http://localhost:4000/customer/list -H @<(printf 'Authorization: Bearer %s\n' "$MK") > /tmp/customers.json
unset MK MK_RAW
python3 - <<'PY'
import json, collections
raw = open("/tmp/customers.json").read()
try:
    data = json.loads(raw)
except Exception:
    print("LiteLLM cavabı JSON deyil:", raw[:300]); raise SystemExit
if isinstance(data, dict):
    print("Gözlənilməz cavab:", json.dumps(data)[:300]); raise SystemExit
print("Müştəri sayı:", len(data))
counts = collections.Counter()
nobudget = 0
for c in data:
    b = (c.get("litellm_budget_table") or {}).get("budget_id") or c.get("budget_id")
    if b: counts[b] += 1
    else: nobudget += 1
shared = {b: n for b, n in counts.items() if n > 1}
print("Öz büdcəsi olan:", sum(1 for n in counts.values() if n == 1))
print("Ortaq büdcədə olan:", sum(shared.values()), "| ortaq büdcələr:", len(shared))
for b, n in sorted(shared.items(), key=lambda x: -x[1])[:10]:
    row = next((c.get("litellm_budget_table") for c in data if (c.get("litellm_budget_table") or {}).get("budget_id") == b), {}) or {}
    print(f"  {b}: {n} müştəri, max_budget={row.get('max_budget')}, budget_duration={row.get('budget_duration')}")
print("Büdcəsiz:", nobudget)
PY
rm -f /tmp/customers.json
