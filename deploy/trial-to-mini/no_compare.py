#!/usr/bin/env python3
"""Plan comparison table off the pricing page (2026-12-19, Rasim: "bu muqayseni de sil saytdan").
The <section id="comparison"> goes; an empty hidden table#cmp stays so the page script that fills it keeps working;
the nav link to #comparison goes."""
import datetime, re, shutil, sys
f = 'pricing.html'
t = open(f, encoding='utf-8').read()
bad = 0
def rep(pat, new, n=1):
    global t, bad
    c = len(re.findall(pat, t, re.S))
    print(f"{'ok ' if c == n else 'BAD'} {c}: {pat[:70]!r}")
    if c != n:
        bad += 1; return
    t = re.sub(pat, new, t, flags=re.S)
rep(r'<section id="comparison".*?</section>', '<table id="cmp" hidden></table>')
rep(r'\s*<a href="#comparison"[^>]*>Comparison</a>', '', n=0) if False else None
c = len(re.findall(r'<a href="[^"]*#comparison"[^>]*>[^<]*</a>', t))
print('nav links to #comparison:', c)
t = re.sub(r'\s*<a href="[^"]*#comparison"[^>]*>[^<]*</a>', '', t)
print('left: id="comparison" ->', t.count('id="comparison"'), '| #comparison ->', t.count('#comparison'))
if bad:
    sys.exit('NOT WRITTEN')
if '--apply' in sys.argv:
    shutil.copy2(f, f + datetime.datetime.now().strftime('.bak-nocmp-%Y%m%d-%H%M%S'))
    open(f, 'w', encoding='utf-8').write(t)
    print('written')
