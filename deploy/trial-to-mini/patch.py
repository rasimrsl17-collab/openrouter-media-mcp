#!/usr/bin/env python3
"""Free plan off the site, $1 Studio Mini in its place (2026-12-19, Rasim: "pulsuz sinagi sil onun yerine 1 dollarliq paketi qoy").

pricing.html: the Free card becomes the Studio Mini card (plan 1, checkout), the "Just testing" pick points to it,
the plan table row, the FAQ answers and the JSON-LD offer/FAQ no longer offer a free plan.
studio_home.py: hero line and the "free plan" FAQ in every language now point to the $1 pack; "$10 · $30 · $100" gets $1.
languages_data.py: translations of the new pricing texts.
Run in /root/billing: python3 patch.py (dry run) / --apply (backups *.bak-t2m-<time>).
"""
import datetime, importlib.util, json, os, py_compile, re, shutil, sys

APPLY = '--apply' in sys.argv
stamp = f"{datetime.datetime.now():%Y%m%d-%H%M%S}"
bad = 0
texts = {f: open(f, encoding='utf-8').read() for f in ('pricing.html', 'studio_home.py', 'languages_data.py')}


def rep(f, old, new, n=1, regex=False):
    global bad
    t = texts[f]
    c = len(re.findall(old, t)) if regex else t.count(old)
    ok = (c == n) if n else c >= 1
    print(f"{'ok ' if ok else 'BAD'} {c:2d} {f}: {(old if isinstance(old, str) else old.pattern)[:70]!r}")
    if not ok:
        bad += 1
        return
    texts[f] = re.sub(old, new, t) if regex else t.replace(old, new)


# ---------------------------------------------------------------- pricing.html
FREE_CARD = re.compile(r"\{key:'free',name:'Free',.*?'No card required'\]\},", re.S)
MINI_CARD = ("{key:'1',name:'Studio Mini',tag:'$1',desc:'Try Studio for $1',price:'$1',tokens:'≈ 2,000,000',models:'Only the Studio video agent',cta:'Get Studio Mini',\n"
             "  feat:['<strong class=\"text-white\">Only the Studio video agent</strong>','Videos up to 1 minute, 720p','Code animation, stock videos and photos, sound effects',"
             "'Up to 2,000,000 input and 2,000,000 output tokens','No AI pictures, AI video, AI music or AI voice','Non-refundable']},")
rep('pricing.html', FREE_CARD, MINI_CARD.replace('\\', '\\\\'), regex=True)
TEST = re.compile(r"test:\['Just testing','<span class=\"font-semibold text-white\">Recommended: FREE</span>.*?'card-free'\]", re.S)
rep('pricing.html', TEST, "test:['Just testing','<span class=\"font-semibold text-white\">Recommended: Studio Mini ($1)</span> — one-minute videos made by the Studio agent.','card-1']", regex=True)
rep('pricing.html', '<td class="p-3 text-white">Free</td><td class="p-3">$0</td><td class="p-3">about 20,000</td><td class="p-3">Gemma 3 4B only</td><td class="p-3">One-time allowance</td><td class="p-3">Nothing to refund</td>',
    '<td class="p-3 text-white">Studio Mini</td><td class="p-3">$1</td><td class="p-3">about 2,000,000</td><td class="p-3">Only the Studio video agent</td><td class="p-3">12 months from purchase</td><td class="p-3">Non-refundable</td>')
K4 = 'The $1 Studio Mini pack includes the Studio video agent only. The $10, $30 and $100 packs unlock all models available in the workspace.'
K5 = 'The $1 Studio Mini pack is limited to the Studio video agent. The $10, $30 and $100 packs unlock all available models, web search and MCP connections.'
rep('pricing.html', 'The Free plan includes Gemma 3 4B only. Every paid pack unlocks all models available in the workspace.', K4, n=0)
rep('pricing.html', 'The Free plan is limited to the Gemma 3 4B model. Every paid pack unlocks all available models, web search and MCP connections.', K5)
rep('pricing.html', '"name":"Free","price":"0"', '"name":"Studio Mini","price":"1"')
rep('pricing.html', '"description":"One-time allowance of about 20,000 tokens, limited to the Gemma 3 4B model."',
    '"description":"One-time $1 pack for the Studio video agent: videos up to 1 minute, up to 2,000,000 input and 2,000,000 output tokens. Non-refundable."')

# ---------------------------------------------------------------- studio_home.py (per language)
H = {
 'en': (('Free account in seconds. Videos run on one-time packs from $10. No subscription.', 'Is there a free plan?', 'Creating an account is free. Making videos with Studio needs a one-time pack, starting at $10.'),
        ('Try Studio with the $1 Studio Mini pack. Bigger one-time packs from $10. No subscription.', 'How can I try it?', 'Start with the $1 Studio Mini pack: the Studio agent makes one-minute videos with code animation, stock footage and sound effects. Bigger packs start at $10.')),
 'az': (('Hesab saniyələr içində, pulsuz açılır. Videolar 10 dollardan başlayan birdəfəlik paketlərlə işləyir. Abunə yoxdur.', 'Pulsuz plan var?', 'Hesab açmaq pulsuzdur. Studio ilə video hazırlamaq üçün 10 dollardan başlayan birdəfəlik paket lazımdır.'),
        ('Studio-nu $1-lıq Studio Mini paketi ilə sınayın. Daha böyük birdəfəlik paketlər 10 dollardan başlayır. Abunə yoxdur.', 'Necə sınaya bilərəm?', '$1-lıq Studio Mini paketi ilə başlayın: Studio agenti kodla animasiya, stok video və səs effektləri ilə 1 dəqiqəlik videolar hazırlayır. Daha böyük paketlər 10 dollardan başlayır.')),
 'tr': (('Ücretsiz hesap saniyeler içinde. Videolar 10 dolardan başlayan tek seferlik paketlerle çalışır. Abonelik yok.', 'Ücretsiz plan var mı?', 'Hesap açmak ücretsizdir. Studio ile video yapmak için 10 dolardan başlayan tek seferlik bir paket gerekir.'),
        ("Studio'yu $1'lık Studio Mini paketiyle deneyin. Daha büyük tek seferlik paketler 10 dolardan başlar. Abonelik yok.", 'Nasıl deneyebilirim?', "$1'lık Studio Mini paketiyle başlayın: Studio ajanı kodla animasyon, stok video ve ses efektleriyle 1 dakikalık videolar yapar. Daha büyük paketler 10 dolardan başlar.")),
 'ru': (('Бесплатный аккаунт за секунды. Видео работают на разовых пакетах от $10. Без подписки.', 'Есть бесплатный план?', 'Аккаунт создаётся бесплатно. Для видео в Studio нужен разовый пакет от $10.'),
        ('Попробуйте Studio с пакетом Studio Mini за $1. Большие разовые пакеты от $10. Без подписки.', 'Как попробовать?', 'Начните с пакета Studio Mini за $1: агент Studio делает минутные видео с анимацией кодом, стоковыми видео и звуковыми эффектами. Большие пакеты от $10.')),
 'es': (('Cuenta gratis en segundos. Los vídeos funcionan con paquetes de pago único desde 10 $. Sin suscripción.', '¿Hay un plan gratis?', 'Crear la cuenta es gratis. Para hacer vídeos con Studio necesitas un paquete de pago único desde 10 $.'),
        ('Prueba Studio con el paquete Studio Mini de 1 $. Paquetes de pago único más grandes desde 10 $. Sin suscripción.', '¿Cómo puedo probarlo?', 'Empieza con el paquete Studio Mini de 1 $: el agente de Studio hace vídeos de un minuto con animación por código, vídeos de stock y efectos de sonido. Los paquetes más grandes empiezan en 10 $.')),
 'pt': (('Conta grátis em segundos. Os vídeos usam pacotes de pagamento único a partir de US$ 10. Sem assinatura.', 'Existe plano grátis?', 'Criar a conta é grátis. Para fazer vídeos com o Studio você precisa de um pacote único a partir de US$ 10.'),
        ('Experimente o Studio com o pacote Studio Mini de US$ 1. Pacotes únicos maiores a partir de US$ 10. Sem assinatura.', 'Como posso experimentar?', 'Comece com o pacote Studio Mini de US$ 1: o agente do Studio faz vídeos de um minuto com animação por código, vídeos de banco e efeitos sonoros. Pacotes maiores a partir de US$ 10.')),
 'fr': (('Compte gratuit en quelques secondes. Les vidéos fonctionnent avec des packs uniques dès 10 $. Sans abonnement.', "Y a-t-il une offre gratuite ?", 'Créer un compte est gratuit. Faire des vidéos avec Studio demande un pack unique dès 10 $.'),
        ('Essayez Studio avec le pack Studio Mini à 1 $. Packs uniques plus grands dès 10 $. Sans abonnement.', "Comment l'essayer ?", "Commencez par le pack Studio Mini à 1 $ : l'agent Studio crée des vidéos d'une minute avec de l'animation par code, des vidéos de stock et des effets sonores. Les packs plus grands commencent à 10 $.")),
 'de': (('Kostenloses Konto in Sekunden. Videos laufen über Einmalpakete ab 10 $. Kein Abo.', 'Gibt es einen kostenlosen Plan?', 'Das Konto ist kostenlos. Für Videos mit Studio brauchen Sie ein Einmalpaket ab 10 $.'),
        ('Testen Sie Studio mit dem Studio-Mini-Paket für 1 $. Größere Einmalpakete ab 10 $. Kein Abo.', 'Wie kann ich es testen?', 'Starten Sie mit dem Studio-Mini-Paket für 1 $: Der Studio-Agent macht einminütige Videos mit Code-Animation, Stock-Videos und Soundeffekten. Größere Pakete gibt es ab 10 $.')),
 'it': (('Account gratuito in pochi secondi. I video usano pacchetti una tantum da 10 $. Nessun abbonamento.', "C'è un piano gratuito?", "Creare l'account è gratis. Per fare video con Studio serve un pacchetto una tantum da 10 $."),
        ('Prova Studio con il pacchetto Studio Mini da 1 $. Pacchetti una tantum più grandi da 10 $. Nessun abbonamento.', 'Come posso provarlo?', "Inizia con il pacchetto Studio Mini da 1 $: l'agente Studio crea video di un minuto con animazione in codice, video stock ed effetti sonori. I pacchetti più grandi partono da 10 $.")),
 'ja': (('アカウントは数秒で無料作成。動画は10ドルからの買い切りパックで作れます。サブスクなし。', '無料プランはある？', 'アカウント作成は無料です。Studioで動画を作るには10ドルからの買い切りパックが必要です。'),
        ('$1のStudio MiniパックでStudioを試せます。大きな買い切りパックは10ドルから。サブスクなし。', 'どうやって試せますか？', '$1のStudio Miniパックから始めましょう。Studioエージェントがコードアニメーション、ストック動画、効果音で1分の動画を作ります。大きなパックは10ドルからです。')),
 'ko': (('몇 초 만에 무료 계정 생성. 영상은 10달러부터 시작하는 일회성 팩으로 만듭니다. 구독 없음.', '무료 요금제가 있나요?', '계정 생성은 무료입니다. Studio로 영상을 만들려면 10달러부터 시작하는 일회성 팩이 필요합니다.'),
        ('$1 Studio Mini 팩으로 Studio를 체험하세요. 더 큰 일회성 팩은 10달러부터. 구독 없음.', '어떻게 체험할 수 있나요?', '$1 Studio Mini 팩으로 시작하세요. Studio 에이전트가 코드 애니메이션, 스톡 영상, 효과음으로 1분 영상을 만듭니다. 더 큰 팩은 10달러부터 시작합니다.')),
}
for lang, (olds, news) in H.items():
    for o, n in zip(olds, news):
        t = texts['studio_home.py']
        forms = [(o, n), (json.dumps(o)[1:-1], json.dumps(n)[1:-1]), (o.replace("'", "\\'"), n.replace("'", "\\'"))]
        done = 0
        for a, b in forms:
            if a != o or done == 0:
                c = t.count(a)
                if c:
                    t = t.replace(a, b)
                    done += c
        print(f"{'ok ' if done else 'BAD'} {done:2d} studio_home.py [{lang}] {o[:50]!r}")
        if not done:
            bad += 1
        texts['studio_home.py'] = t
rep('studio_home.py', '$10 · $30 · $100', '$1 · $10 · $30 · $100', n=0)

# ---------------------------------------------------------------- languages_data.py: new pricing texts
NEW = ['Recommended: Studio Mini ($1)', '— one-minute videos made by the Studio agent.', 'about 2,000,000', K4, K5]
TR = {
 'az': ['Tövsiyə olunan: Studio Mini ($1)', '— Studio agentinin hazırladığı 1 dəqiqəlik videolar.', 'təxminən 2,000,000',
        '$1-lıq Studio Mini paketinə yalnız Studio video agenti daxildir. $10, $30 və $100 paketləri iş sahəsindəki bütün modelləri açır.',
        '$1-lıq Studio Mini paketi yalnız Studio video agenti ilə məhdudlaşır. $10, $30 və $100 paketləri bütün mövcud modelləri, veb axtarışı və MCP bağlantılarını açır.'],
 'tr': ['Önerilen: Studio Mini ($1)', '— Studio ajanının hazırladığı 1 dakikalık videolar.', 'yaklaşık 2.000.000',
        "$1'lık Studio Mini paketi yalnızca Studio video ajanını içerir. $10, $30 ve $100 paketleri çalışma alanındaki tüm modelleri açar.",
        "$1'lık Studio Mini paketi yalnızca Studio video ajanıyla sınırlıdır. $10, $30 ve $100 paketleri tüm modelleri, web aramasını ve MCP bağlantılarını açar."],
 'ru': ['Рекомендуем: Studio Mini ($1)', '— минутные видео от агента Studio.', 'около 2 000 000',
        'Пакет Studio Mini за $1 включает только видеоагент Studio. Пакеты за $10, $30 и $100 открывают все модели рабочего пространства.',
        'Пакет Studio Mini за $1 ограничен видеоагентом Studio. Пакеты за $10, $30 и $100 открывают все доступные модели, веб-поиск и MCP-подключения.'],
 'es': ['Recomendado: Studio Mini ($1)', '— vídeos de un minuto hechos por el agente de Studio.', 'unos 2.000.000',
        'El paquete Studio Mini de $1 incluye solo el agente de vídeo Studio. Los paquetes de $10, $30 y $100 desbloquean todos los modelos del espacio de trabajo.',
        'El paquete Studio Mini de $1 se limita al agente de vídeo Studio. Los paquetes de $10, $30 y $100 desbloquean todos los modelos, la búsqueda web y las conexiones MCP.'],
 'pt': ['Recomendado: Studio Mini ($1)', '— vídeos de um minuto feitos pelo agente do Studio.', 'cerca de 2.000.000',
        'O pacote Studio Mini de $1 inclui apenas o agente de vídeo Studio. Os pacotes de $10, $30 e $100 liberam todos os modelos do espaço de trabalho.',
        'O pacote Studio Mini de $1 é limitado ao agente de vídeo Studio. Os pacotes de $10, $30 e $100 liberam todos os modelos, a pesquisa na web e as conexões MCP.'],
 'fr': ['Recommandé : Studio Mini ($1)', "— des vidéos d'une minute créées par l'agent Studio.", 'environ 2 000 000',
        "Le pack Studio Mini à $1 inclut uniquement l'agent vidéo Studio. Les packs à $10, $30 et $100 débloquent tous les modèles de l'espace de travail.",
        "Le pack Studio Mini à $1 est limité à l'agent vidéo Studio. Les packs à $10, $30 et $100 débloquent tous les modèles, la recherche web et les connexions MCP."],
 'de': ['Empfohlen: Studio Mini ($1)', '— einminütige Videos vom Studio-Agenten.', 'etwa 2.000.000',
        'Das Studio-Mini-Paket für $1 enthält nur den Studio-Video-Agenten. Die Pakete für $10, $30 und $100 schalten alle Modelle im Workspace frei.',
        'Das Studio-Mini-Paket für $1 ist auf den Studio-Video-Agenten beschränkt. Die Pakete für $10, $30 und $100 schalten alle Modelle, die Websuche und MCP-Verbindungen frei.'],
 'it': ['Consigliato: Studio Mini ($1)', "— video di un minuto creati dall'agente Studio.", 'circa 2.000.000',
        "Il pacchetto Studio Mini da $1 include solo l'agente video Studio. I pacchetti da $10, $30 e $100 sbloccano tutti i modelli dello spazio di lavoro.",
        "Il pacchetto Studio Mini da $1 è limitato all'agente video Studio. I pacchetti da $10, $30 e $100 sbloccano tutti i modelli, la ricerca web e le connessioni MCP."],
 'ja': ['おすすめ：Studio Mini（$1）', '— Studioエージェントが作る1分の動画。', '約2,000,000',
        '$1のStudio MiniパックはStudio動画エージェントのみです。$10・$30・$100のパックではワークスペースのすべてのモデルを使えます。',
        '$1のStudio MiniパックはStudio動画エージェントに限られます。$10・$30・$100のパックではすべてのモデル、ウェブ検索、MCP接続を使えます。'],
 'ko': ['추천: Studio Mini ($1)', '— Studio 에이전트가 만드는 1분 영상.', '약 2,000,000',
        '$1 Studio Mini 팩에는 Studio 영상 에이전트만 포함됩니다. $10, $30, $100 팩은 워크스페이스의 모든 모델을 엽니다.',
        '$1 Studio Mini 팩은 Studio 영상 에이전트로 제한됩니다. $10, $30, $100 팩은 모든 모델, 웹 검색, MCP 연결을 엽니다.'],
}
spec = importlib.util.spec_from_file_location('ld', 'languages_data.py')
ld = importlib.util.module_from_spec(spec); spec.loader.exec_module(ld)
if [k for k in vars(ld) if not k.startswith('__')] != ['DATA'] or set(TR) != set(ld.DATA):
    print('BAD languages_data shape', sorted(ld.DATA)); bad += 1
# how the old "— try the workspace with" segment was keyed (spaces kept or not)
old_seg = [k for k in ld.DATA['az']['pairs'] if 'try the workspace with' in k]
print('old segment keys:', [repr(k) for k in old_seg])
for lang, vals in TR.items():
    for k, v in zip(NEW, vals):
        ld.DATA[lang]['pairs'][k] = v
        if old_seg and old_seg[0].startswith(' ') and k.startswith('—'):
            ld.DATA[lang]['pairs'][' ' + k] = ' ' + v
texts['languages_data.py'] = 'DATA = ' + repr(ld.DATA) + '\n'
print('problems:', bad)
if not APPLY:
    sys.exit(0)
if bad:
    sys.exit('NOT WRITTEN')
for f, t in texts.items():
    open(f + '.new', 'w', encoding='utf-8').write(t)
    if f.endswith('.py'):
        py_compile.compile(f + '.new', doraise=True)
for f in texts:
    shutil.copy2(f, f'{f}.bak-t2m-{stamp}')
    os.replace(f + '.new', f)
print('written, backups *.bak-t2m-' + stamp)
