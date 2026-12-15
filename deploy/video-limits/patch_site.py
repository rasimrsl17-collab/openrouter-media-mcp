#!/usr/bin/env python3
"""Site text for Studio video length per pack (5 / 15 / 30 min) and no free trial.

Run from /root/billing. Default is a dry run that prints each replacement's
count and line numbers. --apply writes the files (each step runs once, in order).
"""
import sys, os

STEPS = []
def S(f, old, new):
    STEPS.append((f, old, new))

# ---- studio_home.py: plan feature lines (10 -> 30, then 5 -> 15, then 1 -> 5)
H = 'studio_home.py'
feat = [
    ('Videos up to 10 minutes', 'Videos up to 30 minutes'),
    ('Videos up to 5 minutes', 'Videos up to 15 minutes'),
    ('Videos up to 1 minute', 'Videos up to 5 minutes'),
    ('10 dəqiqəyə qədər videolar', '30 dəqiqəyə qədər videolar'),
    ('5 dəqiqəyə qədər videolar', '15 dəqiqəyə qədər videolar'),
    ('1 dəqiqəyə qədər videolar', '5 dəqiqəyə qədər videolar'),
    ('10 dakikaya kadar videolar', '30 dakikaya kadar videolar'),
    ('5 dakikaya kadar videolar', '15 dakikaya kadar videolar'),
    ('1 dakikaya kadar videolar', '5 dakikaya kadar videolar'),
    ('Видео до 10 минут', 'Видео до 30 минут'),
    ('Видео до 5 минут', 'Видео до 15 минут'),
    ('Видео до 1 минуты', 'Видео до 5 минут'),
    ('Videos bis 10 Minuten', 'Videos bis 30 Minuten'),
    ('Videos bis 5 Minuten', 'Videos bis 15 Minuten'),
    ('Videos bis 1 Minute', 'Videos bis 5 Minuten'),
    ("Vidéos jusqu'à 10 minutes", "Vidéos jusqu'à 30 minutes"),
    ("Vidéos jusqu'à 5 minutes", "Vidéos jusqu'à 15 minutes"),
    ("Vidéos jusqu'à 1 minute", "Vidéos jusqu'à 5 minutes"),
    ('Vídeos de hasta 10 minutos', 'Vídeos de hasta 30 minutos'),
    ('Vídeos de hasta 5 minutos', 'Vídeos de hasta 15 minutos'),
    ('Vídeos de hasta 1 minuto', 'Vídeos de hasta 5 minutos'),
    ('Vídeos de até 10 minutos', 'Vídeos de até 30 minutos'),
    ('Vídeos de até 5 minutos', 'Vídeos de até 15 minutos'),
    ('Vídeos de até 1 minuto', 'Vídeos de até 5 minutos'),
    ('Video fino a 10 minuti', 'Video fino a 30 minuti'),
    ('Video fino a 5 minuti', 'Video fino a 15 minuti'),
    ('Video fino a 1 minuto', 'Video fino a 5 minuti'),
    ('最長10分の動画', '最長30分の動画'),
    ('最長5分の動画', '最長15分の動画'),
    ('最長1分の動画', '最長5分の動画'),
    ('최대 10분 영상', '최대 30분 영상'),
    ('최대 5분 영상', '최대 15분 영상'),
    ('최대 1분 영상', '최대 5분 영상'),
]
for o, n in feat:
    S(H, o, n)
# facts table "Video length" value (after the feature lines, so only the facts match)
facts = [
    ('Up to 10 minutes', '5 · 15 · 30 minutes'),
    ('10 dəqiqəyə qədər', '5 · 15 · 30 dəqiqə'),
    ('10 dakikaya kadar', '5 · 15 · 30 dakika'),
    ('До 10 минут', '5 · 15 · 30 минут'),
    ('Bis 10 Minuten', '5 · 15 · 30 Minuten'),
    ("Jusqu'à 10 minutes", '5 · 15 · 30 minutes'),
    ('Hasta 10 minutos', '5 · 15 · 30 minutos'),
    ('Até 10 minutos', '5 · 15 · 30 minutos'),
    ('Fino a 10 minuti', '5 · 15 · 30 minuti'),
    ('最長10分', '5・15・30分'),
    ('최대 10분', '5·15·30분'),
]
for o, n in facts:
    S(H, o, n)

# ---- pricing.html spans and languages_data.py (keys and values)
P = 'pricing.html'
L = 'languages_data.py'
keys = [
    ('Videos up to 10 minutes, 1080p', 'Videos up to 30 minutes, 1080p'),
    ('Videos up to 5 minutes, 1080p', 'Videos up to 15 minutes, 1080p'),
    ('Videos up to 1 minute, 720p', 'Videos up to 5 minutes, 720p'),
]
for o, n in keys:
    S(P, o, n)
for o, n in keys:
    S(L, o, n)
vals = [
    ('Видео до 10 минут, 1080p', 'Видео до 30 минут, 1080p'),
    ('Видео до 5 минут, 1080p', 'Видео до 15 минут, 1080p'),
    ('Видео до 1 минуты, 720p', 'Видео до 5 минут, 720p'),
    ('Vídeos de hasta 10 minutos, 1080p', 'Vídeos de hasta 30 minutos, 1080p'),
    ('Vídeos de hasta 5 minutos, 1080p', 'Vídeos de hasta 15 minutos, 1080p'),
    ('Vídeos de hasta 1 minuto, 720p', 'Vídeos de hasta 5 minutos, 720p'),
    ('Vídeos de até 10 minutos, 1080p', 'Vídeos de até 30 minutos, 1080p'),
    ('Vídeos de até 5 minutos, 1080p', 'Vídeos de até 15 minutos, 1080p'),
    ('Vídeos de até 1 minuto, 720p', 'Vídeos de até 5 minutos, 720p'),
    ("Vidéos jusqu'à 10 minutes, 1080p", "Vidéos jusqu'à 30 minutes, 1080p"),
    ("Vidéos jusqu'à 5 minutes, 1080p", "Vidéos jusqu'à 15 minutes, 1080p"),
    ("Vidéos jusqu'à 1 minute, 720p", "Vidéos jusqu'à 5 minutes, 720p"),
    ('Videos bis zu 10 Minuten, 1080p', 'Videos bis zu 30 Minuten, 1080p'),
    ('Videos bis zu 5 Minuten, 1080p', 'Videos bis zu 15 Minuten, 1080p'),
    ('Videos bis zu 1 Minute, 720p', 'Videos bis zu 5 Minuten, 720p'),
    ('Video fino a 10 minuti, 1080p', 'Video fino a 30 minuti, 1080p'),
    ('Video fino a 5 minuti, 1080p', 'Video fino a 15 minuti, 1080p'),
    ('Video fino a 1 minuto, 720p', 'Video fino a 5 minuti, 720p'),
    ('最大10分・1080pの動画', '最大30分・1080pの動画'),
    ('最大5分、1080pの動画', '最大15分、1080pの動画'),
    ('最大1分、720pの動画', '最大5分、720pの動画'),
    ('최대 10분 영상, 1080p', '최대 30분 영상, 1080p'),
    ('최대 5분 비디오, 1080p', '최대 15분 비디오, 1080p'),
    ('최대 1분 비디오, 720p', '최대 5분 비디오, 720p'),
    ('10 dəqiqəyədək videolar, 1080p', '30 dəqiqəyədək videolar, 1080p'),
    ('5 dəqiqəyə qədər videolar, 1080p', '15 dəqiqəyə qədər videolar, 1080p'),
    ('1 dəqiqəyə qədər videolar, 720p', '5 dəqiqəyə qədər videolar, 720p'),
    ('10 dakikaya kadar videolar, 1080p', '30 dakikaya kadar videolar, 1080p'),
    ('5 dakikaya kadar videolar, 1080p', '15 dakikaya kadar videolar, 1080p'),
    ('1 dakikaya kadar videolar, 720p', '5 dakikaya kadar videolar, 720p'),
]
for o, n in vals:
    S(L, o, n)

# ---- articles.py: drop the free trial, length 5 to 30 minutes
A = 'articles.py'
S(A, ' Təsdiqlənmiş hər hesab 10 saniyəyə qədər bir sınaq videosunu pulsuz hazırlaya bilər.', '')
S(A, ' Doğrulanmış her hesap 10 saniyeye kadar bir deneme videosunu ücretsiz hazırlayabilir.', '')
S(A, '60 saniyədən 10 dəqiqəyə qədər', '5 dəqiqədən 30 dəqiqəyə qədər')
S(A, '60 saniyeden 10 dakikaya kadar', '5 dakikadan 30 dakikaya kadar')
S(A, 'təsdiqlənmiş hər hesab 10 saniyəyə qədər bir sınaq videosunu pulsuz hazırlaya bilər, sonra birdəfəlik kredit paketlərindən istifadə olunur.',
     'qeydiyyat pulsuzdur, videolar isə birdəfəlik kredit paketləri ilə hazırlanır.')
S(A, 'doğrulanmış her hesap 10 saniyeye kadar bir deneme videosunu ücretsiz hazırlayabilir, sonrasında tek seferlik kredi paketleri kullanılır.',
     'kayıt ücretsizdir, videolar ise tek seferlik kredi paketleriyle hazırlanır.')


def main():
    apply = '--apply' in sys.argv
    texts = {}
    for f, _, _ in STEPS:
        if f not in texts:
            texts[f] = open(f, encoding='utf-8').read()
    bad = 0
    for f, old, new in STEPS:
        t = texts[f]
        c = t.count(old)
        lines, i = [], t.find(old)
        while i >= 0:
            lines.append(t.count('\n', 0, i) + 1)
            i = t.find(old, i + 1)
        print(f'{c:2d} {f}:{",".join(map(str, lines))}  {old[:45]!r}')
        if c == 0:
            bad += 1
        texts[f] = t.replace(old, new)
    print('missing:', bad)
    if apply:
        if bad:
            print('NOT WRITTEN: some text was not found')
            sys.exit(1)
        for f, t in texts.items():
            # write in place: pricing.html is a single-file bind mount
            with open(f, 'r+', encoding='utf-8') as fh:
                fh.seek(0); fh.write(t); fh.truncate()
        print('WRITTEN', ', '.join(texts))

main()
