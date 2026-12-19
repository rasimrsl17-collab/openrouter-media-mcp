#!/usr/bin/env python3
"""$1 pack shown once and without token numbers (2026-12-19, Rasim). The 2M+2M cap stays in billing, only not shown.
pricing.html: card feature line and token figure gone, plan-table token cell '—', JSON-LD offer text without tokens,
the separate #mini section removed (the card keeps "Non-refundable"; Stripe checkout keeps the no-refund note)."""
import datetime, re, shutil, sys
f = 'pricing.html'
t = open(f, encoding='utf-8').read()
bad = 0
def rep(old, new, regex=False, n=1):
    global t, bad
    c = len(re.findall(old, t, re.S)) if regex else t.count(old)
    print(f"{'ok ' if c == n else 'BAD'} {c}: {(old if isinstance(old, str) else '')[:70]!r}")
    if c != n:
        bad += 1; return
    t = re.sub(old, new, t, flags=re.S) if regex else t.replace(old, new)

rep(",'Up to 2,000,000 input and 2,000,000 output tokens'", '')
# the tokens field stays a number (the page script reads it); the checkout dialog hides it for the $1 pack
rep("try{const _pm=PLANS.find(x=>x.key===key);", "try{const _tk=document.getElementById('m-tokens');if(_tk)_tk.parentElement.style.display=key==='1'?'none':'';const _pm=PLANS.find(x=>x.key===key);")
rep('<td class="p-3">$1</td><td class="p-3">about 2,000,000</td>', '<td class="p-3">$1</td><td class="p-3">—</td>')
rep('videos up to 1 minute, up to 2,000,000 input and 2,000,000 output tokens. Non-refundable.', 'videos up to 1 minute. Non-refundable.')
rep(r'  <section id="mini".*?</section>\n', '', regex=True)
print('left: 2,000,000 ->', t.count('2,000,000'), '(1 expected: data field)', '| id="mini" ->', t.count('id="mini"'))
if bad:
    sys.exit('NOT WRITTEN')
if '--apply' in sys.argv:
    shutil.copy2(f, f + datetime.datetime.now().strftime('.bak-onecard-%Y%m%d-%H%M%S'))
    open(f, 'w', encoding='utf-8').write(t)
    print('written')
