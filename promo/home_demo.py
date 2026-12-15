
# ---- Studio demo video on the home page (added 2026-12-15) ----
# Wraps build() and register() defined above. Files live in /app/static/demo/.
import re as _demo_re

_DEMO_VER = "1"
_DEMO_VIDEO_LANGS = ("az", "tr", "en")
_DEMO_TXT = {
    "en": ("Demo", "See Studio at work", "Every clip in this video was made with Studio.",
           ("Animated history maps", "Ads with AI images, voice and captions", "Vertical 9:16, ready for Reels, TikTok and Shorts"),
           "Create your first video"),
    "az": ("Demo", "Studio-nu işdə gör", "Bu videodakı kliplərin hamısı Studio-da hazırlanıb.",
           ("Animasiyalı tarixi xəritələr", "AI şəkil, səs və subtitrli reklamlar", "Şaquli 9:16 format: Reels, TikTok və Shorts üçün hazır"),
           "İlk videonu yarat"),
    "tr": ("Demo", "Studio'yu iş başında gör", "Bu videodaki kliplerin hepsi Studio'da hazırlandı.",
           ("Animasyonlu tarih haritaları", "AI görsel, ses ve altyazılı reklamlar", "Dikey 9:16 format: Reels, TikTok ve Shorts için hazır"),
           "İlk videonu oluştur"),
    "ru": ("Демо", "Studio в деле", "Все клипы в этом видео сделаны в Studio.",
           ("Анимированные исторические карты", "Реклама с AI-картинками, голосом и субтитрами", "Вертикальный формат 9:16 для Reels, TikTok и Shorts"),
           "Создать первое видео"),
    "de": ("Demo", "Studio in Aktion", "Alle Clips in diesem Video wurden mit Studio erstellt.",
           ("Animierte Geschichtskarten", "Werbung mit KI-Bildern, Stimme und Untertiteln", "Hochformat 9:16 für Reels, TikTok und Shorts"),
           "Erstes Video erstellen"),
    "fr": ("Démo", "Studio en action", "Tous les clips de cette vidéo ont été créés avec Studio.",
           ("Cartes historiques animées", "Pubs avec images IA, voix et sous-titres", "Format vertical 9:16 pour Reels, TikTok et Shorts"),
           "Créer ma première vidéo"),
    "es": ("Demo", "Studio en acción", "Todos los clips de este video se hicieron con Studio.",
           ("Mapas históricos animados", "Anuncios con imágenes IA, voz y subtítulos", "Formato vertical 9:16 para Reels, TikTok y Shorts"),
           "Crea tu primer video"),
    "pt": ("Demo", "Studio em ação", "Todos os clipes deste vídeo foram feitos no Studio.",
           ("Mapas históricos animados", "Anúncios com imagens de IA, voz e legendas", "Formato vertical 9:16 para Reels, TikTok e Shorts"),
           "Crie seu primeiro vídeo"),
    "it": ("Demo", "Studio all'opera", "Tutte le clip di questo video sono state create con Studio.",
           ("Mappe storiche animate", "Spot con immagini IA, voce e sottotitoli", "Formato verticale 9:16 per Reels, TikTok e Shorts"),
           "Crea il tuo primo video"),
    "ja": ("デモ", "Studioの実力を見る", "この動画のクリップはすべてStudioで作成しました。",
           ("動く歴史地図", "AI画像・音声・字幕付きの広告", "Reels・TikTok・Shorts向けの縦型9:16"),
           "最初の動画を作る"),
    "ko": ("데모", "Studio 실제 작업 보기", "이 영상의 모든 클립은 Studio로 만들었습니다.",
           ("움직이는 역사 지도", "AI 이미지, 음성, 자막이 들어간 광고", "릴스, 틱톡, 쇼츠용 세로 9:16"),
           "첫 영상 만들기"),
}

_DEMO_CSS = (
    "<style>"
    "#demo .dm{display:grid;grid-template-columns:300px 1fr;gap:40px;align-items:center;margin-top:22px}"
    "#demo .dm-f{position:relative;width:300px;aspect-ratio:9/16;border-radius:18px;overflow:hidden;"
    "border:1px solid var(--line);background:#000}"
    "#demo video{display:block;width:100%;height:100%;object-fit:cover}"
    "#demo .dm-sub{color:var(--mut);margin-top:8px;font-size:15px}"
    "#demo ul{list-style:none;margin:0;padding:0}"
    "#demo li{padding:10px 0 10px 26px;position:relative;font-size:16px;border-bottom:1px solid var(--line)}"
    "#demo li:last-child{border-bottom:0}"
    "#demo li:before{content:'';position:absolute;left:0;top:17px;width:10px;height:10px;border-radius:3px;background:#10a37f}"
    "#demo .dm-cta{margin-top:20px}"
    "@media(max-width:760px){#demo .dm{grid-template-columns:1fr;gap:22px}"
    "#demo .dm-f{width:100%;max-width:300px;margin:0 auto}}"
    "</style>"
)

_DEMO_JS = (
    "<script>(function(){var v=document.getElementById('dm-v');if(!v)return;"
    "var rm=window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches;"
    "if(rm||!('IntersectionObserver' in window)){v.setAttribute('controls','');return;}"
    "var io=new IntersectionObserver(function(es){es.forEach(function(e){"
    "if(e.isIntersecting&&e.intersectionRatio>0.4){var p=v.play();if(p&&p.catch)p.catch(function(){v.setAttribute('controls','')});}"
    "else{v.pause();}});},{threshold:[0,0.4,0.8]});io.observe(v);"
    "v.addEventListener('click',function(){if(v.paused)v.play();else v.pause();});"
    "})();</script>"
)


def _demo_section(lang, signup):
    t = _DEMO_TXT.get(lang) or _DEMO_TXT["en"]
    vl = lang if lang in _DEMO_VIDEO_LANGS else "en"
    lab, h2, sub, items, cta = t
    lis = "".join("<li>%s</li>" % _e(i) for i in items)
    return (
        '<div class="w"><section class="sec" id="demo"><div class="lab">%s</div><div>'
        '<h2>%s</h2><p class="dm-sub">%s</p>'
        '<div class="dm"><div class="dm-f"><video id="dm-v" muted playsinline loop preload="none" '
        'poster="/billing/demo/studio-%s.jpg?v=%s" width="720" height="1280" aria-label="%s">'
        '<source src="/billing/demo/studio-%s.mp4?v=%s" type="video/mp4"></video></div>'
        '<div><ul>%s</ul><p class="dm-cta"><a class="btn p" data-auth href="%s">%s</a></p></div></div>'
        '</div></section></div>'
    ) % (_e(lab), _e(h2), _e(sub), vl, _DEMO_VER, _e(h2), vl, _DEMO_VER, lis, _e(signup), _e(cta))


_demo_build_orig = build
_demo_register_orig = register


def build(lang, signup):
    page = _demo_build_orig(lang, signup)
    try:
        marker = '<div class="w"><section class="sec" id="studio">'
        if marker not in page or 'id="demo"' in page:
            return page
        page = page.replace(marker, _demo_section(lang, signup) + marker, 1)
        page = page.replace("</head>", _DEMO_CSS + "</head>", 1)
        page = page.replace("</body>", _DEMO_JS + "</body>", 1)
    except Exception:
        pass
    return page


def register(app):
    _demo_register_orig(app)
    try:
        from starlette.responses import FileResponse, Response

        async def _demo_file(request):
            name = request.path_params.get("name", "")
            m = _demo_re.fullmatch(r"studio-(az|tr|en)\.(mp4|jpg)", name)
            if not m:
                return Response(status_code=404)
            mt = "video/mp4" if m.group(2) == "mp4" else "image/jpeg"
            return FileResponse("/app/static/demo/" + name, media_type=mt,
                                headers={"Cache-Control": "public, max-age=604800"})

        app.add_route("/billing/demo/{name}", _demo_file, methods=["GET", "HEAD"], include_in_schema=False)
    except Exception:
        pass
