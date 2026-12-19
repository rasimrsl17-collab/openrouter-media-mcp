#!/usr/bin/env python3
"""No free allowance for new accounts (2026-12-19, Rasim: "Bağla").
main.py: FREE_USD from the environment (.env FREE_USD=0): a new account's LiteLLM budget = what it has spent (0), so it
cannot chat until it buys a pack. Existing accounts keep what they have.
legal.py (+ languages_data.py pairs): terms, refunds, help and the multi-model page no longer describe a Free plan.
Run in /root/billing: python3 free_off.py (dry run) / --apply (backups *.bak-free-<time>)."""
import datetime, importlib.util, os, py_compile, re, shutil, sys

APPLY = '--apply' in sys.argv
stamp = f"{datetime.datetime.now():%Y%m%d-%H%M%S}"
bad = 0
T = {f: open(f, encoding='utf-8').read() for f in ('main.py', 'legal.py', '.env')}


def rep(f, old, new, n=1):
    global bad
    c = T[f].count(old)
    print(f"{'ok ' if c == n else 'BAD'} {c} {f}: {old[:60]!r}")
    if c != n:
        bad += 1
        return
    T[f] = T[f].replace(old, new)


rep('main.py', 'FREE_USD = 0.0012\n', 'FREE_USD = float(os.getenv("FREE_USD", "0.0012"))  # 0 = no free allowance for new accounts (2026-12-19)\n')
if re.search(r'^FREE_USD=', T['.env'], re.M):
    T['.env'] = re.sub(r'^FREE_USD=.*$', 'FREE_USD=0', T['.env'], flags=re.M)
else:
    T['.env'] = T['.env'].rstrip('\n') + '\nFREE_USD=0\n'

OLD8 = 'On the Free plan only Gemma 3 4B is available, so other models are refused.'
NEW8 = 'Without a pack you cannot send messages, and the $1 Studio Mini pack allows only the Studio video agent, so other models are refused.'
E = [  # (old English, new English)
 ('<b>Free plan.</b>', '<b>Studio Mini.</b>'),
 ('A small one-time allowance (about 20,000 tokens) limited to the Gemma 3 4B model. We may change or end the Free plan at any time.',
  'A one-time $1 pack for the Studio video agent only, with videos up to 1 minute. There is no free plan: creating an account gives no credit.'),
 ('avoid limits or abuse the Free plan (for example with multiple accounts), or resell or share access;',
  'avoid limits (for example with multiple accounts), or resell or share access;'),
 ('1. Free plan', '1. Accounts without a pack'),
 ('The Free plan costs nothing, so there is nothing to refund.', 'Creating an account costs nothing and gives no credit, so there is nothing to refund.'),
 ('If you have no other credit, your account returns to the Free plan.', 'If you have no other credit, you cannot send new messages until you buy a pack.'),
 ('What is included in the Free plan?', 'Is there a free plan?'),
 ('The Free plan gives you a small one-time allowance (about 20,000 tokens) with one model: Gemma 3 4B. Web search and MCP connections are not included. To use all other models, buy a credit pack.',
  'No. Creating an account gives no credit. The $1 Studio Mini pack lets you try the Studio video agent, and the $10, $30 and $100 packs unlock all models, web search and MCP connections.'),
 (OLD8, NEW8),
 ('Create a free account. The Free plan includes a small allowance with Gemma 3 4B.',
  'Create an account and start with the $1 Studio Mini pack, or choose a $10, $30 or $100 pack for all models.'),
]
for o, n in E:
    rep('legal.py', o, n)

# translations: same order as E[1:] (E[0] is a name)
TR = {
 'az': ['Yalnız Studio video agenti üçün birdəfəlik $1 paketi, 1 dəqiqəyə qədər videolar. Pulsuz plan yoxdur: hesab açmaq kredit vermir.',
        'limitlərdən yayınmaq (məsələn, bir neçə hesabla), girişi satmaq və ya paylaşmaq;',
        '1. Paketi olmayan hesablar',
        'Hesab açmaq pulsuzdur və kredit vermir, ona görə geri qaytarılacaq bir şey yoxdur.',
        'Başqa krediti yoxdursa, paket alana qədər yeni mesaj göndərə bilməzsiniz.',
        'Pulsuz plan var?',
        'Xeyr. Hesab açmaq kredit vermir. $1-lıq Studio Mini paketi ilə Studio video agentini sınaya bilərsiniz, $10, $30 və $100 paketləri isə bütün modelləri, veb axtarışı və MCP bağlantılarını açır.',
        'Paket olmadan mesaj göndərə bilməzsiniz, $1-lıq Studio Mini paketi isə yalnız Studio video agentinə icazə verir, ona görə digər modellər rədd edilir.',
        'Hesab açın və $1-lıq Studio Mini paketi ilə başlayın, ya da bütün modellər üçün $10, $30 və ya $100 paketini seçin.'],
 'tr': ["Yalnızca Studio video ajanı için tek seferlik $1 paket, 1 dakikaya kadar videolar. Ücretsiz plan yoktur: hesap açmak kredi vermez.",
        'sınırları aşmaya çalışmak (örneğin birden fazla hesapla), erişimi satmak veya paylaşmak;',
        '1. Paketi olmayan hesaplar',
        'Hesap açmak ücretsizdir ve kredi vermez, bu yüzden iade edilecek bir şey yoktur.',
        'Başka krediniz yoksa, paket alana kadar yeni mesaj gönderemezsiniz.',
        'Ücretsiz plan var mı?',
        "Hayır. Hesap açmak kredi vermez. $1'lık Studio Mini paketiyle Studio video ajanını deneyebilirsiniz; $10, $30 ve $100 paketleri tüm modelleri, web aramasını ve MCP bağlantılarını açar.",
        "Paket olmadan mesaj gönderemezsiniz; $1'lık Studio Mini paketi yalnızca Studio video ajanına izin verir, bu yüzden diğer modeller reddedilir.",
        "Hesap açın ve $1'lık Studio Mini paketiyle başlayın ya da tüm modeller için $10, $30 veya $100 paketini seçin."],
 'ru': ['Разовый пакет за $1 только для видеоагента Studio, видео до 1 минуты. Бесплатного плана нет: регистрация не даёт кредита.',
        'обходить ограничения (например, с помощью нескольких аккаунтов), перепродавать или передавать доступ;',
        '1. Аккаунты без пакета',
        'Регистрация бесплатна и не даёт кредита, поэтому возвращать нечего.',
        'Если другого кредита нет, вы не сможете отправлять новые сообщения, пока не купите пакет.',
        'Есть бесплатный план?',
        'Нет. Регистрация не даёт кредита. Пакет Studio Mini за $1 позволяет попробовать видеоагент Studio, а пакеты за $10, $30 и $100 открывают все модели, веб-поиск и MCP-подключения.',
        'Без пакета нельзя отправлять сообщения, а пакет Studio Mini за $1 даёт доступ только к видеоагенту Studio, поэтому другие модели отклоняются.',
        'Создайте аккаунт и начните с пакета Studio Mini за $1 или выберите пакет за $10, $30 или $100 для всех моделей.'],
 'es': ['Un paquete único de $1 solo para el agente de vídeo Studio, con vídeos de hasta 1 minuto. No hay plan gratis: crear una cuenta no da crédito.',
        'eludir los límites (por ejemplo, con varias cuentas), revender o compartir el acceso;',
        '1. Cuentas sin paquete',
        'Crear una cuenta no cuesta nada y no da crédito, así que no hay nada que reembolsar.',
        'Si no tienes otro crédito, no podrás enviar mensajes nuevos hasta que compres un paquete.',
        '¿Hay un plan gratis?',
        'No. Crear una cuenta no da crédito. El paquete Studio Mini de $1 te permite probar el agente de vídeo Studio, y los paquetes de $10, $30 y $100 desbloquean todos los modelos, la búsqueda web y las conexiones MCP.',
        'Sin un paquete no puedes enviar mensajes, y el paquete Studio Mini de $1 solo permite el agente de vídeo Studio, así que los demás modelos se rechazan.',
        'Crea una cuenta y empieza con el paquete Studio Mini de $1, o elige un paquete de $10, $30 o $100 para todos los modelos.'],
 'pt': ['Um pacote único de $1 apenas para o agente de vídeo Studio, com vídeos de até 1 minuto. Não há plano grátis: criar uma conta não dá crédito.',
        'contornar limites (por exemplo, com várias contas), revender ou compartilhar o acesso;',
        '1. Contas sem pacote',
        'Criar uma conta não custa nada e não dá crédito, então não há nada a reembolsar.',
        'Se você não tiver outro crédito, não poderá enviar novas mensagens até comprar um pacote.',
        'Existe plano grátis?',
        'Não. Criar uma conta não dá crédito. O pacote Studio Mini de $1 permite experimentar o agente de vídeo Studio, e os pacotes de $10, $30 e $100 liberam todos os modelos, a pesquisa na web e as conexões MCP.',
        'Sem um pacote você não pode enviar mensagens, e o pacote Studio Mini de $1 permite apenas o agente de vídeo Studio, então os outros modelos são recusados.',
        'Crie uma conta e comece com o pacote Studio Mini de $1, ou escolha um pacote de $10, $30 ou $100 para todos os modelos.'],
 'fr': ["Un pack unique à $1 réservé à l'agent vidéo Studio, avec des vidéos jusqu'à 1 minute. Il n'y a pas d'offre gratuite : créer un compte ne donne aucun crédit.",
        "contourner les limites (par exemple avec plusieurs comptes), revendre ou partager l'accès ;",
        '1. Comptes sans pack',
        "Créer un compte ne coûte rien et ne donne aucun crédit, il n'y a donc rien à rembourser.",
        "Si vous n'avez pas d'autre crédit, vous ne pouvez plus envoyer de nouveaux messages tant que vous n'achetez pas de pack.",
        'Y a-t-il une offre gratuite ?',
        "Non. Créer un compte ne donne aucun crédit. Le pack Studio Mini à $1 permet d'essayer l'agent vidéo Studio, et les packs à $10, $30 et $100 débloquent tous les modèles, la recherche web et les connexions MCP.",
        "Sans pack, vous ne pouvez pas envoyer de messages, et le pack Studio Mini à $1 n'autorise que l'agent vidéo Studio, donc les autres modèles sont refusés.",
        'Créez un compte et commencez avec le pack Studio Mini à $1, ou choisissez un pack à $10, $30 ou $100 pour tous les modèles.'],
 'de': ['Ein einmaliges $1-Paket nur für den Studio-Video-Agenten, mit Videos bis zu 1 Minute. Es gibt keinen kostenlosen Plan: Ein Konto bringt kein Guthaben.',
        'Limits umgehen (zum Beispiel mit mehreren Konten) oder den Zugang weiterverkaufen oder teilen;',
        '1. Konten ohne Paket',
        'Ein Konto kostet nichts und bringt kein Guthaben, daher gibt es nichts zu erstatten.',
        'Wenn Sie kein anderes Guthaben haben, können Sie keine neuen Nachrichten senden, bis Sie ein Paket kaufen.',
        'Gibt es einen kostenlosen Plan?',
        'Nein. Ein Konto bringt kein Guthaben. Mit dem Studio-Mini-Paket für $1 können Sie den Studio-Video-Agenten testen, die Pakete für $10, $30 und $100 schalten alle Modelle, die Websuche und MCP-Verbindungen frei.',
        'Ohne Paket können Sie keine Nachrichten senden, und das Studio-Mini-Paket für $1 erlaubt nur den Studio-Video-Agenten, daher werden andere Modelle abgelehnt.',
        'Erstellen Sie ein Konto und starten Sie mit dem Studio-Mini-Paket für $1, oder wählen Sie ein Paket für $10, $30 oder $100 für alle Modelle.'],
 'it': ["Un pacchetto una tantum da $1 solo per l'agente video Studio, con video fino a 1 minuto. Non esiste un piano gratuito: creare un account non dà credito.",
        "aggirare i limiti (ad esempio con più account), rivendere o condividere l'accesso;",
        '1. Account senza pacchetto',
        'Creare un account non costa nulla e non dà credito, quindi non c\'è nulla da rimborsare.',
        'Se non hai altro credito, non puoi inviare nuovi messaggi finché non acquisti un pacchetto.',
        "C'è un piano gratuito?",
        "No. Creare un account non dà credito. Il pacchetto Studio Mini da $1 ti fa provare l'agente video Studio, e i pacchetti da $10, $30 e $100 sbloccano tutti i modelli, la ricerca web e le connessioni MCP.",
        "Senza un pacchetto non puoi inviare messaggi, e il pacchetto Studio Mini da $1 consente solo l'agente video Studio, quindi gli altri modelli vengono rifiutati.",
        'Crea un account e inizia con il pacchetto Studio Mini da $1, oppure scegli un pacchetto da $10, $30 o $100 per tutti i modelli.'],
 'ja': ['Studio動画エージェント専用の1回限りの$1パック。動画は最大1分です。無料プランはなく、アカウントを作ってもクレジットは付きません。',
        '制限を回避すること（複数アカウントの利用など）、アクセスを転売・共有すること。',
        '1. パックのないアカウント',
        'アカウント作成は無料でクレジットも付かないため、返金の対象はありません。',
        'ほかのクレジットがない場合、パックを購入するまで新しいメッセージを送れません。',
        '無料プランはありますか？',
        'いいえ。アカウントを作ってもクレジットは付きません。$1のStudio MiniパックでStudio動画エージェントを試せ、$10・$30・$100のパックですべてのモデル、ウェブ検索、MCP接続を使えます。',
        'パックがないとメッセージを送れません。また$1のStudio MiniパックはStudio動画エージェントのみのため、ほかのモデルは拒否されます。',
        'アカウントを作り、$1のStudio Miniパックから始めるか、すべてのモデルを使える$10・$30・$100のパックを選んでください。'],
 'ko': ['Studio 영상 에이전트 전용 1회성 $1 팩, 최대 1분 영상. 무료 요금제는 없으며 계정을 만들어도 크레딧은 제공되지 않습니다.',
        '제한을 우회하거나(예: 여러 계정 사용) 접근 권한을 재판매하거나 공유하는 행위;',
        '1. 팩이 없는 계정',
        '계정 생성은 무료이며 크레딧이 제공되지 않으므로 환불할 금액이 없습니다.',
        '다른 크레딧이 없으면 팩을 구매할 때까지 새 메시지를 보낼 수 없습니다.',
        '무료 요금제가 있나요?',
        '아니요. 계정을 만들어도 크레딧은 제공되지 않습니다. $1 Studio Mini 팩으로 Studio 영상 에이전트를 체험할 수 있고, $10, $30, $100 팩은 모든 모델, 웹 검색, MCP 연결을 엽니다.',
        '팩이 없으면 메시지를 보낼 수 없으며, $1 Studio Mini 팩은 Studio 영상 에이전트만 허용하므로 다른 모델은 거부됩니다.',
        '계정을 만들고 $1 Studio Mini 팩으로 시작하거나, 모든 모델을 쓰려면 $10, $30, $100 팩을 선택하세요.'],
}
spec = importlib.util.spec_from_file_location('ld', 'languages_data.py')
ld = importlib.util.module_from_spec(spec); spec.loader.exec_module(ld)
newE = [n for _, n in E[1:]]
for lang, vals in TR.items():
    pairs = ld.DATA[lang]['pairs']
    assert len(vals) == len(newE), lang
    for k, v in zip(newE, vals):
        pairs[k] = v
    # pairs whose key holds an old sentence inside a longer segment: swap that sentence in key and translation
    for (o, n), v in zip(E[1:], vals):
        for k in [k for k in list(pairs) if o in k and k != o]:
            es = [x for x in re.split(r'(?<=[.;?!])\s+', k) if x]
            ts = [x for x in re.split(r'(?<=[.;?!。？！；])\s*', pairs[k]) if x]
            idx = [i for i, x in enumerate(es) if o.startswith(x) or x.startswith(o) or o in x]
            if (len(es) != len(ts) or len(idx) != 1) and k.startswith(o):
                m = re.match(r'(.+?[.。])\s*(.*)$', pairs[k], re.S)  # first sentence swapped, the rest kept
                pairs[k.replace(o, n)] = v + ('' if lang == 'ja' else ' ') + (m.group(2) if m else '')
                print(lang, 'mapped first sentence', repr(k[:40])); continue
            if len(es) != len(ts) or len(idx) != 1:
                print(lang, 'CANNOT map', repr(k[:50]), len(es), len(ts)); continue
            i = idx[0]
            ts[i] = v
            sep = '' if lang == 'ja' else ' '
            pairs[k.replace(o, n)] = sep.join(ts)
            print(lang, 'mapped', repr(k[:40]))
T['languages_data.py'] = 'DATA = ' + repr(ld.DATA) + '\n'
print('problems:', bad)
if not APPLY:
    sys.exit(0)
if bad:
    sys.exit('NOT WRITTEN')
for f, t in T.items():
    open(f + '.new', 'w', encoding='utf-8').write(t)
    if f.endswith('.py'):
        py_compile.compile(f + '.new', doraise=True)
for f in T:
    shutil.copy2(f, f'{f}.bak-free-{stamp}')
    os.replace(f + '.new', f)
print('written, backups *.bak-free-' + stamp)
