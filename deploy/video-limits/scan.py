# Read-only: lists the site texts that name a video length or a free trial (run in /root/billing).
import re, sys
files = sys.argv[1:] or ['studio_home.py', 'pricing.html', 'languages_data.py', 'articles.py', 'azerbaijani.py', 'turkish.py', 'landing.py']
NUM = re.compile(r'''[^"'<>\n]*?(?<![0-9$])(1|5|10|60) ?(min|dəq|dak|dk|мин|分|분|Min|sec|san|сек)[^"'<>\n]*''', re.I)
TRIAL = re.compile(r'''[^"'<>\n]*(trial|sınaq|deneme|pulsuz|ücretsiz|free|бесплатн|gratuit|gratis|kostenlos|gratuito|無料|무료)[^"'<>\n]*''', re.I)
for f in files:
    try:
        s = open(f, encoding='utf-8').read()
    except OSError:
        continue
    seen = set()
    for kind, rx in (('LEN', NUM), ('FREE', TRIAL)):
        for m in rx.finditer(s):
            t = m.group(0).strip()
            if (kind, t) in seen or len(t) < 4:
                continue
            seen.add((kind, t))
            line = s.count('\n', 0, m.start()) + 1
            print(f'{f}:{line} {kind} {t[:160]!r}')
