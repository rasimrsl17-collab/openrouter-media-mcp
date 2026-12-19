#!/usr/bin/env python3
"""Checkout dialog: show the plan's own model line (Studio Mini = Studio agent only), not always "All models"."""
import datetime, shutil, sys
f = 'pricing.html'
t = open(f, encoding='utf-8').read()
A = '<span class="text-gray-300 block">Models</span><span class="font-semibold text-white">All models</span>'
B = 'function openModal(key){'
print(t.count(A), t.count(B))
if t.count(A) != 1 or t.count(B) != 1 or 'm-models' in t:
    sys.exit('NOT WRITTEN')
t = t.replace(A, A.replace('<span class="font-semibold text-white">', '<span id="m-models" class="font-semibold text-white">'))
t = t.replace(B, B + "\n  try{const _pm=PLANS.find(x=>x.key===key);if(_pm)document.getElementById('m-models').textContent=_pm.models}catch(e){}")
if '--apply' in sys.argv:
    shutil.copy2(f, f + datetime.datetime.now().strftime('.bak-modal-%Y%m%d-%H%M%S'))
    open(f, 'w', encoding='utf-8').write(t)
    print('written')
