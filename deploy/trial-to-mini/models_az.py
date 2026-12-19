#!/usr/bin/env python3
"""Last free-plan lines: the models page (landing.py + pairs) and the Azerbaijani help page (azerbaijani.py)."""
import datetime, importlib.util, os, py_compile, re, shutil, sys
APPLY = '--apply' in sys.argv
stamp = f"{datetime.datetime.now():%Y%m%d-%H%M%S}"
bad = 0
T = {f: open(f, encoding='utf-8').read() for f in ('landing.py', 'azerbaijani.py', 'languages_data.py')}

def rep(f, pat, new, n=1):
    global bad
    c = len(re.findall(pat, T[f]))
    print(f"{'ok ' if c == n else 'BAD'} {c} {f}: {pat[:60]!r}")
    if c != n:
        bad += 1
        return
    T[f] = re.sub(pat, lambda m: new, T[f])

rep('landing.py', re.escape('<b>Free plan:</b> Gemma 3 4B only.'), '<b>Studio Mini ($1):</b> the Studio video agent only.')
ws = lambda s: r'(?:\s|\\n)+'.join(re.escape(w) for w in s.split())
rep('azerbaijani.py', ws('Pulsuz plana nə daxildir?'), 'Pulsuz plan var?', n=2)
rep('azerbaijani.py', ws('Birdəfəlik təxminən 20 000 token və yalnız Gemma 3 4B modeli. Veb axtarış və MCP qoşulmaları pulsuz plana daxil deyil.'),
    'Xeyr. Hesab açmaq kredit vermir. $1-lıq Studio Mini paketi ilə Studio video agentini sınaya bilərsiniz, $10, $30 və $100 paketləri isə bütün modelləri, veb axtarışı və MCP bağlantılarını açır.')
rep('azerbaijani.py', ws('Pulsuz planda digər modellər qəbul edilmir.'),
    'Paket olmadan mesaj göndərə bilməzsiniz, $1-lıq Studio Mini paketi isə yalnız Studio video agentinə icazə verir, ona görə digər modellər rədd edilir.')

K = 'the Studio video agent only.'
TR = {'az': 'yalnız Studio video agenti.', 'tr': 'yalnızca Studio video ajanı.', 'ru': 'только видеоагент Studio.', 'es': 'solo el agente de vídeo Studio.',
      'pt': 'apenas o agente de vídeo Studio.', 'fr': "uniquement l'agent vidéo Studio.", 'de': 'nur der Studio-Video-Agent.', 'it': "solo l'agente video Studio.",
      'ja': 'Studio動画エージェントのみ。', 'ko': 'Studio 영상 에이전트만.'}
spec = importlib.util.spec_from_file_location('ld', 'languages_data.py')
ld = importlib.util.module_from_spec(spec); spec.loader.exec_module(ld)
for lang, v in TR.items():
    ld.DATA[lang]['pairs'][K] = v
T['languages_data.py'] = 'DATA = ' + repr(ld.DATA) + '\n'
print('problems:', bad)
if not APPLY:
    sys.exit(0)
if bad:
    sys.exit('NOT WRITTEN')
for f, t in T.items():
    open(f + '.new', 'w', encoding='utf-8').write(t)
    py_compile.compile(f + '.new', doraise=True)
for f in T:
    shutil.copy2(f, f'{f}.bak-free2-{stamp}')
    os.replace(f + '.new', f)
print('written')
