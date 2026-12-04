#!/usr/bin/env python3
"""New API credit for the packs: $30 -> $17 (was $10.50), $100 -> $70 (was $35). The $10 pack stays $3.50.

Changes the credit in PLANS and every token / message estimate shown for the $30 and $100 packs
(pricing page, landing page, Plan & Credits page). Token estimates keep the old rate (250,000 tokens per $3.50).
Only purchases made after this change get the new credit; earlier payments keep what they paid for.

Run on the LibreChat server:  python3 deploy/fix-billing-packs.py   then rebuild the billing container.
Backups of every changed file are kept next to it.
"""
import datetime
import os
import py_compile
import re
import shutil
import sys

D = sys.argv[1] if len(sys.argv) > 1 else "/root/billing"
stamp = f"{datetime.datetime.now():%Y%m%d-%H%M%S}"

# (file, old, new) - each old text must be found exactly once (or the count given)
CHANGES = [
    ("main.py", '"usd": 30,  "credit": 10.50}', '"usd": 30,  "credit": 17.00}'),
    ("main.py", '"usd": 100, "credit": 35.00}', '"usd": 100, "credit": 70.00}'),
    ("main.py", '30: ("Pro", 750000), 100: ("Business", 2500000)', '30: ("Pro", 1200000), 100: ("Business", 5000000)'),
    ("landing.py", '("Pro", "$30", "≈ 750,000"', '("Pro", "$30", "≈ 1,200,000"'),
    ("landing.py", '("Business", "$100", "≈ 2,500,000"', '("Business", "$100", "≈ 5,000,000"'),
    ("pricing.html", "about 750,000</td>", "about 1,200,000</td>"),
    ("pricing.html", "about 2,500,000</td>", "about 5,000,000</td>"),
    ("pricing.html", "tokens:'≈ 750,000'", "tokens:'≈ 1,200,000'"),
    ("pricing.html", "tokens:'≈ 2,500,000'", "tokens:'≈ 5,000,000'"),
    ("pricing.html", "≈ 750,000</strong> tokens", "≈ 1,200,000</strong> tokens"),
    ("pricing.html", "≈ 2,500,000</strong> tokens", "≈ 5,000,000</strong> tokens"),
    ("pricing.html", "750,000 tokens</span>, three times the Starter credit.", "1,200,000 tokens</span>, about five times the Starter credit."),
    ("pricing.html", "2,500,000 tokens</span>", "5,000,000 tokens</span>"),
    ("pricing.html", "desc:'Three times the credit of Starter.'", "desc:'About five times the credit of Starter.'"),
]

# messages per model on the pricing cards: $10 card x 17/3.5 ($30) and x 70/3.5 ($100), rounded
CARD30 = [("~175", "~280"), ("~440", "~700"), ("~870", "~1,400"), ("~870", "~1,400"), ("~7,500", "~12,100"),
          ("~17,500", "~28,200"), ("~20,700", "~33,500"), ("~87,000", "~141,000")]
CARD100 = [("~580", "~1,160"), ("~1,450", "~2,900"), ("~2,900", "~5,800"), ("~2,900", "~5,800"), ("~25,000", "~50,000"),
           ("~58,000", "~116,000"), ("~69,000", "~138,000"), ("~290,000", "~580,000")]


def cards(html):
    """Replaces the per-model numbers in order inside the $30 card and the $100 card only."""
    a = html.find(">$30 pack</h3>")
    b = html.find(">$100 pack</h3>")
    if a < 0 or b < 0 or b < a:
        raise SystemExit("pricing.html: the $30 / $100 cards were not found. Nothing changed.")
    end = html.find("</div></div></div>", b)
    end = len(html) if end < 0 else end

    def swap(part, pairs):
        out, pos = [], 0
        for old, new in pairs:
            m = re.compile(r">" + re.escape(old) + r"<").search(part, pos)
            if not m:
                raise SystemExit(f"pricing.html: {old} not found in its card. Nothing changed.")
            out.append(part[pos:m.start()] + ">" + new + "<")
            pos = m.end()
        return "".join(out) + part[pos:]

    return html[:a] + swap(html[a:b], CARD30) + swap(html[b:end], CARD100) + html[end:]


texts = {}
for f in {c[0] for c in CHANGES}:
    p = os.path.join(D, f)
    texts[f] = open(p, encoding="utf-8").read()

if '"credit": 17.00' in texts["main.py"]:
    print("Already changed, nothing to do.")
    sys.exit(0)

new = dict(texts)
for f, old, rep in CHANGES:
    n = new[f].count(old)
    if n != 1:
        sys.exit(f"{f}: expected 1 '{old}', found {n}. Nothing changed.")
    new[f] = new[f].replace(old, rep)
new["pricing.html"] = cards(new["pricing.html"])

# Azerbaijani page translations: the English keys changed above, so their pairs change too
azp = os.path.join(D, "azerbaijani.py")
if os.path.exists(azp):
    texts["azerbaijani.py"] = open(azp, encoding="utf-8").read()
    lines = texts["azerbaijani.py"].split("\n")
    for i, line in enumerate(lines):
        if "Three times the credit of Starter." in line or "three times the Starter credit" in line:
            line = line.replace("Three times the credit of Starter.", "About five times the credit of Starter.")
            line = line.replace("three times the Starter credit", "about five times the Starter credit")
            line = line.replace("750,000", "1,200,000").replace("750 000", "1 200 000")
            line = re.sub(r"üç dəfə|üç qat", "təxminən beş dəfə", line)
            lines[i] = line
    new["azerbaijani.py"] = "\n".join(lines)

# write all new files first, check them, then swap them in together (no half-changed state)
changed = [f for f in new if new[f] != texts[f]]
for f in changed:
    p = os.path.join(D, f)
    open(p + ".new", "w", encoding="utf-8").write(new[f])
    if f.endswith(".py"):
        try:
            py_compile.compile(p + ".new", doraise=True)
        except py_compile.PyCompileError as e:
            for g in changed:
                if os.path.exists(os.path.join(D, g) + ".new"):
                    os.remove(os.path.join(D, g) + ".new")
            sys.exit(f"{f} does not compile after the change ({e}). Nothing changed.")
for f in changed:
    p = os.path.join(D, f)
    shutil.copy2(p, f"{p}.bak-{stamp}")
    os.replace(p + ".new", p)
    print(f"changed {f} (backup {f}.bak-{stamp})")

# anything that still talks about the old size (to be checked by hand)
for f in ("azerbaijani.py", "landing.py", "legal.py", "pricing.html"):
    p = os.path.join(D, f)
    if os.path.exists(p):
        for i, line in enumerate(open(p, encoding="utf-8"), 1):
            if re.search(r"three times|Three times|üç dəfə|üç qat|750,000|750 000|2,500,000|2 500 000|10\.50|\$35\b", line):
                print(f"CHECK {f}:{i}: {line.strip()[:160]}")
print("Done. Rebuild:  cd /root/billing && docker compose up -d --build")
