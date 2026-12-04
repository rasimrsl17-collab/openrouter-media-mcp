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


def card(name, items, ai, badge="", hi=False):
    b = (f'<div class="absolute -top-3.5 left-1/2 -translate-x-1/2"><span class="inline-flex whitespace-nowrap px-3.5 py-1 rounded-full text-xs font-extrabold uppercase tracking-wider {badge[1]}">{badge[0]}</span></div>' if badge else "")
    box = "border-2 border-emerald-500 pro-card-glow" if hi else "bg-velo-card border border-velo-border"
    line = "border-emerald-500/30" if hi else "border-velo-border"
    return (f'<div class="relative rounded-2xl p-6 flex flex-col {box}">{b}'
            f'<div class="{"pt-1" if badge else ""}"><h3 class="text-lg font-bold text-white uppercase tracking-wide">{name}</h3></div>'
            f'<ul class="mt-5 space-y-2.5 text-sm text-gray-200">{"".join(items)}</ul>'
            f'<div class="mt-5 pt-4 border-t {line}"><p class="text-xs font-semibold uppercase tracking-wider text-emerald-300">{AI_HEAD}</p>'
            f'<ul class="mt-3 space-y-2 text-sm text-gray-200">{"".join(li(x) for x in ai)}</ul></div></div>')


STRONG = '<strong class="text-white">%s</strong>'
AI_HEAD = "AI credit, enough for one of these"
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
{card("Starter", [li("Videos up to 1 minute, 720p"), li("Clips from videos up to 30 minutes"), li("10 edits a day"), li("20 stock searches a day"), li("20 sound effects a day"), li("No social posting", False)],
      ["~500 AI pictures", "~3 AI videos (30 s)", "~35 songs", "~10 short videos with stock and AI voice"])}
{card("Pro", [li("Videos up to 5 minutes, 1080p"), li("Clips from 1-hour videos and podcasts"), li("30 edits a day"), li("90 stock searches a day"), li("90 sound effects a day"), li("Social posting: 1 post a day, 3 days a week"), li("Scheduled posts"), li(STRONG % "60% more tokens per dollar than Starter")],
      ["~2,400 AI pictures", "~17 AI videos (30 s)", "~180 songs", "~50 short videos with stock and AI voice"], POP, True)}
{card("Business", [li("Videos up to 10 minutes, 1080p"), li("Clips from videos up to 90 minutes"), li("60 edits a day"), li("300 stock searches a day"), li("300 sound effects a day"), li("Social posting: 3 posts a day, every day"), li("Scheduled posts"), li("Priority queue: your videos are made first"), li(STRONG % "Twice the tokens per dollar of Starter")],
      ["~10,000 AI pictures", "~70 AI videos (30 s)", "~750 songs", "~200 short videos with stock and AI voice"], BEST)}
    </div>
    <div class="mt-8 bg-velo-card border border-velo-border rounded-2xl p-6">
      <div class="flex flex-col sm:flex-row sm:items-baseline justify-between gap-2">
        <h3 class="text-lg font-bold text-white">Included in every pack, without using AI credit</h3>
        <span class="text-xs text-emerald-300">Other platforms sell these as separate subscriptions</span>
      </div>
      <ul class="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-sm text-gray-200">{"".join(li(t) for t in FREE_TOOLS)}</ul>
      <p class="mt-4 text-xs text-gray-400">The Studio assistant's own messages use a little credit, like any chat. Turning speech into text for clips uses about 1% of the Starter credit per hour of video.</p>
    </div>
    <p class="text-gray-400 text-sm mt-4">AI amounts come from one shared credit: pictures, videos or songs, at the lowest quality. Videos are counted as 30 seconds long.</p>
  </section>
'''


def block_span(html, start_marker):
    """(start of the line, end of the line holding its </section>) of the section that starts with start_marker, or None."""
    if html.count(start_marker) != 1:
        return None
    a = html.rfind("\n", 0, html.find(start_marker)) + 1
    b = html.find("\n", html.find("</section>", a)) + 1
    return a, b


P = new["pricing.html"]
NAV = '<a href="#comparison" class="hover:text-white transition-colors">Comparison</a>'
if 'href="#studio"' not in P:
    if P.count(NAV) != 1:
        sys.exit("pricing.html: the Comparison menu link was not found. Nothing changed.")
    P = P.replace(NAV, '<a href="#studio" class="hover:text-white transition-colors">Studio</a>\n      ' + NAV)
if "p.best?" not in P:
    old = "★ MOST POPULAR</span></div>':'';"
    if P.count(old) != 1 or P.count("cta:'Get Business',") != 1:
        sys.exit("pricing.html: the card badge code was not found. Nothing changed.")
    P = P.replace(old, "★ MOST POPULAR</span></div>':p.best?'<div class=\"absolute -top-3.5 left-1/2 -translate-x-1/2\"><span class=\"inline-flex whitespace-nowrap px-3.5 py-1 rounded-full text-xs font-extrabold uppercase tracking-wider bg-white text-black\">◆ BEST VALUE</span></div>':'';")
    P = P.replace("cta:'Get Business',", "cta:'Get Business',best:true,")

# plan cards: one plain "Studio agent" line (older versions of this script wrote longer lines; they are replaced)
for old in ("'Studio: videos up to 1 minute',", "'Studio agent: videos up to 1 minute',",
            "'Studio: 5-minute 1080p videos and social posting','60% more tokens per dollar than Starter',",
            "'Studio agent: 5-minute 1080p videos and social posting','60% more tokens per dollar than Starter',",
            "'Studio: 10-minute videos and priority queue','Twice the tokens per dollar of Starter',",
            "'Studio agent: 10-minute videos and priority queue','Twice the tokens per dollar of Starter',"):
    P = P.replace(old, "'Studio agent',")
if P.count("'Studio agent',") == 0:
    for nxt in ("},\n {key:'30'", "},\n {key:'100'", "}\n];"):
        old = "'Credit valid for 12 months','One-time payment, no auto-renewal']" + nxt
        if P.count(old) != 1:
            sys.exit(f"pricing.html: plan card list before {nxt.strip()!r} not found. Nothing changed.")
        P = P.replace(old, "'Studio agent','Credit valid for 12 months','One-time payment, no auto-renewal']" + nxt)
elif P.count("'Studio agent',") != 3:
    sys.exit(f"pricing.html: expected 3 'Studio agent' card lines, found {P.count(chr(39) + 'Studio agent' + chr(39) + ',')}. Nothing changed.")

# Studio section: replaces an older Studio section, else the "Approximate messages per pack" section
span = block_span(P, '<section id="studio"')
if span:
    P = P[:span[0]] + SECTION + P[span[1]:]
cost = block_span(P, '<section id="cost-table"')
if cost:
    P = P[:cost[0]] + ("" if span else SECTION) + P[cost[1]:]
if not span and not cost:
    sys.exit("pricing.html: neither the Studio section nor the cost-table section was found. Nothing changed.")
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
    ("Videos up to 1 minute, 720p", "1 dəqiqəyə qədər video, 720p"),
    ("Videos up to 5 minutes, 1080p", "5 dəqiqəyə qədər video, 1080p"),
    ("Videos up to 10 minutes, 1080p", "10 dəqiqəyə qədər video, 1080p"),
    ("Clips from videos up to 30 minutes", "30 dəqiqəyə qədər videodan klip"),
    ("Clips from 1-hour videos and podcasts", "1 saatlıq video və podkastlardan klip"),
    ("Clips from videos up to 90 minutes", "90 dəqiqəyə qədər videodan klip"),
    ("10 edits a day", "Gündə 10 montaj"), ("30 edits a day", "Gündə 30 montaj"), ("60 edits a day", "Gündə 60 montaj"),
    ("20 stock searches a day", "Gündə 20 stok axtarışı"), ("90 stock searches a day", "Gündə 90 stok axtarışı"), ("300 stock searches a day", "Gündə 300 stok axtarışı"),
    ("20 sound effects a day", "Gündə 20 səs effekti"), ("90 sound effects a day", "Gündə 90 səs effekti"), ("300 sound effects a day", "Gündə 300 səs effekti"),
    ("No social posting", "Sosial paylaşım yoxdur"),
    ("Social posting: 1 post a day, 3 days a week", "Sosial paylaşım: həftədə 3 gün, gündə 1 paylaşım"),
    ("Social posting: 3 posts a day, every day", "Sosial paylaşım: hər gün 3 paylaşım"),
    ("Scheduled posts", "Paylaşımı vaxta qoymaq"),
    ("Priority queue: your videos are made first", "Prioritet növbə: videolarınız birinci hazırlanır"),
    ("60% more tokens per dollar than Starter", "Starter-dən hər dollara 60% çox token"),
    ("Twice the tokens per dollar of Starter", "Starter-dən hər dollara 2 dəfə çox token"),
    ("AI credit, enough for one of these", "AI balansı, bunlardan birinə çatır"),
    ("~500 AI pictures", "~500 AI şəkil"), ("~2,400 AI pictures", "~2,400 AI şəkil"), ("~10,000 AI pictures", "~10,000 AI şəkil"),
    ("~3 AI videos (30 s)", "~3 AI video (30 san)"), ("~17 AI videos (30 s)", "~17 AI video (30 san)"), ("~70 AI videos (30 s)", "~70 AI video (30 san)"),
    ("~35 songs", "~35 mahnı"), ("~180 songs", "~180 mahnı"), ("~750 songs", "~750 mahnı"),
    ("~10 short videos with stock and AI voice", "~10 qısa video (stok + AI səs)"),
    ("~50 short videos with stock and AI voice", "~50 qısa video (stok + AI səs)"),
    ("~200 short videos with stock and AI voice", "~200 qısa video (stok + AI səs)"),
    ("Included in every pack, without using AI credit", "Hər paketə daxildir, AI balansından istifadə etmir"),
    ("Other platforms sell these as separate subscriptions", "Başqa platformalar bunları ayrıca abunə ilə satır"),
    ("Video editor: cut, join, resize", "Video redaktor: kəsmək, birləşdirmək, ölçü dəyişmək"),
    ("Word-by-word captions", "Söz-söz subtitr"),
    ("Long video to short clips", "Uzun videodan qısa kliplər"),
    ("Stock photos and videos", "Stok şəkil və videolar"),
    ("312 sound effects", "312 səs effekti"),
    ("Thumbnail maker", "Thumbnail hazırlamaq"),
    ("Social posting and scheduling (Pro and Business)", "Sosial paylaşım və vaxta qoymaq (Pro və Business)"),
    ("The Studio assistant's own messages use a little credit, like any chat. Turning speech into text for clips uses about 1% of the Starter credit per hour of video.",
     "Studio köməkçisinin öz mesajları, hər çat kimi, balansdan az istifadə edir. Klip üçün nitqi mətnə çevirmək hər saatlıq videoya Starter balansının təxminən 1%-ni işlədir."),
    ("AI amounts come from one shared credit: pictures, videos or songs, at the lowest quality. Videos are counted as 30 seconds long.",
     "AI rəqəmləri eyni balansdandır: şəkil, video və ya mahnı, ən aşağı keyfiyyətdə. Videolar 30 saniyəlik hesablanıb."),
    ("Studio agent", "Studio agent"),
    ("BEST VALUE", "ƏN SƏRFƏLİ"),
]
az_note = ""
AZ = [(a, b) for a, b in AZ if "azerbaijani.py" in new and (f'"{a}"' not in new["azerbaijani.py"] and f"'{a}'" not in new["azerbaijani.py"])]
if AZ:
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
if not changed:
    print("Already up to date, nothing to do.")
    sys.exit(0)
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
