#!/usr/bin/env python3
"""Two articles: point to the $1 Studio Mini pack instead of 'registration is free'."""
import datetime, py_compile, shutil, sys
f = 'articles.py'
t = open(f, encoding='utf-8').read()
R = [
 ("Velorafy-də qeydiyyat pulsuzdur, videolar isə birdəfəlik kredit paketləri ilə hazırlanır.",
  "Velorafy-də Studio-nu $1-lıq Studio Mini paketi ilə sınaya bilərsiniz, daha uzun videolar isə birdəfəlik kredit paketləri ilə hazırlanır."),
 ("Velorafy'de kayıt ücretsizdir, videolar ise tek seferlik kredi paketleriyle hazırlanır.",
  "Velorafy'de Studio'yu $1'lık Studio Mini paketiyle deneyebilirsiniz, daha uzun videolar ise tek seferlik kredi paketleriyle hazırlanır."),
]
for a, b in R:
    print(t.count(a), a[:40])
    if t.count(a) < 1:
        sys.exit('NOT WRITTEN')
    t = t.replace(a, b)
if '--apply' in sys.argv:
    open(f + '.new', 'w', encoding='utf-8').write(t)
    py_compile.compile(f + '.new', doraise=True)
    shutil.copy2(f, f + datetime.datetime.now().strftime('.bak-t2m-%Y%m%d-%H%M%S'))
    shutil.move(f + '.new', f)
    print('written')
