#!/usr/bin/env python3
"""Billing page fix: the balance shown to the user must include media costs.

Before: remaining = base + paid - spend. Media costs (video, voice, music...) are taken off max_budget by the
studio MCP, not added to spend, so the page did not see them and showed too much credit.
After: remaining = max_budget - spend (what LiteLLM really allows), falling back to the old sum if LiteLLM
does not answer. Needs deploy/fix-billing.py first (it adds get_max_budget).

Run on the LibreChat server:  python3 deploy/fix-billing-balance.py      (then rebuild the billing container)
"""
import datetime
import os
import py_compile
import shutil
import sys

MAIN = sys.argv[1] if len(sys.argv) > 1 else "/root/billing/main.py"
src = open(MAIN, encoding="utf-8").read()

if "def left_now(" in src:
    print("Already fixed, nothing to do.")
    sys.exit(0)
if "def get_max_budget(" not in src:
    sys.exit("Run deploy/fix-billing.py first. Nothing changed.")

OLD = 'max(0.0, st.get("base", 0) + paid - get_spend(uid))'
if src.count(OLD) != 1:
    sys.exit("The balance line was not found exactly once - main.py is different from what was checked. Nothing changed.")

HELPER = '''def left_now(uid, fallback_total):
    """Credit left = max_budget - spend (media costs lower max_budget); the old sum if LiteLLM does not answer."""
    cur = get_max_budget(uid)
    total = fallback_total if cur is None else cur
    return max(0.0, total - get_spend(uid))


'''
new = src.replace(OLD, 'left_now(uid, st.get("base", 0) + paid)').replace("\ndef set_customer(", "\n" + HELPER + "def set_customer(", 1)

backup = f"{MAIN}.bak-{datetime.datetime.now():%Y%m%d-%H%M%S}"
shutil.copy2(MAIN, backup)
tmp = MAIN + ".new"
open(tmp, "w", encoding="utf-8").write(new)
try:
    py_compile.compile(tmp, doraise=True)
except py_compile.PyCompileError as e:
    os.remove(tmp)
    sys.exit(f"The fixed file does not compile, nothing changed: {e}")
os.replace(tmp, MAIN)
print(f"main.py fixed. Backup: {backup}")
print("Now rebuild the billing container:  cd /root/billing && docker compose up -d --build")
