#!/usr/bin/env python3
"""More site languages: es, pt, ru, fr, de, it, ja, ko (plus the missing texts of az and tr).

How it works (same idea as azerbaijani.py): /es/billing/pricing shows the English page with its texts swapped.
1. Patches /root/billing/azerbaijani.py once (marker "more languages"):
   - every language code in languages_data.py gets /<code>/... pages (bare /<code> = landing; /tr keeps its own page)
   - texts are swapped only where they stand alone (between tags or quotes), so code and links are not touched;
     inside <script> quotes are escaped, JSON-LD is never changed
   - a language menu (bottom left) on every billing page, English included; first visit follows the browser language
   - hreflang links for search engines; legal pages say the English text is the binding one
2. Reads the English pages of the site, collects their texts and translates the ones not done yet with OpenRouter
   (key from remotion-mcp.env), into /root/billing/languages_data.py. Run again after a page changes: only new texts
   are translated.

Run:  python3 deploy/add-languages.py            (patch + translate)
      python3 deploy/add-languages.py --patch-only
Then:  cd /root/billing && docker compose up -d --build
"""
import html as _html
import json
import os
import py_compile
import re
import shutil
import sys
import time
import urllib.error
import urllib.request

D = os.environ.get("BILLING_DIR", "/root/billing")
ORIGIN = os.environ.get("SITE", "https://velorafy.com").rstrip("/")
ENVF = os.environ.get("MCP_ENV", "/root/LibreChat/openrouter-media-mcp/remotion-mcp.env")
LANGS = {"ru": "Russian", "es": "Spanish", "pt": "Portuguese (Brazil)", "fr": "French", "de": "German",
         "it": "Italian", "ja": "Japanese", "ko": "Korean", "az": "Azerbaijani", "tr": "Turkish"}
LEGAL_EN = "This page is a translation of the English text. The legally binding version is the English one."
APP = ("/register", "/login", "/c/", "/oauth", "/api/", "/assets/", "/images/", "/static/", "/fonts/", "/remotion",
       "/billing/checkout", "/billing/success", "/billing/account", "/billing/internal", "/billing/webhook",
       "/billing/consent.js", "/billing/menu.js")
stamp = time.strftime("%Y%m%d-%H%M%S")

# ------------------------------------------------------------------ the runtime part (added to azerbaijani.py)
RUNTIME = r'''

# ---- more languages (added by add-languages.py) ----
import hashlib as _lh
import json
import re as _lre
try:
    from languages_data import DATA as _LDATA
except Exception as _e:  # no translations yet
    print("languages_data:", _e)
    _LDATA = {}
SITE = __SITE__
LANG_NAMES = {"en": "English", "az": "Azərbaycan", "tr": "Türkçe", "ru": "Русский", "es": "Español", "pt": "Português",
              "fr": "Français", "de": "Deutsch", "it": "Italiano", "ja": "日本語", "ko": "한국어"}
ORDER = tuple(c for c in LANG_NAMES if c in ("en", "az", "tr") or (_LDATA.get(c) or {}).get("pairs"))
for _c in ORDER:
    NAMES.setdefault(_c, _c.upper())
    if (_LDATA.get(_c) or {}).get("legal"):
        LEGAL_NOTE.setdefault(_c, '<p style="opacity:.7;font-size:14px">%s</p>' % _LDATA[_c]["legal"])


def _ALL_LANGS():
    return [c for c in ORDER if c != "en"]


_BLOCK = _lre.compile(r"<(script|style)\b([^>]*)>(.*?)</\1\s*>", _lre.S | _lre.I)
_NODE = _lre.compile(r">([^<>]+)<")
_PIECE = _lre.compile(r"(^|>)([^<>]+)(?=<|$)")


def _swap(raw, fn):
    s = raw.strip()
    if not s:
        return raw
    t = fn(s)
    if t is None or t == s:
        return raw
    i = raw.find(s)
    return raw[:i] + t + raw[i + len(s):]


def _nodes(seg, fn):
    return _NODE.sub(lambda m: ">" + _swap(m.group(1), fn) + "<", seg)


_ESC = {"n": "\n", "t": "\t", "'": "'", '"': '"', "\\": "\\"}


def _unesc(lit):
    out, i = [], 0
    while i < len(lit):
        ch = lit[i]
        if ch == "\\":
            nx = lit[i + 1:i + 2]
            if nx not in _ESC:
                return None  # \u..., \x...: leave this literal alone
            out.append(_ESC[nx])
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _esc(v, q):
    return v.replace("\\", "\\\\").replace(q, "\\" + q).replace("\n", "\\n").replace("\t", "\\t")


def _lit(lit, q, fn):
    v = _unesc(lit)
    if v is None:
        return lit
    if "<" in v or ">" in v:
        nv = _PIECE.sub(lambda m: m.group(1) + _swap(m.group(2), fn), v)
    else:
        nv = _swap(v, fn)
    return lit if nv == v else _esc(nv, q)


def _js(body, fn):
    out, i, n = [], 0, len(body)
    while i < n:
        ch = body[i]
        if ch in "'\"":
            j = i + 1
            while j < n and body[j] != ch and body[j] != "\n":
                j += 2 if body[j] == "\\" else 1
            out.append(ch + _lit(body[i + 1:j], ch, fn) + ch)
            i = j + 1
        elif ch == "`":
            j = i + 1
            while j < n and body[j] != "`":
                j += 2 if body[j] == "\\" else 1
            out.append(body[i:j + 1])
            i = j + 1
        elif body.startswith("//", i) and (i == 0 or body[i - 1] in " \t\n;{}(),"):
            j = body.find("\n", i)
            j = n if j < 0 else j
            out.append(body[i:j])
            i = j
        elif body.startswith("/*", i):
            j = body.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append(body[i:j])
            i = j
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def _walk(html, fn):
    """Calls fn(text) for every stand-alone text: text between tags, and strings in page scripts (not JSON-LD).
    fn returns the new text or None. Returns the changed page."""
    out, pos = [], 0
    for m in _BLOCK.finditer(html):
        out.append(_nodes(html[pos:m.start(3)], fn))
        body = m.group(3)
        if m.group(1).lower() == "script" and "ld+json" not in m.group(2) and "src=" not in m.group(2):
            body = _js(body, fn)
        out.append(body)
        pos = m.end(3)
    out.append(_nodes(html[pos:], fn))
    return "".join(out)


def _l10n(html, d):
    return _walk(html, d.get)


_LCACHE = {}


def _localise_safe(html, lang):
    pairs = (_LDATA.get(lang) or {}).get("pairs")
    if not pairs:
        return html
    key = (lang, _lh.sha1(html.encode("utf-8", "replace")).hexdigest())
    out = _LCACHE.get(key)
    if out is None:
        out = _l10n(html, pairs)
        if len(_LCACHE) > 300:
            _LCACHE.clear()
        _LCACHE[key] = out
    return out


def _href(code, path):
    return path if code == "en" else "/" + code + ("" if path == "/" else path)


def _switch(current, path):
    opts = "".join('<option data-c="%s" value="%s"%s>%s</option>'
                   % (c, _href(c, path), " selected" if c == current else "", LANG_NAMES.get(c, c)) for c in ORDER)
    auto = ""
    if current == "en":  # first visit: follow the browser language; later visits: the language chosen in the menu
        auto = ("<script>(function(){try{var ok=%s,s=localStorage.getItem('lang'),L=s||(navigator.language||'').slice(0,2);"
                "if(!s)localStorage.setItem('lang',ok.indexOf(L)>0?L:'en');"
                "if(ok.indexOf(L)>0)location.replace('/'+L+(location.pathname=='/'?'':location.pathname)"
                "+location.search+location.hash)}catch(e){}})()</script>") % json.dumps(list(ORDER))
    return ('<select id="lang-switch" aria-label="Language" onchange="try{localStorage.setItem(\'lang\',this.selectedOptions[0].dataset.c)}catch(e){};'
            'location.href=this.value" style="position:fixed;left:14px;bottom:14px;z-index:60;background:#212121;color:#fff;'
            'border:1px solid #444;border-radius:10px;padding:6px 8px;font-size:13px;font-family:inherit;cursor:pointer">'
            + opts + "</select>" + auto)


_HREFLANG = _lre.compile(r'<link\b[^>]*\bhreflang="[^"]*"[^>]*>\s*')


def _inject(html, current, path):
    if 'id="lang-switch"' in html:
        return html
    # nginx serves the landing page for "/" from billing's /billing/landing (which nginx itself blocks with 404).
    # The menu must point at "/", "/ru", ... and never at "/billing/landing" ("EN" gave 404 from "/de/billing/landing").
    if path == "/billing/landing":
        path = "/"
    if current != "en" and path != "/":
        # "Sign in" / "Start free" are links to "/" (the chat for a signed-in user). The translation had turned them
        # into "/ru": a signed-in user landed on the landing page. "/" again; the script above returns visitors
        # who are not signed in to their language landing page.
        html = _lre.sub(r'(<a\b[^>]*?\bhref=")/%s(")' % _lre.escape(current), r"\1/\2", html)
    if current != "en":
        html = _lre.sub(r'(<html\b[^>]*?\blang=")en(")', r"\g<1>%s\2" % current, html, count=1)
    if "</head>" in html:
        html = _HREFLANG.sub("", html)  # older lists (en/az/tr only) give way to the full one
        alt = "".join('<link rel="alternate" hreflang="%s" href="%s%s">' % (c, SITE, _href(c, path)) for c in ORDER)
        alt += '<link rel="alternate" hreflang="x-default" href="%s%s">' % (SITE, path)
        html = html.replace("</head>", alt + "</head>", 1)
    sw = _switch(current, path)
    if "</body>" in html:
        return html.replace("</body>", sw + "</body>", 1)
    return html + sw


_EN_SKIP = APP_PREFIXES + ("/remotion", "/billing/checkout", "/billing/success", "/billing/account", "/billing/internal",
                           "/billing/webhook", "/internal/")


async def _english(request, response):
    path = request.scope.get("path", "/")
    if request.method != "GET" or path.startswith(_EN_SKIP):
        return response
    if "text/html" not in response.headers.get("content-type", ""):
        return response
    body = b""
    async for chunk in response.body_iterator:
        body += chunk
    cur = path[1:] if path in ["/" + c for c in _ALL_LANGS()] else "en"  # /tr: its own Turkish page
    html = _inject(body.decode("utf-8", "replace"), cur, "/" if cur != "en" else path)
    headers = dict(response.headers)
    headers.pop("content-length", None)
    from starlette.responses import Response as _R
    return _R(html, status_code=response.status_code, headers=headers, media_type="text/html; charset=utf-8")
'''

# (old, new) in azerbaijani.py - each must be found exactly once
EDITS = [
    ('    for code in ("az", "tr"):', "    for code in _ALL_LANGS():"),
    ('            if code == "az":', '            if code != "tr":'),
    ("    html = _localise(html, DICTS[lang])", "    html = _localise(html, DICTS.get(lang, []))\n    html = _localise_safe(html, lang)"),
    ('        html = html.replace("<main", LEGAL_NOTE[lang] + "<main", 1)', '        html = html.replace("<main", LEGAL_NOTE.get(lang, "") + "<main", 1)'),
    ('    canon = "/" if path in ("/az", "/tr") else path[3:]', '    canon = "/" if path in ["/" + c for c in _ALL_LANGS()] else path[3:]'),
    ("    html = _inject(html, NAMES[lang], canon)", "    html = _inject(html, lang, canon)"),
    ("    if lang is None:\n        return response\n", "    if lang is None:\n        return await _english(request, response)\n"),
    ('        return _inject(_orig(), "EN", "/")', "        return _orig()  # the language menu is added by the middleware"),
]


def patch():
    p = os.path.join(D, "azerbaijani.py")
    src = open(p, encoding="utf-8").read()
    mark = "\n\n# ---- more languages (added by add-languages.py) ----"
    if mark in src:  # patched before: only the language part at the end is renewed
        runtime = RUNTIME.replace("__SITE__", json.dumps(ORIGIN))
        new = src[:src.index(mark)].rstrip("\n") + "\n" + runtime
        if new == src:
            print("azerbaijani.py: up to date")
            return False
        return write_az(p, new)
    new = src
    for old, rep in EDITS:
        n = new.count(old)
        if n != 1:
            sys.exit(f"azerbaijani.py: expected 1 of {old.strip()[:60]!r}, found {n}. Nothing changed.")
        new = new.replace(old, rep)
    # the old functions are replaced by the new ones at the end of the file
    for name in ("_switch", "_inject"):
        m = re.search(r"\ndef %s\(.*?(?=\n(?:def |[A-Z_]+ = |\n\n[A-Z]))" % name, new, re.S)
        if not m:
            sys.exit(f"azerbaijani.py: def {name} not found. Nothing changed.")
        new = new[:m.start()] + f"\n# {name}: replaced below (more languages)" + new[m.end():]
    new = new.rstrip("\n") + "\n" + RUNTIME.replace("__SITE__", json.dumps(ORIGIN))
    return write_az(p, new)


def write_az(p, new):
    tmp = p + ".new"
    open(tmp, "w", encoding="utf-8").write(new)
    try:
        py_compile.compile(tmp, doraise=True)
    except py_compile.PyCompileError as e:
        os.remove(tmp)
        sys.exit(f"azerbaijani.py does not compile after the change ({e}). Nothing changed.")
    shutil.copy2(p, f"{p}.bak-{stamp}")
    os.replace(tmp, p)
    print(f"changed azerbaijani.py (backup azerbaijani.py.bak-{stamp})")
    return True


# ------------------------------------------------------------------ collecting the English texts
import re as _lre  # noqa: E402  (the same text walker as the site uses)
exec(compile(RUNTIME[RUNTIME.index("_BLOCK = "):RUNTIME.index("def _l10n(")], "walker", "exec"))


NATIVE = {"English", "Azərbaycan", "Türkçe", "Русский", "Español", "Português", "Français", "Deutsch", "Italiano", "日本語", "한국어"}


def wanted(s):
    if s in NATIVE or not (2 <= len(s) <= 700):
        return False
    letters = sum(ch.isalpha() for ch in s)
    if letters < 2 or letters / len(s) < 0.45:
        return False
    if re.search(r"[{}=;`]|https?://|www\.|\.(js|css|png|svg|jpg|webp)\b|@\w+\.", s):
        return False
    if re.fullmatch(r"[a-z0-9:/\[\]\.\-_%#!() ]+", s) and ("-" in s or " " not in s):
        return False  # css classes, single lower-case words (often code values)
    if s[0] in "'\"" or s[-1] in "'\"" or "?'" in s or "':" in s:
        return False
    if re.fullmatch(r"[A-Za-z0-9_]+\(.*\)", s):
        return False
    return True


def texts_of(html):
    out = []

    def keep(t):
        if wanted(t) and t not in out:
            out.append(t)
        return None

    _walk(html, keep)
    return out


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "velorafy-translate/1", "Accept-Language": "en"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read().decode("utf-8", "replace")


def crawl():
    seen, todo, pages = set(), ["/", "/billing/pricing"], {}  # "/" = the landing page for visitors
    while todo and len(pages) < 40:
        path = todo.pop(0)
        if path in seen:
            continue
        seen.add(path)
        try:
            h = get(ORIGIN + path)
        except Exception as e:
            print(f"  skip {path}: {e}")
            continue
        pages[path] = h
        for href in re.findall(r'href="(/[^"#?]*)', h):
            if href.startswith(APP) or href in ("/", "/tr") or re.match(r"^/(az|tr|ru|es|pt|fr|de|it|ja|ko)(/|$)", href):
                continue
            if href not in seen and not re.search(r"\.\w{2,4}$", href):
                todo.append(href)
    return pages


# ------------------------------------------------------------------ translating
def env_key():
    for line in open(ENVF, encoding="utf-8"):
        if line.startswith("OPENROUTER_API_KEY="):
            return line.split("=", 1)[1].strip()
    sys.exit(f"OPENROUTER_API_KEY not found in {ENVF}")


def api(key, path, body=None):
    req = urllib.request.Request("https://openrouter.ai/api/v1" + path, data=json.dumps(body).encode() if body else None,
                                 headers={"Authorization": "Bearer " + key, "Content-Type": "application/json",
                                          "HTTP-Referer": ORIGIN, "X-Title": "Velorafy site translation"})
    with urllib.request.urlopen(req, timeout=180) as r:
        return json.loads(r.read().decode())


def pick_model(key):
    if os.environ.get("TRANSLATE_MODEL"):
        return os.environ["TRANSLATE_MODEL"]
    ids = [m["id"] for m in api(key, "/models").get("data", [])]
    good = [i for i in ids if i.startswith("google/gemini-") and "flash" in i
            and not any(x in i for x in ("image", "tts", "audio", "live", "exp", "lite", ":free"))]
    good.sort(key=lambda i: [int(x) for x in re.findall(r"\d+", i)], reverse=True)
    if not good:
        sys.exit("No Gemini Flash model found on OpenRouter; set TRANSLATE_MODEL=<model id>.")
    return good[0]


PROMPT = ("You translate the user interface texts of Velorafy, a website with an AI chat workspace and a video studio, "
          "from English to {lang}. Rules: natural, short UI wording a native speaker would use; keep brand, product, plan and "
          "model names exactly as they are (Velorafy, Velorafy Studio, Studio, Studio agent, Starter, Pro, Business, Free, "
          "Claude, GPT, Gemini, Gemma, DeepSeek, GLM, Z.ai, MCP, Stripe, Google, LibreChat, OpenRouter, DigitalOcean, "
          "Cloudflare, Velorafy Ltd); keep numbers, prices, ~, ≈, %, HTML entities like &amp; and &nbsp;, and any leading "
          "or trailing symbols (★, ◆, →, &rarr;) unchanged; no HTML tags; legal wording stays precise. Input: a JSON object "
          '{{"items": [...]}}. Output: only a JSON object {{"items": [...]}} with the translations in the same order and the same count.')


def translate(key, model, lang_name, items):
    out = []
    for i in range(0, len(items), 50):
        part = items[i:i + 50]
        for attempt in range(3):
            try:
                j = api(key, "/chat/completions", {
                    "model": model, "temperature": 0.2, "response_format": {"type": "json_object"},
                    "messages": [{"role": "system", "content": PROMPT.format(lang=lang_name)},
                                 {"role": "user", "content": json.dumps({"items": part}, ensure_ascii=False)}]})
                txt = j["choices"][0]["message"]["content"].strip()
                txt = re.sub(r"^```(?:json)?|```$", "", txt).strip()
                got = json.loads(txt)["items"]
                if len(got) != len(part) or not all(isinstance(x, str) for x in got):
                    raise ValueError(f"{len(got)} items back for {len(part)}")
                out += got
                break
            except (urllib.error.URLError, ValueError, KeyError, json.JSONDecodeError) as e:
                if attempt == 2:
                    print(f"  {lang_name}: batch {i // 50 + 1} failed ({e}); those texts stay English")
                    out += [None] * len(part)
                time.sleep(2)
        print(f"  {lang_name}: {min(i + 50, len(items))}/{len(items)}", flush=True)
    return out


def main():
    patched = patch()
    if "--patch-only" in sys.argv:
        print("Done (patch only). Rebuild:  cd /root/billing && docker compose up -d --build")
        return
    dp = os.path.join(D, "languages_data.py")
    data = {}
    if os.path.exists(dp):
        ns = {}
        exec(open(dp, encoding="utf-8").read(), ns)
        data = ns.get("DATA", {})
    print("Reading the English pages...")
    pages = crawl()
    allt = []
    for h in pages.values():
        for s in texts_of(h):
            if s not in allt:
                allt.append(s)
    print(f"{len(pages)} pages, {len(allt)} texts")
    key = env_key()
    model = pick_model(key)
    print("Model:", model)
    import concurrent.futures as cf

    def one(code, name):
        d = data.setdefault(code, {"pairs": {}, "legal": ""})
        todo = [x for x in allt if x not in d["pairs"]]
        if not d.get("legal"):
            todo.append(LEGAL_EN)
        if not todo:
            return code, name, d, [], []
        return code, name, d, todo, translate(key, model, name, todo)

    with cf.ThreadPoolExecutor(max_workers=5) as ex:
        for fut in cf.as_completed([ex.submit(one, c, n) for c, n in LANGS.items()]):
            code, name, d, todo, got = fut.result()
            if not todo:
                print(f"  {name}: up to date")
                continue
            ok = 0
            for en, t in zip(todo, got):
                if not t or "<" in t or ">" in t:
                    continue
                t = _html.unescape(t) if "&" not in en else t
                ok += 1
                if en == LEGAL_EN:
                    d["legal"] = _html.escape(t)
                else:
                    d["pairs"][en] = t
            print(f"  {name}: {ok}/{len(todo)} translated")
            # saved after each language, so a stop keeps the finished ones
            tmp = dp + ".new"
            open(tmp, "w", encoding="utf-8").write("# Generated by deploy/add-languages.py - English text -> translation\nDATA = "
                                                   + repr(data) + "\n")
            py_compile.compile(tmp, doraise=True)
            os.replace(tmp, dp)
    print(f"Saved {dp}. Rebuild:  cd /root/billing && docker compose up -d --build")


if __name__ == "__main__":
    main()
