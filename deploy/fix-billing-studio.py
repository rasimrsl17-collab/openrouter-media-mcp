#!/usr/bin/env python3
"""Studio packs: the billing app tells the studio MCP each user's pack, and the pricing page gets a Studio section.

1. main.py: GET /internal/studio-tier?uid=...  (header X-Studio-Key) -> {"tier": "starter" | "pro" | "business"}
   The pack comes from the user's paid credit (the highest: >= $70 Business, >= $17 Pro, else Starter).
   The key is made here and saved in /root/billing/.studio_tier_key; install-remotion-mcp.sh reads it from there.
2. pricing.html: "Studio" link in the menu, a Studio section under "Approximate messages per pack",
   a "BEST VALUE" badge on Business (Pro keeps "MOST POPULAR"), one Studio line and a per-dollar line on each card.
3. Old token numbers left in the page data (750,000 / 2,500,000 tokens (estimate)) -> 1,200,000 / 5,000,000.
4. azerbaijani.py: the Azerbaijani pairs for the new texts (same format as the file's own pairs).

All files are written as .new, checked, then swapped together (no half-changed state). Backups: <file>.bak-<time>.
Run on the LibreChat server:  python3 deploy/fix-billing-studio.py   then  cd /root/billing && docker compose up -d --build
"""
import datetime
import json
import os
import py_compile
import re
import secrets
import shutil
import sys

D = sys.argv[1] if len(sys.argv) > 1 else "/root/billing"
stamp = f"{datetime.datetime.now():%Y%m%d-%H%M%S}"
KEYFILE = os.path.join(D, ".studio_tier_key")


def read(f):
    p = os.path.join(D, f)
    return open(p, encoding="utf-8").read() if os.path.exists(p) else None


texts = {f: read(f) for f in ("main.py", "pricing.html", "azerbaijani.py", "landing.py", "legal.py")}
texts = {f: t for f, t in texts.items() if t is not None}
for need in ("main.py", "pricing.html"):
    if need not in texts:
        sys.exit(f"{need} not found in {D}. Nothing changed.")
new = dict(texts)

if "def studio_tier(" in texts["main.py"] and 'id="studio"' in texts["pricing.html"]:
    print("Already changed, nothing to do.")
    sys.exit(0)

# ------------------------------------------------------------------ 1. main.py endpoint
src = new["main.py"]
if "def studio_tier(" not in src:
    if not re.search(r"^app\s*=\s*FastAPI\(", src, re.M):
        sys.exit("main.py: 'app = FastAPI(' not found. Nothing changed.")
    if "db.billing_users" not in src:
        sys.exit("main.py: db.billing_users not found. Nothing changed.")
    key = open(KEYFILE).read().strip() if os.path.exists(KEYFILE) else secrets.token_hex(32)
    m = re.search(r"^(async\s+)?def sync_paid\(\s*(\w+)\s*\)", src, re.M)
    is_async = bool(m and m.group(1))
    if m:
        sync = ("        await sync_paid(uid)\n" if is_async else "        sync_paid(uid)\n")
        sync = "    try:  # fresh paid credit (new purchases, ended packs)\n" + sync + "    except Exception as e:\n        print('studio-tier sync', uid, e)\n"
    else:
        sync = ""
    block = f'''

# ---- Studio pack for the studio MCP (added by fix-billing-studio.py) ----
import hmac as _st_hmac
from fastapi import Header as _StHeader, HTTPException as _StHTTPException

STUDIO_TIER_KEY = {json.dumps(key)}


@app.get("/internal/studio-tier")
@app.get("/billing/internal/studio-tier")
{"async " if is_async else ""}def studio_tier(uid: str, x_studio_key: str = _StHeader("")):
    if not _st_hmac.compare_digest(x_studio_key.encode(), STUDIO_TIER_KEY.encode()):
        raise _StHTTPException(status_code=403)
{sync}    st = db.billing_users.find_one({{"_id": uid}}) or {{}}
    total = float(st.get("applied") or 0)
    tier = "business" if total >= 69.99 else "pro" if total >= 16.99 else "starter"
    return {{"tier": tier}}

'''
    mm = re.search(r'^if __name__ == ["\']__main__["\']:', src, re.M)
    src = src[: mm.start()] + block.lstrip("\n") + "\n" + src[mm.start():] if mm else src.rstrip("\n") + "\n" + block
    new["main.py"] = src
else:
    key = open(KEYFILE).read().strip() if os.path.exists(KEYFILE) else None

# ------------------------------------------------------------------ 2. pricing page
OK = '<svg class="w-4 h-4 text-emerald-400 mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.4"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>'
NO = '<svg class="w-4 h-4 text-gray-500 mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>'


def li(t, yes=True):
    cls = "" if yes else ' class="text-gray-400"'
    return f'<li class="flex items-start gap-2.5">{OK if yes else NO}<span{cls}>{t}</span></li>'


def card(name, items, badge="", hi=False):
    b = (f'<div class="absolute -top-3.5 left-1/2 -translate-x-1/2"><span class="inline-flex whitespace-nowrap px-3.5 py-1 rounded-full text-xs font-extrabold uppercase tracking-wider {badge[1]}">{badge[0]}</span></div>' if badge else "")
    box = "border-2 border-emerald-500 pro-card-glow" if hi else "bg-velo-card border border-velo-border"
    return (f'<div class="relative rounded-2xl p-6 {box}">{b}'
            f'<div class="{"pt-1" if badge else ""}"><h3 class="text-lg font-bold text-white uppercase tracking-wide">{name}</h3></div>'
            f'<ul class="mt-5 space-y-3 text-sm text-gray-200">{"".join(items)}</ul></div>')


STRONG = '<strong class="text-white">%s</strong>'
AIL = 'AI credit for %s'
POP = ("★ MOST POPULAR", "bg-emerald-600 text-white")
BEST = ("◆ BEST VALUE", "bg-white text-black")
FREE_TOOLS = ["Video editor: cut, join, resize", "Word-by-word captions", "Long video to short clips", "Stock photos and videos",
              "312 sound effects", "Thumbnail maker", "Social posting and scheduling (Pro and Business)"]
SECTION = f'''  <section id="studio" class="py-14 px-4 sm:px-6 lg:px-8 max-w-6xl mx-auto">
    <div class="text-center mb-8">
      <span class="text-xs font-bold uppercase tracking-widest text-emerald-400">Velorafy Studio</span>
      <h2 class="mt-2 text-2xl sm:text-4xl font-bold text-white">What you can make with Studio in each pack</h2>
      <p class="mt-3 text-gray-300 max-w-2xl mx-auto">Editing, captions, clips, stock, sound effects and thumbnails are in every pack and do not use your AI credit. Only AI pictures, video, music and voice use credit.</p>
    </div>
    <div class="grid gap-6 md:grid-cols-3 items-stretch">
{card("Starter", [li("About 10 short videos (30 s)"), li(AIL % "~500 AI pictures, ~3 AI videos or ~35 songs"), li("Videos up to 1 minute, 720p"), li("Clips from videos up to 30 minutes"), li("10 edits, 20 stock searches and 20 sound effects a day"), li("No social posting", False)])}
{card("Pro", [li("About 50 short videos, or about 17 made fully with AI"), li(AIL % "~2,400 AI pictures, ~17 AI videos or ~180 songs"), li("Videos up to 5 minutes, 1080p"), li("Clips from 1-hour videos and podcasts"), li("30 edits, 90 stock searches and 90 sound effects a day"), li("Post to 10 social networks, with scheduling (10 a day)"), li(STRONG % "60% more tokens per dollar than Starter")], POP, True)}
{card("Business", [li("About 200 short videos, or about 70 made fully with AI"), li(AIL % "~10,000 AI pictures, ~70 AI videos or ~750 songs"), li("Videos up to 10 minutes, 1080p"), li("Clips from videos up to 90 minutes"), li("60 edits, 300 stock searches and 300 sound effects a day"), li("30 posts a day, with scheduling"), li("Priority queue: your videos are made first"), li(STRONG % "Twice the tokens per dollar of Starter")], BEST)}
    </div>
    <div class="mt-8 bg-velo-card border border-velo-border rounded-2xl p-6">
      <div class="flex flex-col sm:flex-row sm:items-baseline justify-between gap-2">
        <h3 class="text-lg font-bold text-white">Included in every pack, without using AI credit</h3>
        <span class="text-xs text-emerald-300">Other platforms sell these as separate subscriptions</span>
      </div>
      <ul class="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-sm text-gray-200">{"".join(li(t) for t in FREE_TOOLS)}</ul>
      <p class="mt-4 text-xs text-gray-400">The Studio assistant's own messages use a little credit, like any chat. Turning speech into text for clips uses about 1% of the Starter credit per hour of video.</p>
    </div>
    <p class="text-gray-400 text-sm mt-4">AI amounts are alternatives from one shared credit (pictures or videos or songs), for the cheapest quality. Video numbers are estimates for 30-second videos and depend on the quality you choose and how much of each video is made with AI.</p>
  </section>
'''

P = new["pricing.html"]
PAGE = [
    ('<a href="#comparison" class="hover:text-white transition-colors">Comparison</a>',
     '<a href="#studio" class="hover:text-white transition-colors">Studio</a>\n      <a href="#comparison" class="hover:text-white transition-colors">Comparison</a>'),
    ("★ MOST POPULAR</span></div>':'';",
     "★ MOST POPULAR</span></div>':p.best?'<div class=\"absolute -top-3.5 left-1/2 -translate-x-1/2\"><span class=\"inline-flex whitespace-nowrap px-3.5 py-1 rounded-full text-xs font-extrabold uppercase tracking-wider bg-white text-black\">◆ BEST VALUE</span></div>':'';"),
    ("cta:'Get Business',", "cta:'Get Business',best:true,"),
    ("'Credit valid for 12 months','One-time payment, no auto-renewal']},\n {key:'30'",
     "'Studio agent: videos up to 1 minute','Credit valid for 12 months','One-time payment, no auto-renewal']},\n {key:'30'"),
    ("'Credit valid for 12 months','One-time payment, no auto-renewal']},\n {key:'100'",
     "'Studio agent: 5-minute 1080p videos and social posting','60% more tokens per dollar than Starter','Credit valid for 12 months','One-time payment, no auto-renewal']},\n {key:'100'"),
    ("'Credit valid for 12 months','One-time payment, no auto-renewal']}\n];",
     "'Studio agent: 10-minute videos and priority queue','Twice the tokens per dollar of Starter','Credit valid for 12 months','One-time payment, no auto-renewal']}\n];"),
]
if 'id="studio"' not in P:
    for old, rep in PAGE:
        n = P.count(old)
        if n != 1:
            sys.exit(f"pricing.html: expected 1 of {old[:70]!r}, found {n}. Nothing changed.")
        P = P.replace(old, rep)
    # the "Approximate messages per pack" section is replaced by the Studio section
    a = P.find('<section id="cost-table"')
    if a < 0 or P.count('<section id="cost-table"') != 1:
        sys.exit("pricing.html: the cost-table section was not found exactly once. Nothing changed.")
    a = P.rfind("\n", 0, a) + 1
    b = P.find("</section>", a)
    b = P.find("\n", b) + 1
    P = P[:a] + SECTION + P[b:]
    new["pricing.html"] = P

# ------------------------------------------------------------------ 3. old token numbers in the page data
for f in list(new):
    if f.endswith((".py", ".html")):
        t = new[f]
        t = t.replace("750,000 tokens (estimate)", "1,200,000 tokens (estimate)").replace("2,500,000 tokens (estimate)", "5,000,000 tokens (estimate)")
        new[f] = t

# ------------------------------------------------------------------ 4. Azerbaijani pairs
AZ = [
    ("What you can make with Studio in each pack", "Hər paketdə Studio ilə nə hazırlaya bilərsiniz"),
    ("Editing, captions, clips, stock, sound effects and thumbnails are in every pack and do not use your AI credit. Only AI pictures, video, music and voice use credit.",
     "Montaj, subtitr, klip, stok, səs effektləri və thumbnail hər paketə daxildir və AI balansınızdan istifadə etmir. Balansdan yalnız AI şəkil, video, musiqi və səs istifadə edir."),
    ("About 10 short videos (30 s)", "Təxminən 10 qısa video (30 san)"),
    ("Videos up to 1 minute, 720p", "1 dəqiqəyə qədər video, 720p"),
    ("Clips from videos up to 30 minutes", "30 dəqiqəyə qədər videodan klip"),
    ("10 edits, 20 stock searches and 20 sound effects a day", "Gündə 10 montaj, 20 stok axtarışı və 20 səs effekti"),
    ("No social posting", "Sosial paylaşım yoxdur"),
    ("About 50 short videos, or about 17 made fully with AI", "Təxminən 50 qısa video və ya tam AI ilə təxminən 17 video"),
    ("Videos up to 5 minutes, 1080p", "5 dəqiqəyə qədər video, 1080p"),
    ("Clips from 1-hour videos and podcasts", "1 saatlıq video və podkastlardan klip"),
    ("30 edits, 90 stock searches and 90 sound effects a day", "Gündə 30 montaj, 90 stok axtarışı və 90 səs effekti"),
    ("Post to 10 social networks, with scheduling (10 a day)", "10 sosial şəbəkədə paylaşım, planlama ilə (gündə 10)"),
    ("60% more tokens per dollar than Starter", "Starter-dən hər dollara 60% çox token"),
    ("About 200 short videos, or about 70 made fully with AI", "Təxminən 200 qısa video və ya tam AI ilə təxminən 70 video"),
    ("Videos up to 10 minutes, 1080p", "10 dəqiqəyə qədər video, 1080p"),
    ("Clips from videos up to 90 minutes", "90 dəqiqəyə qədər videodan klip"),
    ("60 edits, 300 stock searches and 300 sound effects a day", "Gündə 60 montaj, 300 stok axtarışı və 300 səs effekti"),
    ("30 posts a day, with scheduling", "Gündə 30 paylaşım, planlama ilə"),
    ("Priority queue: your videos are made first", "Prioritet növbə: videolarınız birinci hazırlanır"),
    ("Twice the tokens per dollar of Starter", "Starter-dən hər dollara 2 dəfə çox token"),
    ("Included in every pack, without using AI credit", "Hər paketə daxildir, AI balansından istifadə etmir"),
    ("Other platforms sell these as separate subscriptions", "Başqa platformalar bunları ayrıca abunə ilə satır"),
    ("Video editor: cut, join, resize", "Video redaktor: kəsmək, birləşdirmək, ölçü dəyişmək"),
    ("Word-by-word captions", "Söz-söz subtitr"),
    ("Long video to short clips", "Uzun videodan qısa kliplər"),
    ("Stock photos and videos", "Stok şəkil və videolar"),
    ("312 sound effects", "312 səs effekti"),
    ("Thumbnail maker", "Thumbnail hazırlamaq"),
    ("Social posting and scheduling (Pro and Business)", "Sosial paylaşım və planlama (Pro və Business)"),
    ("The Studio assistant's own messages use a little credit, like any chat. Turning speech into text for clips uses about 1% of the Starter credit per hour of video.",
     "Studio köməkçisinin öz mesajları, hər çat kimi, balansdan az istifadə edir. Klip üçün nitqi mətnə çevirmək hər saatlıq videoya Starter balansının təxminən 1%-ni işlədir."),
    ("Video numbers are estimates for 30-second videos and depend on the quality you choose and how much of each video is made with AI.",
     "Video rəqəmləri 30 saniyəlik videolar üçün təxminidir və seçdiyiniz keyfiyyətdən və videonun nə qədərinin AI ilə hazırlanmasından asılıdır."),
    ("Studio agent: videos up to 1 minute", "Studio agent: 1 dəqiqəyə qədər video"),
    ("Studio agent: 5-minute 1080p videos and social posting", "Studio agent: 5 dəqiqəlik 1080p video və sosial paylaşım"),
    ("Studio agent: 10-minute videos and priority queue", "Studio agent: 10 dəqiqəlik video və prioritet növbə"),
    ("BEST VALUE", "ƏN SƏRFƏLİ"),
    ("AI credit for ~500 AI pictures, ~3 AI videos or ~35 songs", "AI balansı: ~500 AI şəkil, ~3 AI video və ya ~35 mahnı"),
    ("AI credit for ~2,400 AI pictures, ~17 AI videos or ~180 songs", "AI balansı: ~2,400 AI şəkil, ~17 AI video və ya ~180 mahnı"),
    ("AI credit for ~10,000 AI pictures, ~70 AI videos or ~750 songs", "AI balansı: ~10,000 AI şəkil, ~70 AI video və ya ~750 mahnı"),
    ("AI amounts are alternatives from one shared credit (pictures or videos or songs), for the cheapest quality. ", "AI rəqəmləri eyni balansdan alternativlərdir (şəkil, video və ya mahnı), ən ucuz keyfiyyət üçün. "),
]
az_note = ""
if "azerbaijani.py" in new and "What you can make with Studio in each pack" not in new["azerbaijani.py"]:
    lines = new["azerbaijani.py"].split("\n")
    at = None
    for i, line in enumerate(lines):
        if "About five times the credit of Starter." in line or "MOST POPULAR" in line:
            at = i
            break
    fmt = None
    if at is not None:
        l = lines[at]
        md = re.match(r"^(\s*)([\"'])(?:\\.|(?!\2).)*\2\s*:\s*\2(?:\\.|(?!\2).)*\2\s*,\s*$", l)
        mt = re.match(r"^(\s*)\(\s*([\"'])(?:\\.|(?!\2).)*\2\s*,\s*\2(?:\\.|(?!\2).)*\2\s*\)\s*,\s*$", l)
        if md:
            fmt = ("dict", md.group(1), md.group(2))
        elif mt:
            fmt = ("tuple", mt.group(1), mt.group(2))
    if fmt:
        kind, ind, q = fmt

        def s(x):
            return q + x.replace("\\", "\\\\").replace(q, "\\" + q) + q

        add = [f"{ind}{s(a)}: {s(b)}," if kind == "dict" else f"{ind}({s(a)}, {s(b)})," for a, b in AZ]
        lines[at + 1:at + 1] = add
        new["azerbaijani.py"] = "\n".join(lines)
    else:
        az_note = "azerbaijani.py: its pair format was not recognised; the Azerbaijani texts were NOT added (the page shows English there)."

# ------------------------------------------------------------------ write all, check, swap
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
if key and not os.path.exists(KEYFILE):
    fd = os.open(KEYFILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.write(fd, key.encode())
    os.close(fd)
    print(f"key saved in {KEYFILE}")
if az_note:
    print(az_note)
print("Done. Rebuild:  cd /root/billing && docker compose up -d --build")
