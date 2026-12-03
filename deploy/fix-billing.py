#!/usr/bin/env python3
"""Billing fix: a credit purchase must not give back media costs.

Before: sync_paid() set max_budget = base + ALL paid credit every time. The studio MCP takes media costs off
max_budget, so every later purchase (or any sync) wrote the full limit again and the media costs came back.
After: only the CHANGE in paid credit since the last sync is added to the current max_budget.
The first sync of each existing user after this change works like before (once), then it adds only the change.

Run on the LibreChat server:  python3 deploy/fix-billing.py      (a backup of main.py is kept next to it)
"""
import datetime
import os
import py_compile
import re
import shutil
import subprocess
import sys

MAIN = sys.argv[1] if len(sys.argv) > 1 else "/root/billing/main.py"
src = open(MAIN, encoding="utf-8").read()

if "def get_max_budget(" in src:
    print("Already fixed, nothing to do.")
    sys.exit(0)

OLD_SET = '    set_customer(uid, st["base"] + total, [] if total > 0 else [FREE_MODEL])\n'
if src.count(OLD_SET) != 1:
    sys.exit("The sync_paid line was not found exactly once - main.py is different from what was checked. Nothing changed.")
if src.count("\ndef set_customer(") != 1:
    sys.exit("def set_customer was not found exactly once. Nothing changed.")

NEW_SET = '''    total = round(total, 6)
    models = [] if total > 0 else [FREE_MODEL]
    if "applied" not in st:
        # first sync of an existing user after the fix: same as before, once
        set_customer(uid, st["base"] + total, models)
    else:
        delta = round(total - st["applied"], 6)
        if delta:
            # only the change in paid credit is added: media costs taken off max_budget stay taken
            cur = get_max_budget(uid)
            set_customer(uid, (st["base"] + st["applied"] if cur is None else cur) + delta, models)
    db.billing_users.update_one({"_id": uid}, {"$set": {"applied": total}})
'''

HELPER = '''def get_max_budget(uid):
    r = ll("GET", "/customer/info", params={"end_user_id": uid})
    if r.status_code != 200:
        return None
    j = r.json()
    v = (j.get("litellm_budget_table") or {}).get("max_budget")
    if v is None:
        v = j.get("max_budget")
    return float(v) if isinstance(v, (int, float)) else None


'''

new = src.replace(OLD_SET, NEW_SET).replace("\ndef set_customer(", "\n" + HELPER + "def set_customer(", 1)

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

# restart the billing service if it is a systemd unit or a docker container that runs this file
units = subprocess.run(["systemctl", "list-units", "--type=service", "--all", "--no-legend", "--plain"], capture_output=True, text=True).stdout
for line in units.splitlines():
    name = line.split()[0] if line.split() else ""
    if not name:
        continue
    cat = subprocess.run(["systemctl", "cat", name], capture_output=True, text=True).stdout
    if re.search(r"ExecStart=.*(/root/billing|billing/main\.py)|WorkingDirectory=/root/billing", cat):
        subprocess.run(["systemctl", "restart", name], check=False)
        state = subprocess.run(["systemctl", "is-active", name], capture_output=True, text=True).stdout.strip()
        print(f"Restarted service {name}: {state}")
        sys.exit(0 if state == "active" else 1)
print("No systemd service for /root/billing found. Restart the billing app the way you usually start it.")
