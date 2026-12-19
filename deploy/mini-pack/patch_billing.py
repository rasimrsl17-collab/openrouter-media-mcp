#!/usr/bin/env python3
"""$1 Studio Mini pack (2026-12-19).

- main.py: plan "1" ($1, Stripe price_data, no-refund text at checkout), model list = the Studio agent's model
  (+ the free title model), 2,000,000 input and 2,000,000 output token caps per pack (counted from LibreChat
  transactions; when one is reached the LiteLLM budget is set to what was spent), studio-tier answers "mini".
- pricing.html: a Studio Mini block before the Studio section, with its own checkout form (plan=1).
- languages_data.py: translations of the new texts for every language.
- legal.py: one paragraph on the refunds page.

Run in /root/billing: python3 patch_billing.py (dry run: counts) / --apply (writes, backups *.bak-mini-<time>).
"""
import datetime, os, py_compile, shutil, sys

APPLY = '--apply' in sys.argv
D = '.'
stamp = f"{datetime.datetime.now():%Y%m%d-%H%M%S}"
STEPS = []  # (file, old, new)
def S(f, old, new):
    STEPS.append((f, old, new))

# ------------------------------------------------------------------ main.py
MINI_CONST = '''# $1 Studio Mini pack (2026-12-19): Studio agent only, no AI media (studio MCP refuses it), token caps per pack
MINI_CREDIT = float(os.getenv("MINI_CREDIT", "1.50"))
MINI_IN_TOKENS = int(os.getenv("MINI_IN_TOKENS", "2000000"))
MINI_OUT_TOKENS = int(os.getenv("MINI_OUT_TOKENS", "2000000"))
MINI_AGENT_ID = os.getenv("MINI_AGENT_ID", "agent__YJ280LF1DQVoPw3ZjBnh")
MINI_NOTE = ("Studio Mini is a one-time $1 pack and is non-refundable: you ask us to start straight away and give up "
             "the 14-day right to cancel. Your statutory rights if the service is faulty are not affected.")
PLANS = {'''
S('main.py', 'PLANS = {', MINI_CONST)
S('main.py', '"usd": 100, "credit": 70.00},\n}', '"usd": 100, "credit": 70.00},\n    "1":   {"price": "", "usd": 1,   "credit": MINI_CREDIT, "mini": True},\n}')
S('main.py', '        line_items=[{"price": p["price"], "quantity": 1}],\n',
  '        line_items=[_mini_item() if p.get("mini") else {"price": p["price"], "quantity": 1}],\n')
S('main.py', '        custom_text={"terms_of_service_acceptance": {',
  '        custom_text={**({"submit": {"message": MINI_NOTE}} if p.get("mini") else {}), "terms_of_service_acceptance": {')
S('main.py', '    models = [] if total > 0 else [FREE_MODEL]\n', '    models = _models_for(uid)\n')
S('main.py', '            paid = paid_users()\n', '            paid = paid_users()\n            try:\n                _mini_caps()\n            except Exception as e:\n                log.error("mini xetasi: %s", e)\n')
S('main.py', '    tier = "business" if total >= 69.99 else "pro" if total >= 16.99 else "starter"\n', '    tier = _tier_for(uid)\n')
S('main.py', '_PACKS = {10: ("Starter", 250000),', '_PACKS = {1: ("Studio Mini", 2000000), 10: ("Starter", 250000),')
MINI_FUNCS = '''

# ---- $1 Studio Mini pack (2026-12-19) ----
import datetime as _mini_dt


def _mini_item():
    return {"price_data": {"currency": "usd", "unit_amount": 100,
                           "product_data": {"name": "Velorafy Studio Mini",
                                            "description": "One-time Studio pack: Studio agent, videos up to 1 minute. Non-refundable."}},
            "quantity": 1}


def _credit_of(uid, mini):
    tot = 0.0
    for p in db.billing_payments.find({"user_id": uid}):
        if (int(p.get("usd") or 0) == 1) == mini:
            tot += p["credit"] - p.get("refunded_credit", 0)
    return round(tot, 6)


def _mini_models():
    a = db.agents.find_one({"id": MINI_AGENT_ID}, {"model": 1}) or {}
    return [m for m in dict.fromkeys([a.get("model") or "glm-5.3-flash", FREE_MODEL]) if m]


def _models_for(uid):
    """[] (all models) with a regular pack; the Studio agent's model with only Studio Mini; else the free model."""
    if _credit_of(uid, False) > 0:
        return []
    if _credit_of(uid, True) > 0:
        return _mini_models()
    return [FREE_MODEL]


def _tier_for(uid):
    reg = _credit_of(uid, False)
    if reg >= 69.99:
        return "business"
    if reg >= 16.99:
        return "pro"
    if reg > 0:
        return "starter"
    if db.billing_payments.count_documents({"user_id": uid, "usd": 1}):
        return "mini"
    return "starter"


def _tokens_since(uid, t):
    since = _mini_dt.datetime.utcfromtimestamp(t)
    out = {"prompt": 0, "completion": 0}
    for r in db.transactions.aggregate([
            {"$match": {"user": ObjectId(uid), "createdAt": {"$gte": since}, "tokenType": {"$in": ["prompt", "completion"]}}},
            {"$group": {"_id": "$tokenType", "n": {"$sum": "$rawAmount"}}}]):
        out[r["_id"]] = abs(int(r["n"] or 0))
    return out["prompt"], out["completion"]


def _mini_caps():
    """Close the open Studio Mini packs of a user (budget = spend) once 2M input or 2M output tokens are used."""
    for uid in db.billing_payments.distinct("user_id", {"usd": 1, "mini_closed": {"$exists": False}}):
        pays = [p for p in db.billing_payments.find({"user_id": uid, "usd": 1, "mini_closed": {"$exists": False}})
                if p["credit"] - p.get("refunded_credit", 0) > 0]
        if not pays or _credit_of(uid, False) > 0:
            continue  # refunded, or a regular pack: the normal balance rules apply
        n = len(pays)
        tin, tout = _tokens_since(uid, min(p.get("t") or 0 for p in pays))
        db.billing_payments.update_many({"_id": {"$in": [p["_id"] for p in pays]}}, {"$set": {"mini_used": {"in": tin, "out": tout}}})
        if tin >= n * MINI_IN_TOKENS or tout >= n * MINI_OUT_TOKENS:
            set_customer(uid, get_spend(uid), _mini_models())
            db.billing_payments.update_many({"_id": {"$in": [p["_id"] for p in pays]}}, {"$set": {"mini_closed": time.time()}})
            log.info("studio mini bitdi: %s in=%s out=%s", uid, tin, tout)

'''
S('main.py', '\n# ---- Studio pack for the studio MCP (added by fix-billing-studio.py) ----\n', MINI_FUNCS + '\n# ---- Studio pack for the studio MCP (added by fix-billing-studio.py) ----\n')

# ------------------------------------------------------------------ pricing.html
OK = '<svg class="w-4 h-4 text-emerald-400 mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.4"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>'
NO = '<svg class="w-4 h-4 text-gray-500 mt-0.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.4"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>'
def li(t, yes=True):
    cls = '' if yes else ' class="text-gray-400"'
    return f'<li class="flex items-start gap-2.5">{OK if yes else NO}<span{cls}>{t}</span></li>'
T = {
 'try': 'Try Studio for $1',
 'sub': 'One-minute videos made by the Studio agent with code animation, free stock videos and photos, and sound effects.',
 'only': 'Only the Studio video agent',
 'len': 'Videos up to 1 minute, 720p',
 'what': 'Code animation, stock videos and photos, sound effects',
 'tok': 'Up to 2,000,000 input and 2,000,000 output tokens',
 'noai': 'No AI pictures, AI video, AI music or AI voice',
 'nore': 'Non-refundable',
 'note': 'The $1 pack is non-refundable: when you buy it, you ask us to start straight away and you give up the 14-day right to cancel. Your statutory rights if the service is faulty are not affected.',
 'btn': 'Get Studio Mini',
}
SECTION = f'''  <section id="mini" class="pt-2 pb-6 px-4 sm:px-6 lg:px-8 max-w-6xl mx-auto">
    <div class="rounded-2xl p-6 bg-velo-card border border-velo-border flex flex-col md:flex-row md:items-center gap-6">
      <div class="flex-1">
        <span class="text-xs font-bold uppercase tracking-widest text-emerald-400">Studio Mini</span>
        <h3 class="mt-2 text-2xl font-bold text-white">{T['try']}</h3>
        <p class="mt-2 text-gray-300">{T['sub']}</p>
        <ul class="mt-4 grid sm:grid-cols-2 gap-2.5 text-sm text-gray-200">{li(T['only'])}{li(T['len'])}{li(T['what'])}{li(T['tok'])}{li(T['noai'], False)}{li(T['nore'], False)}</ul>
        <p class="mt-4 text-xs text-gray-400">{T['note']}</p>
      </div>
      <form method="post" action="/billing/checkout" class="md:w-60 shrink-0">
        <input type="hidden" name="plan" value="1">
        <div class="text-4xl font-bold text-white font-mono">$1</div>
        <button type="submit" class="mt-4 w-full py-3 px-4 rounded-xl text-sm font-semibold bg-emerald-600 text-white hover:bg-emerald-500 transition-all">{T['btn']}</button>
      </form>
    </div>
  </section>
'''
S('pricing.html', '  <section id="studio"', SECTION + '  <section id="studio"')

# ------------------------------------------------------------------ legal.py (refunds page, English text)
S('legal.py', 'We do not make partial refunds for packs that have been partly used.</p>',
  'We do not make partial refunds for packs that have been partly used.</p>\n<p>The $1 Studio Mini pack is non-refundable: when you buy it, you ask us to start straight away and you give up the 14-day right to cancel. Section 7 below still applies.</p>')

# ------------------------------------------------------------------ translations
TR = {
 'az': ['Studio-nu $1-a sınayın', 'Studio agentinin kodla animasiya, pulsuz stok video və şəkillər, səs effektləri ilə hazırladığı 1 dəqiqəlik videolar.', 'Yalnız Studio video agenti', '1 dəqiqəyə qədər videolar, 720p', 'Kodla animasiya, stok video və şəkillər, səs effektləri', '2 000 000-a qədər giriş və 2 000 000-a qədər çıxış tokeni', 'AI şəkil, AI video, AI musiqi və AI səs yoxdur', 'Geri qaytarılmır', '$1 paket geri qaytarılmır: onu alanda xidmətin dərhal başlamasını istəyirsiniz və 14 günlük imtina hüququndan keçirsiniz. Xidmət qüsurlu olarsa, qanuni hüquqlarınız qüvvədə qalır.', 'Studio Mini al'],
 'tr': ["Studio'yu $1'a deneyin", 'Studio ajanının kodla animasyon, ücretsiz stok video ve fotoğraflar ve ses efektleriyle hazırladığı 1 dakikalık videolar.', 'Yalnızca Studio video ajanı', '1 dakikaya kadar videolar, 720p', 'Kodla animasyon, stok video ve fotoğraflar, ses efektleri', "2.000.000'a kadar giriş ve 2.000.000'a kadar çıkış token'ı", 'AI görsel, AI video, AI müzik ve AI ses yok', 'İade edilmez', '$1 paket iade edilmez: satın aldığınızda hizmetin hemen başlamasını istemiş ve 14 günlük cayma hakkından vazgeçmiş olursunuz. Hizmet kusurluysa yasal haklarınız saklıdır.', 'Studio Mini al'],
 'ru': ['Попробуйте Studio за $1', 'Видео длиной в одну минуту от агента Studio: анимация кодом, бесплатные стоковые видео и фото, звуковые эффекты.', 'Только видеоагент Studio', 'Видео до 1 минуты, 720p', 'Анимация кодом, стоковые видео и фото, звуковые эффекты', 'До 2 000 000 входных и 2 000 000 выходных токенов', 'Без ИИ-картинок, ИИ-видео, ИИ-музыки и ИИ-озвучки', 'Без возврата', 'Пакет за $1 не подлежит возврату: покупая его, вы просите начать сразу и отказываетесь от 14-дневного права на отказ. Ваши законные права при неисправной работе сервиса сохраняются.', 'Купить Studio Mini'],
 'es': ['Prueba Studio por $1', 'Vídeos de un minuto creados por el agente de Studio con animación por código, vídeos y fotos de stock gratuitos y efectos de sonido.', 'Solo el agente de vídeo Studio', 'Vídeos de hasta 1 minuto, 720p', 'Animación por código, vídeos y fotos de stock, efectos de sonido', 'Hasta 2.000.000 tokens de entrada y 2.000.000 de salida', 'Sin imágenes, vídeo, música ni voz con IA', 'No reembolsable', 'El paquete de $1 no es reembolsable: al comprarlo nos pides empezar de inmediato y renuncias al derecho de desistimiento de 14 días. Tus derechos legales si el servicio falla no se ven afectados.', 'Obtener Studio Mini'],
 'pt': ['Experimente o Studio por $1', 'Vídeos de um minuto feitos pelo agente do Studio com animação por código, vídeos e fotos de banco gratuitos e efeitos sonoros.', 'Apenas o agente de vídeo Studio', 'Vídeos de até 1 minuto, 720p', 'Animação por código, vídeos e fotos de banco, efeitos sonoros', 'Até 2.000.000 tokens de entrada e 2.000.000 de saída', 'Sem imagens, vídeo, música ou voz com IA', 'Não reembolsável', 'O pacote de $1 não é reembolsável: ao comprá-lo, você pede que comecemos imediatamente e abre mão do direito de cancelamento de 14 dias. Seus direitos legais caso o serviço apresente falhas não são afetados.', 'Obter Studio Mini'],
 'fr': ['Essayez Studio pour $1', "Des vidéos d'une minute créées par l'agent Studio avec de l'animation par code, des vidéos et photos de stock gratuites et des effets sonores.", "Uniquement l'agent vidéo Studio", "Vidéos jusqu'à 1 minute, 720p", 'Animation par code, vidéos et photos de stock, effets sonores', "Jusqu'à 2 000 000 tokens en entrée et 2 000 000 en sortie", "Pas d'images, de vidéo, de musique ni de voix IA", 'Non remboursable', "Le pack à $1 n'est pas remboursable : en l'achetant, vous nous demandez de commencer immédiatement et renoncez au droit de rétractation de 14 jours. Vos droits légaux en cas de service défectueux ne sont pas affectés.", 'Obtenir Studio Mini'],
 'de': ['Studio für $1 testen', 'Einminütige Videos vom Studio-Agenten mit Code-Animation, kostenlosen Stock-Videos und -Fotos und Soundeffekten.', 'Nur der Studio-Video-Agent', 'Videos bis zu 1 Minute, 720p', 'Code-Animation, Stock-Videos und -Fotos, Soundeffekte', 'Bis zu 2.000.000 Eingabe- und 2.000.000 Ausgabe-Tokens', 'Keine KI-Bilder, KI-Videos, KI-Musik oder KI-Stimme', 'Nicht erstattungsfähig', 'Das $1-Paket ist nicht erstattungsfähig: Mit dem Kauf bitten Sie uns, sofort zu beginnen, und verzichten auf das 14-tägige Widerrufsrecht. Ihre gesetzlichen Rechte bei einem fehlerhaften Dienst bleiben unberührt.', 'Studio Mini holen'],
 'it': ['Prova Studio a $1', "Video di un minuto creati dall'agente Studio con animazione in codice, video e foto stock gratuiti ed effetti sonori.", "Solo l'agente video Studio", 'Video fino a 1 minuto, 720p', 'Animazione in codice, video e foto stock, effetti sonori', 'Fino a 2.000.000 token in input e 2.000.000 in output', 'Niente immagini, video, musica o voce IA', 'Non rimborsabile', 'Il pacchetto da $1 non è rimborsabile: acquistandolo ci chiedi di iniziare subito e rinunci al diritto di recesso di 14 giorni. I tuoi diritti di legge in caso di servizio difettoso non sono interessati.', 'Ottieni Studio Mini'],
 'ja': ['Studioを$1で試す', 'Studioエージェントが、コードアニメーション、無料のストック動画・写真、効果音で作る1分の動画。', 'Studio動画エージェントのみ', '最大1分、720pの動画', 'コードアニメーション、ストック動画・写真、効果音', '入力2,000,000トークン・出力2,000,000トークンまで', 'AI画像・AI動画・AI音楽・AI音声はなし', '返金不可', '$1パックは返金できません。購入時にすぐ提供を始めるよう依頼し、14日間のキャンセル権を放棄したことになります。サービスに不具合がある場合の法定の権利は影響を受けません。', 'Studio Miniを購入'],
 'ko': ['$1로 Studio 체험하기', 'Studio 에이전트가 코드 애니메이션, 무료 스톡 영상과 사진, 효과음으로 만드는 1분 영상.', 'Studio 영상 에이전트 전용', '최대 1분 비디오, 720p', '코드 애니메이션, 스톡 영상과 사진, 효과음', '입력 2,000,000 토큰, 출력 2,000,000 토큰까지', 'AI 이미지, AI 영상, AI 음악, AI 음성 없음', '환불 불가', '$1 팩은 환불되지 않습니다. 구매 시 즉시 제공을 요청하고 14일 철회권을 포기하게 됩니다. 서비스에 결함이 있을 경우의 법적 권리는 영향을 받지 않습니다.', 'Studio Mini 구매'],
}
KEYS = list(T.values())


def main():
    texts, bad = {}, 0
    for f, old, new in STEPS:
        if f not in texts:
            texts[f] = open(os.path.join(D, f), encoding='utf-8').read()
        c = texts[f].count(old)
        print(f'{c:2d} {f}  {old.strip()[:60]!r}')
        if c != 1:
            bad += 1
        texts[f] = texts[f].replace(old, new, 1)
    # translations: load the module, add the pairs, write it back in the same one-name form
    import importlib.util
    spec = importlib.util.spec_from_file_location('ld', os.path.join(D, 'languages_data.py'))
    ld = importlib.util.module_from_spec(spec); spec.loader.exec_module(ld)
    names = [k for k in vars(ld) if not k.startswith('__')]
    print('languages_data names:', names, 'langs:', sorted(ld.DATA))
    if names != ['DATA'] or set(TR) != set(ld.DATA):
        print('languages_data: unexpected shape'); bad += 1
    for lang, vals in TR.items():
        pairs = ld.DATA[lang]['pairs']
        clash = [k for k in KEYS if k in pairs]
        if clash:
            print(lang, 'already has', clash)
        for k, v in zip(KEYS, vals):
            pairs[k] = v
    newld = 'DATA = ' + repr(ld.DATA) + '\n'
    # existing keys that are inside a new text (could be replaced first, inside the new text)
    inner = sorted({k for k in ld.DATA['az']['pairs'] if k not in KEYS and any(k in t for t in KEYS)})
    print('existing keys inside the new texts:', inner)
    print('problems:', bad)
    if not APPLY:
        return
    if bad:
        sys.exit('NOT WRITTEN')
    texts['languages_data.py'] = newld
    for f, t in texts.items():
        p = os.path.join(D, f)
        open(p + '.new', 'w', encoding='utf-8').write(t)
        if f.endswith('.py'):
            py_compile.compile(p + '.new', doraise=True)
    for f in texts:
        p = os.path.join(D, f)
        shutil.copy2(p, f'{p}.bak-mini-{stamp}')
        os.replace(p + '.new', p)
        print('written', f, f'(backup {f}.bak-mini-{stamp})')


main()
