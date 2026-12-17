# Velorafy English growth pages (2026-12-17): free browser tools + honest comparisons.
# Served by an outer middleware (like articles.py). Paths: /tools, /tools/<slug>,
# /compare, /compare/<slug>, /tools/sitemap.xml. Nothing here calls a paid API:
# every tool runs in the visitor's browser.
import html as _h
import json as _json

SITE = "https://velorafy.com"
PUBLISHED = "2026-12-17"
CHECKED = "December 17, 2026"

CSS = """*{box-sizing:border-box}
body{margin:0;background:#171717;color:#fff;font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.7}
a{color:#34d399}
header{border-bottom:1px solid #333;background:#171717;position:sticky;top:0;z-index:5}
.bar{max-width:960px;margin:0 auto;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.brand{color:#fff;font-weight:700;font-size:20px;text-decoration:none;display:flex;align-items:center;gap:10px}
.logo{width:32px;height:32px;border-radius:8px;background:#10a37f;display:inline-flex;align-items:center;justify-content:center}
nav{display:flex;flex-wrap:wrap;gap:2px 18px}nav a{color:#d1d5db;text-decoration:none;font-size:14px;padding:8px 0;display:inline-block}
nav a:hover,nav a.on{color:#fff}
main{max-width:820px;margin:0 auto;padding:40px 20px 60px;overflow-wrap:anywhere}
.crumbs{font-size:13px;color:#9ca3af;margin:0 0 14px}.crumbs a{color:#9ca3af}
h1{font-size:34px;margin:0 0 8px;line-height:1.2}
.upd{color:#9ca3af;font-size:14px;margin:0 0 24px}
.lead{font-size:18px;color:#f3f4f6}
h2{font-size:22px;margin:38px 0 10px;line-height:1.3}
h3{font-size:17px;margin:22px 0 6px}
p,li{color:#e5e7eb}
.tool{background:#1f1f1f;border:1px solid #333;border-radius:14px;padding:20px;margin:22px 0}
.tool label{display:block;font-size:14px;color:#d1d5db;margin:12px 0 4px}
.tool input,.tool select,.tool textarea{width:100%;background:#111;border:1px solid #3f3f46;border-radius:8px;color:#fff;padding:10px;font:inherit;font-size:15px}
.tool textarea{min-height:150px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}
@media(max-width:560px){.row{grid-template-columns:1fr}h1{font-size:28px}}
.out{background:#111;border:1px solid #10a37f;border-radius:10px;padding:14px;margin-top:16px;font-size:16px}
.out b{font-size:22px;color:#34d399}
.btn{display:inline-block;background:#0e8c6c;color:#fff;border:0;border-radius:8px;padding:10px 16px;font:inherit;font-size:15px;cursor:pointer;text-decoration:none;margin:12px 8px 0 0}
.btn.alt{background:#333}
.cta{background:#10261f;border:1px solid #10a37f;border-radius:14px;padding:20px;margin:34px 0}
.cta p{margin:0 0 6px}
table{border-collapse:collapse;width:100%;margin:14px 0;font-size:15px;display:block;overflow-x:auto}
th,td{border:1px solid #333;padding:8px 10px;text-align:left;vertical-align:top}
th{background:#1f1f1f}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:14px;margin:20px 0}
.card{display:block;background:#1f1f1f;border:1px solid #333;border-radius:12px;padding:16px;text-decoration:none;color:#fff}
.card:hover{border-color:#10a37f}.card span{display:block;color:#9ca3af;font-size:14px;margin-top:4px}
.vid{max-width:300px;margin:16px 0}.vid video{width:100%;border-radius:12px;border:1px solid #333}
.note{font-size:14px;color:#9ca3af}
footer{border-top:1px solid #333;margin-top:30px}
.foot{max-width:960px;margin:0 auto;padding:24px 20px;font-size:13px;color:#9ca3af}
.foot a{color:#d1d5db;margin-right:14px;text-decoration:none;display:inline-block;padding:4px 0}
"""

LOGO = ('<span class="logo"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" '
        'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4l7 16 7-16"/></svg></span>')

NAV = [("Studio", "/"), ("Free tools", "/tools"), ("Compare", "/compare"),
       ("Pricing", "/billing/pricing"), ("Help", "/help")]
FOOT = [("Pricing", "/billing/pricing"), ("Free tools", "/tools"), ("Compare", "/compare"),
        ("Help", "/help"), ("About", "/about"), ("Terms", "/terms"), ("Privacy", "/privacy"),
        ("Refunds", "/refunds"), ("Cookies", "/cookies")]
LEGAL = ("Velorafy Ltd is registered in England and Wales, company number 16609761. "
         "Registered office: 128 City Road, Islington, London, EC1V 2NX, United Kingdom.")
ORG = {"@type": "Organization", "@id": SITE + "/#org", "name": "Velorafy", "url": SITE + "/",
       "logo": SITE + "/assets/icon-192x192.png"}


def _e(s):
    return _h.escape(s, quote=True)


def _page(path, title, desc, main_html, ld, section, og_type="website"):
    url = SITE + path
    nav = "".join('<a href="%s"%s>%s</a>' % (u, ' class="on"' if u == section else "", _e(t)) for t, u in NAV)
    foot = "".join('<a href="%s">%s</a>' % (u, _e(t)) for t, u in FOOT)
    graph = {"@context": "https://schema.org", "@graph": [ORG] + ld}
    return ("<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\">"
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
            "<title>%s</title><meta name=\"description\" content=\"%s\">"
            "<link rel=\"canonical\" href=\"%s\">"
            "<link rel=\"alternate\" hreflang=\"en\" href=\"%s\"><link rel=\"alternate\" hreflang=\"x-default\" href=\"%s\">"
            "<meta property=\"og:type\" content=\"%s\"><meta property=\"og:title\" content=\"%s\">"
            "<meta property=\"og:description\" content=\"%s\"><meta property=\"og:url\" content=\"%s\">"
            "<meta property=\"og:site_name\" content=\"Velorafy\"><meta property=\"og:image\" content=\"%s/billing/static/og.png\">"
            "<meta name=\"twitter:card\" content=\"summary_large_image\">"
            "<link rel=\"icon\" href=\"/assets/favicon-32x32.png\">"
            "<style>%s</style><script type=\"application/ld+json\">%s</script></head><body>"
            "<header><div class=\"bar\"><a class=\"brand\" href=\"/\">%sVelorafy</a><nav>%s</nav></div></header>"
            "<main>%s</main><footer><div class=\"foot\"><p>%s</p><p>%s</p></div></footer></body></html>"
            ) % (_e(title), _e(desc), url, url, url, og_type, _e(title), _e(desc), url, SITE, CSS,
                 _json.dumps(graph, ensure_ascii=False).replace("</", "<\\/"), LOGO, nav, main_html, foot, _e(LEGAL))


def _crumbs(items):
    html = '<p class="crumbs">' + " / ".join(
        ('<a href="%s">%s</a>' % (u, _e(t)) if u else _e(t)) for t, u in items) + "</p>"
    ld = {"@type": "BreadcrumbList", "itemListElement": [
        {"@type": "ListItem", "position": i + 1, "name": t, "item": SITE + (u or "")}
        for i, (t, u) in enumerate(items) if u is not None or i == len(items) - 1]}
    return html, ld


def _faq(qas):
    html = "<h2>Frequently asked questions</h2>" + "".join(
        "<h3>%s</h3><p>%s</p>" % (_e(q), a) for q, a in qas)
    import re
    ld = {"@type": "FAQPage", "mainEntity": [
        {"@type": "Question", "name": q,
         "acceptedAnswer": {"@type": "Answer", "text": re.sub(r"<[^>]+>", "", a)}} for q, a in qas]}
    return html, ld


CTA = ('<div class="cta"><p><strong>Need the whole video, not just the numbers?</strong></p>'
       '<p>Velorafy Studio writes the script, adds an AI voice, word-by-word captions, stock or AI visuals '
       'and music, then exports a finished video. Packs are one-time payments from $10, with no subscription.</p>'
       '<a class="btn" href="/register">Create a free account</a><a class="btn alt" href="/billing/pricing">See pricing</a></div>')

DEMO = ('<div class="vid"><video src="/billing/demo/studio-en.mp4" poster="/billing/demo/studio-en.jpg" '
        'controls muted playsinline preload="none"></video>'
        '<p class="note">A real 27-second sample made in Velorafy Studio: a map animation and a short ad with AI voice and captions.</p></div>')
DEMO_LD = {"@type": "VideoObject", "name": "Velorafy Studio sample: map animation and short ad",
           "description": "Sample output from Velorafy Studio: an animated history map and a short vertical ad with AI voice and word-by-word captions.",
           "thumbnailUrl": SITE + "/billing/demo/studio-en.jpg", "contentUrl": SITE + "/billing/demo/studio-en.mp4",
           "uploadDate": "2026-12-15", "duration": "PT27S"}


# ---------------------------------------------------------------- tools
TOOLS = []


def _tool(slug, title, desc, h1, lead, ui, js, body, faq, card):
    TOOLS.append(dict(slug=slug, title=title, desc=desc, h1=h1, lead=lead, ui=ui, js=js, body=body,
                      faq=faq, card=card))


_tool(
    "words-to-minutes",
    "Words to Minutes Calculator for Scripts and Voiceovers | Velorafy",
    "Paste a script or enter a word count to see how long it takes to read aloud. Speaking-rate presets for voiceovers, YouTube, TikTok and presentations.",
    "Words to minutes calculator",
    "Find out how long your script will run as a voiceover. Paste the text or type a word count, pick a speaking pace, and get the duration in minutes and seconds.",
    """<div class="tool"><label for="txt">Paste your script (optional)</label>
<textarea id="txt" placeholder="Paste your script here and the word count fills in by itself."></textarea>
<div class="row"><div><label for="wc">Word count</label><input id="wc" type="number" min="0" value="300"></div>
<div><label for="wpm">Speaking pace</label><select id="wpm">
<option value="110">Slow, explainer or tutorial (110 wpm)</option>
<option value="130">Calm narration, documentary (130 wpm)</option>
<option value="150" selected>Average voiceover (150 wpm)</option>
<option value="170">Fast, TikTok and Shorts (170 wpm)</option>
<option value="190">Very fast, ad read (190 wpm)</option></select></div></div>
<div class="out" id="res"></div>
<p class="note">Your text stays in your browser. Nothing is uploaded.</p></div>""",
    """(function(){var t=document.getElementById('txt'),w=document.getElementById('wc'),p=document.getElementById('wpm'),r=document.getElementById('res');
function words(s){var m=s.trim().match(/[\\p{L}\\p{N}'’-]+/gu);return m?m.length:0}
function fmt(sec){sec=Math.round(sec);var m=Math.floor(sec/60),s=sec%60;return m?(m+' min'+(s?' '+s+' s':'')):s+' s'}
function run(){var n=parseInt(w.value||0,10),rate=parseInt(p.value,10),sec=n/rate*60;
r.innerHTML='Reading time: <b>'+fmt(sec)+'</b><br>'+n+' words at '+rate+' words per minute. With 10% for pauses: '+fmt(sec*1.1)+'.'}
t.addEventListener('input',function(){if(t.value.trim()){w.value=words(t.value)}run()});
w.addEventListener('input',run);p.addEventListener('change',run);run()})();""",
    """<h2>How the calculation works</h2>
<p>Duration in seconds = words ÷ words per minute × 60. A 300-word script read at an average voiceover pace of 150 words per minute takes 2 minutes. Real recordings run a little longer because of pauses between sentences, so the calculator also shows the time with 10% added.</p>
<h2>Typical speaking rates</h2>
<table><tr><th>Use</th><th>Words per minute</th><th>300 words takes</th></tr>
<tr><td>Tutorials and explainers</td><td>100 to 120</td><td>2 min 30 s to 3 min</td></tr>
<tr><td>Documentary and history narration</td><td>120 to 140</td><td>about 2 min 15 s</td></tr>
<tr><td>Standard voiceover, audiobooks</td><td>140 to 160</td><td>about 2 min</td></tr>
<tr><td>TikTok, Reels and YouTube Shorts</td><td>160 to 180</td><td>about 1 min 45 s</td></tr>
<tr><td>Radio and TV ad reads</td><td>180 to 200</td><td>about 1 min 30 s</td></tr></table>
<h2>How many words fit in a video?</h2>
<table><tr><th>Video length</th><th>Words at 150 wpm</th><th>Words at 170 wpm</th></tr>
<tr><td>15 seconds</td><td>about 38</td><td>about 43</td></tr>
<tr><td>30 seconds</td><td>about 75</td><td>about 85</td></tr>
<tr><td>60 seconds (Shorts limit)</td><td>about 150</td><td>about 170</td></tr>
<tr><td>3 minutes</td><td>about 450</td><td>about 510</td></tr>
<tr><td>10 minutes</td><td>about 1,500</td><td>about 1,700</td></tr></table>
<p>Languages differ. Spanish and Italian are usually spoken with more syllables per second, German and Finnish words are longer, and Japanese and Chinese are measured in characters rather than words, so treat the result as a starting point and time one test read.</p>""",
    [("How long is a 1,000-word script?", "At an average voiceover pace of 150 words per minute, 1,000 words take about 6 minutes 40 seconds. At a calm documentary pace of 130 words per minute it is closer to 7 minutes 40 seconds."),
     ("How many words is a 60-second YouTube Short?", "About 150 words at a normal pace, or up to 170 words if the voice is fast. Leave a second or two at the end for the call to action."),
     ("Do AI voices read faster than people?", "Most AI text-to-speech voices default to about 150 to 170 words per minute. Many tools, including Velorafy Studio, let you slow the voice down or speed it up."),
     ("Is my script uploaded anywhere?", "No. The word count and timing are calculated in your browser.")],
    "Script length and voiceover time from a word count.")

_tool(
    "aspect-ratio-calculator",
    "Video Aspect Ratio Calculator: 16:9, 9:16, 4:5, 1:1 | Velorafy",
    "Calculate width or height for any aspect ratio and get the exact resolution for YouTube, TikTok, Instagram Reels, Shorts and more.",
    "Video aspect ratio calculator",
    "Enter a width or a height and pick a ratio to get the matching resolution. Or enter both to find the ratio of an existing video.",
    """<div class="tool"><label for="ar">Aspect ratio</label><select id="ar">
<option value="16:9">16:9, YouTube and landscape video</option><option value="9:16" selected>9:16, TikTok, Reels and Shorts</option>
<option value="4:5">4:5, Instagram and Facebook feed</option><option value="1:1">1:1, square</option>
<option value="4:3">4:3, classic TV and presentations</option><option value="21:9">21:9, cinematic widescreen</option>
<option value="2:3">2:3, Pinterest</option><option value="custom">Custom</option></select>
<div class="row" id="cr" style="display:none"><div><label for="cw">Ratio width</label><input id="cw" type="number" min="1" value="3"></div><div><label for="ch">Ratio height</label><input id="ch" type="number" min="1" value="2"></div></div>
<div class="row"><div><label for="w">Width (px)</label><input id="w" type="number" min="1" value="1080"></div>
<div><label for="h">Height (px)</label><input id="h" type="number" min="1" placeholder="calculated"></div></div>
<div class="out" id="res"></div>
<p class="note">Type in the width to calculate the height, or in the height to calculate the width. Values round to even numbers because most video encoders need them.</p></div>""",
    """(function(){var a=document.getElementById('ar'),w=document.getElementById('w'),h=document.getElementById('h'),r=document.getElementById('res'),cr=document.getElementById('cr'),cw=document.getElementById('cw'),ch=document.getElementById('ch'),last='w';
function ratio(){if(a.value==='custom'){return [parseFloat(cw.value)||1,parseFloat(ch.value)||1]}var p=a.value.split(':');return [+p[0],+p[1]]}
function even(x){return Math.max(2,Math.round(x/2)*2)}
function gcd(x,y){return y?gcd(y,x%y):x}
function run(){cr.style.display=a.value==='custom'?'grid':'none';var q=ratio();
if(last==='w'&&w.value){h.value=even(w.value*q[1]/q[0])}else if(last==='h'&&h.value){w.value=even(h.value*q[0]/q[1])}
var W=parseInt(w.value||0,10),H=parseInt(h.value||0,10);if(!W||!H){r.innerHTML='';return}var g=gcd(W,H);
r.innerHTML='Resolution: <b>'+W+' × '+H+'</b><br>Exact ratio '+(W/g)+':'+(H/g)+' ('+(W/H).toFixed(3)+'). '+(W*H/1e6).toFixed(2)+' megapixels per frame.'}
w.addEventListener('input',function(){last='w';run()});h.addEventListener('input',function(){last='h';run()});
[a,cw,ch].forEach(function(e){e.addEventListener('input',run);e.addEventListener('change',run)});run()})();""",
    """<h2>Standard resolutions by platform</h2>
<table><tr><th>Platform and format</th><th>Ratio</th><th>Recommended size</th></tr>
<tr><td>YouTube video</td><td>16:9</td><td>1920 × 1080 (Full HD), 3840 × 2160 (4K)</td></tr>
<tr><td>YouTube Shorts</td><td>9:16</td><td>1080 × 1920</td></tr>
<tr><td>TikTok</td><td>9:16</td><td>1080 × 1920</td></tr>
<tr><td>Instagram Reels and Stories</td><td>9:16</td><td>1080 × 1920</td></tr>
<tr><td>Instagram and Facebook feed</td><td>4:5</td><td>1080 × 1350</td></tr>
<tr><td>Square posts, LinkedIn</td><td>1:1</td><td>1080 × 1080</td></tr>
<tr><td>Pinterest video pin</td><td>2:3</td><td>1000 × 1500</td></tr></table>
<h2>The formula</h2>
<p>Height = width × ratio height ÷ ratio width. For a 1080-pixel-wide 9:16 video: 1080 × 16 ÷ 9 = 1920. Width = height × ratio width ÷ ratio height.</p>
<h2>Turning one video into every format</h2>
<p>Cropping a 16:9 video to 9:16 keeps only about a third of the frame, so faces and captions can fall off the edge. Velorafy Studio resizes a video between 16:9, 9:16, 4:5 and 1:1 and keeps captions inside the safe area, which helps when one recording has to go to YouTube, TikTok and Instagram.</p>""",
    [("What size is a 9:16 video?", "The standard is 1080 × 1920 pixels. 720 × 1280 is also 9:16 and is fine for drafts and smaller files."),
     ("Is 1080 × 1350 the same as 4:5?", "Yes. 1080 ÷ 1350 = 0.8, which is exactly 4:5. It is the tallest ratio Instagram shows in the feed."),
     ("Why should width and height be even numbers?", "The H.264 and H.265 codecs used by almost every platform store colour at half resolution, so odd sizes are padded or rejected. The calculator rounds to even numbers for that reason."),
     ("What ratio is 2560 × 1080?", "It is about 21:9 (exactly 64:27), used for ultrawide monitors and cinematic video.")],
    "Exact sizes for 16:9, 9:16, 4:5, 1:1 and custom ratios.")

_tool(
    "video-file-size-calculator",
    "Video File Size and Bitrate Calculator | Velorafy",
    "Estimate video file size from bitrate and duration, or find the bitrate you need to hit a size limit. Includes recommended bitrates for 720p, 1080p and 4K.",
    "Video file size and bitrate calculator",
    "Work out how big a video file will be, or which bitrate keeps it under an upload limit.",
    """<div class="tool"><div class="row"><div><label for="mode">I want to</label><select id="mode">
<option value="size">Find the file size</option><option value="rate">Find the bitrate for a size limit</option></select></div>
<div><label for="dur">Duration (minutes)</label><input id="dur" type="number" min="0" step="0.1" value="10"></div></div>
<div class="row"><div id="vb"><label for="vr">Video bitrate (Mbps)</label><input id="vr" type="number" min="0" step="0.1" value="8"></div>
<div id="lim" style="display:none"><label for="mb">Size limit (MB)</label><input id="mb" type="number" min="1" value="500"></div>
<div><label for="ab">Audio bitrate (kbps)</label><input id="ab" type="number" min="0" value="128"></div></div>
<div class="out" id="res"></div></div>""",
    """(function(){var m=document.getElementById('mode'),d=document.getElementById('dur'),v=document.getElementById('vr'),a=document.getElementById('ab'),mb=document.getElementById('mb'),r=document.getElementById('res'),vb=document.getElementById('vb'),lim=document.getElementById('lim');
function run(){var sec=(parseFloat(d.value)||0)*60,aud=(parseFloat(a.value)||0)/1000;vb.style.display=m.value==='size'?'block':'none';lim.style.display=m.value==='rate'?'block':'none';if(!sec){r.innerHTML='';return}
if(m.value==='size'){var tot=(parseFloat(v.value)||0)+aud,MB=tot*sec/8;r.innerHTML='Estimated file size: <b>'+(MB>=1000?(MB/1000).toFixed(2)+' GB':MB.toFixed(0)+' MB')+'</b><br>'+tot.toFixed(2)+' Mbps total for '+(sec/60).toFixed(1)+' minutes.'}
else{var mx=(parseFloat(mb.value)||0)*8/sec-aud;r.innerHTML=mx>0?'Maximum video bitrate: <b>'+mx.toFixed(2)+' Mbps</b><br>Use about '+(mx*0.95).toFixed(2)+' Mbps to leave room for the container overhead.':'The limit is too small for this duration and audio bitrate.'}}
[m,d,v,a,mb].forEach(function(e){e.addEventListener('input',run);e.addEventListener('change',run)});run()})();""",
    """<h2>The formula</h2>
<p>File size in megabytes = (video bitrate + audio bitrate in Mbps) × duration in seconds ÷ 8. A 10-minute video at 8 Mbps with 128 kbps audio is (8 + 0.128) × 600 ÷ 8 ≈ 610 MB. Containers add about 1 to 2% on top.</p>
<h2>Recommended bitrates (H.264, 30 fps)</h2>
<table><tr><th>Resolution</th><th>Typical upload bitrate</th><th>Size per minute</th></tr>
<tr><td>720p</td><td>5 Mbps</td><td>about 38 MB</td></tr>
<tr><td>1080p</td><td>8 Mbps</td><td>about 60 MB</td></tr>
<tr><td>1440p</td><td>16 Mbps</td><td>about 120 MB</td></tr>
<tr><td>4K</td><td>35 to 45 Mbps</td><td>about 260 to 340 MB</td></tr></table>
<p>These are common upload targets for 30 frames per second. At 60 fps use roughly one and a half times as much. Platforms re-encode what you upload, so a higher bitrate than this rarely looks better after upload.</p>""",
    [("How big is a 1-hour 1080p video?", "At 8 Mbps video and 128 kbps audio, about 3.7 GB."),
     ("What bitrate fits a 10-minute video under 100 MB?", "About 1.2 Mbps of video with 128 kbps audio. That works for 720p talking-head video but will look soft for fast motion."),
     ("Does the frame rate change file size?", "Only through the bitrate. If you keep the bitrate the same, 60 fps and 30 fps give the same file size, but 60 fps needs more bitrate to look as sharp.")],
    "File size from bitrate, or bitrate for an upload limit.")

_tool(
    "srt-vtt-converter",
    "SRT to VTT Converter and Subtitle Shifter (Free) | Velorafy",
    "Convert SRT subtitles to WebVTT or WebVTT to SRT, and shift every caption earlier or later. Runs in your browser, no upload.",
    "SRT ⇄ VTT converter and subtitle time shifter",
    "Paste subtitles, choose the format you need, shift the timing if the captions are early or late, then copy or download the result.",
    """<div class="tool"><label for="src">Subtitles (SRT or VTT)</label>
<textarea id="src" placeholder="1&#10;00:00:01,000 --> 00:00:03,500&#10;Hello and welcome."></textarea>
<div class="row"><div><label for="to">Convert to</label><select id="to"><option value="vtt">WebVTT (.vtt)</option><option value="srt">SubRip (.srt)</option></select></div>
<div><label for="sh">Shift timing (seconds, negative = earlier)</label><input id="sh" type="number" step="0.1" value="0"></div></div>
<button class="btn" id="go" type="button">Convert</button><button class="btn alt" id="dl" type="button">Download</button>
<label for="out">Result</label><textarea id="out" readonly></textarea>
<p class="note" id="msg">Your file never leaves your browser.</p></div>""",
    """(function(){var s=document.getElementById('src'),to=document.getElementById('to'),sh=document.getElementById('sh'),o=document.getElementById('out'),msg=document.getElementById('msg');
var re=/(\\d{1,2}:)?(\\d{1,2}):(\\d{2})[,.](\\d{1,3})/g;
function ms(m){var p=m.replace(',','.').split(':');var h=p.length===3?+p[0]:0,mi=+p[p.length-2],se=parseFloat(p[p.length-1]);return Math.round(((h*60+mi)*60+se)*1000)}
function tc(x,sep){x=Math.max(0,x);var h=Math.floor(x/3600000),m=Math.floor(x%3600000/60000),se=Math.floor(x%60000/1000),f=x%1000;function z(n,l){n=String(n);while(n.length<l)n='0'+n;return n}return z(h,2)+':'+z(m,2)+':'+z(se,2)+sep+z(f,3)}
function conv(){var shift=Math.round((parseFloat(sh.value)||0)*1000),sep=to.value==='srt'?',':'.';var txt=s.value.replace(/\\r/g,'').replace(/^\\uFEFF?WEBVTT[^\\n]*\\n+/,'');
var blocks=txt.split(/\\n{2,}/),outb=[],n=0;blocks.forEach(function(b){var lines=b.split('\\n').filter(function(l){return l!==''});var i=lines.findIndex(function(l){return l.indexOf('-->')>-1});if(i<0)return;
var t=lines[i].split('-->');var a=t[0].trim().match(/[\\d:.,]+/),e=t[1].trim().match(/[\\d:.,]+/);if(!a||!e)return;n++;
var line=tc(ms(a[0])+shift,sep)+' --> '+tc(ms(e[0])+shift,sep);var text=lines.slice(i+1).join('\\n');outb.push((to.value==='srt'?n+'\\n':'')+line+'\\n'+text)});
o.value=(to.value==='vtt'?'WEBVTT\\n\\n':'')+outb.join('\\n\\n')+'\\n';msg.textContent=n?n+' captions converted. Your file never leaves your browser.':'No captions found. Check that the text has timing lines with -->.'}
document.getElementById('go').addEventListener('click',conv);
document.getElementById('dl').addEventListener('click',function(){if(!o.value)conv();var b=new Blob([o.value],{type:'text/plain'}),u=URL.createObjectURL(b),l=document.createElement('a');l.href=u;l.download='subtitles.'+to.value;document.body.appendChild(l);l.click();l.remove();setTimeout(function(){URL.revokeObjectURL(u)},1000)})})();""",
    """<h2>SRT and VTT: what is different</h2>
<table><tr><th></th><th>SRT (SubRip)</th><th>VTT (WebVTT)</th></tr>
<tr><td>First line</td><td>none</td><td><code>WEBVTT</code></td></tr>
<tr><td>Cue numbers</td><td>required</td><td>optional</td></tr>
<tr><td>Milliseconds separator</td><td>comma, <code>00:00:01,500</code></td><td>dot, <code>00:00:01.500</code></td></tr>
<tr><td>Styling and position</td><td>very limited</td><td>supported</td></tr>
<tr><td>Used by</td><td>YouTube, Premiere, VLC, most editors</td><td>HTML5 video players, Vimeo, web apps</td></tr></table>
<h2>Fixing captions that are out of sync</h2>
<p>If every caption shows up too late, enter a negative number such as -0.5 to move them all half a second earlier. If they show up too early, use a positive number. The shift applies to the start and end of every cue, and times never go below zero.</p>
<h2>Making captions in the first place</h2>
<p>Velorafy Studio transcribes the voice in a video and burns word-by-word captions into it.</p>""",
    [("Can YouTube use VTT files?", "Yes. YouTube accepts both SRT and WebVTT uploads."),
     ("Will the converter keep line breaks and italics?", "Yes. The caption text is copied as it is, including line breaks and simple tags like <i>."),
     ("Is there a file size limit?", "No fixed limit. Everything runs in your browser, so very long files depend only on your device.")],
    "Convert SRT and WebVTT and fix out-of-sync captions.")


# ---------------------------------------------------------------- comparisons
VEL = {
    "price": "One-time packs: $10, $30 or $100. No subscription, credit valid 12 months",
    "length": "Up to 5 min (Starter), 15 min (Pro), 30 min (Business) per video",
    "res": "720p on Starter, 1080p on Pro and Business",
    "ai": "AI video, AI images, AI voice and AI music from one shared credit",
    "clips": "Long video to short clips: videos up to 30, 60 or 90 min by pack",
    "extra": "Word-by-word captions, stock library, 312 sound effects, thumbnails and map animations without using AI credit",
    "post": "Posting and scheduling to social accounts on Pro and Business",
    "chat": "Includes a chat workspace with many AI models",
}

COMPARES = [
    dict(slug="velorafy-vs-invideo", name="InVideo AI",
         title="Velorafy vs InVideo AI (2026): Pricing and Features",
         desc="Velorafy and InVideo AI compared: one-time credit packs vs monthly plans, video length, AI voice, captions, clips and social posting.",
         lead="InVideo AI is one of the most used AI video generators. Velorafy Studio does a similar job with one-time credit packs instead of a monthly subscription. Here is how they compare.",
         rows=[("Pricing model", VEL["price"], "Monthly or annual subscription. Plans listed at $20 (Plus), $100 (Max), $200 (Generative) and $1,000 (Elite) per month"),
               ("Free option", "Free account with a small chat allowance; Studio needs a pack", "See InVideo's pricing page"),
                              ("AI generation", VEL["ai"], "AI video generation; allowance depends on the plan"),
                              ("Extras without extra cost", VEL["extra"], "See InVideo's pricing page"),
               ("Other", VEL["chat"], "Focused on video")],
         src=[("InVideo FAQ on plans (updated September 9, 2026)", "https://invideo.io/faq/which-invideo-pricing-plan-is-best-for-ai-video-creators/")],
         pick_them="You make videos every week, so a monthly plan pays off, and you want a tool that does only video.",
         pick_us="You make videos in bursts and don't want another subscription, or you also need clips from long videos, map animations and social posting in the same place.",
         faq=[("Is Velorafy cheaper than InVideo?", "For occasional use, usually yes, because a $10 or $30 pack is paid once and lasts 12 months, while InVideo's paid plans start at $20 a month. If you produce video every day, compare how many minutes each option gives you for your budget."),
              ("Can Velorafy make long YouTube videos like InVideo?", "Yes. Studio makes videos up to 15 minutes on the Pro pack and up to 30 minutes on the Business pack, with AI voice, captions and visuals."),
              ]),
    dict(slug="velorafy-vs-pictory", name="Pictory",
         title="Velorafy vs Pictory (2026): Pricing and Minutes Compared",
         desc="Velorafy vs Pictory: one-time credit packs vs monthly plans, video minutes, AI voices, captions and clips from long videos, checked December 2026.",
         lead="Pictory turns scripts, articles and long videos into short videos. Velorafy Studio covers the same jobs and adds AI video, music and social posting, paid once instead of monthly.",
         rows=[("Pricing model", VEL["price"], "Starter $29/month ($25 billed yearly), Professional $59/month ($35 billed yearly), Teams $199/month ($119 billed yearly)"),
               ("Free option", "Free account with a small chat allowance; Studio needs a pack", "14-day trial: 3 videos, up to 10 minutes in total"),
               ("Video minutes", VEL["length"], "Up to 30 min a month (Starter), 90 min (Professional), 300 min (Teams)"),
                              ("AI generation", VEL["ai"], "AI credits: 2,000, 6,000 or 18,000 a month by plan"),
               ("Long video to clips", VEL["clips"], "Yes, a core feature"),
               ("Extras without extra cost", VEL["extra"], "See Pictory's pricing page")],
         src=[("Pictory pricing page, checked " + CHECKED, "https://pictory.ai/pricing")],
         pick_them="You publish every month and want a tool built mainly around turning scripts, articles and long videos into stock-footage videos.",
         pick_us="You want one payment instead of $29 to $59 every month, AI-generated video and music as well as stock footage, and posting to your social accounts from the same place.",
         faq=[("How does Velorafy compare to Pictory on price?", "Pictory's cheapest monthly plan is $29 a month. Velorafy's Pro pack is $30 once and is valid for 12 months, with videos up to 15 minutes each. If you need hundreds of minutes every month, Pictory's Teams plan may suit a team better."),
              ("Can Velorafy turn a long video into clips like Pictory?", "Yes. Studio cuts long videos and podcasts into short clips with captions. The maximum source length is 30, 60 or 90 minutes depending on the pack."),
              ("Which has better captions?", "Both add captions automatically. Velorafy burns word-by-word captions into the video, and captions are included in every pack.")]),
    dict(slug="velorafy-vs-opusclip", name="OpusClip",
         title="Velorafy vs OpusClip (2026): Clipping and Pricing",
         desc="Velorafy vs OpusClip for turning long videos into shorts: pricing, clip limits, captions, AI video and social posting, checked December 2026.",
         lead="OpusClip is built for one job: cutting long videos into viral shorts. Velorafy Studio does clipping too, and also makes new videos from a prompt. Here is the difference.",
         rows=[("Pricing model", VEL["price"], "Starter $15/month (150 credits), Pro $29/month or $14.50/month billed yearly (3,600 credits a year)"),
               ("Free option", "Free account with a small chat allowance; Studio needs a pack", "60 credits a month, watermark, downloads kept 3 days"),
               ("Long video to clips", VEL["clips"], "Yes, the core product"),
               ("Making new videos from a prompt", "Yes: script, AI voice, visuals, music and captions", "No, it works from existing footage"),
               ("Captions", "Word-by-word captions without using AI credit", "Animated captions"),
               ("AI generation", VEL["ai"], "See OpusClip's pricing page")],
         src=[("OpusClip pricing page, checked " + CHECKED, "https://opus.pro/pricing")],
         pick_them="You clip podcasts or streams every week and want a tool that does only that.",
         pick_us="You clip long videos sometimes and also need to make new videos from scratch, and you prefer paying once over $15 to $29 a month.",
         faq=[("Is Velorafy a good OpusClip alternative?", "For creators who clip occasionally and also make original videos, yes. For agencies clipping many hours of podcasts every day, a dedicated clipping tool with a monthly plan can be simpler."),
              ("How long can the source video be?", "Up to 30 minutes on Starter, 1 hour on Pro and 90 minutes on Business.")
              ]),
]


def _compare_html(c):
    rows = "".join("<tr><td>%s</td><td>%s</td><td>%s</td></tr>" % (_e(a), _e(b), _e(d)) for a, b, d in c["rows"])
    src = "".join('<li><a href="%s" rel="nofollow noopener">%s</a></li>' % (_e(u), _e(t)) for t, u in c["src"])
    return ("<h2>Side by side</h2><table><tr><th>Feature</th><th>Velorafy Studio</th><th>%s</th></tr>%s</table>"
            "<p class=\"note\">%s prices and limits come from its own pages, checked on %s. They change often, so check before you buy.</p>"
            "<h2>See what Velorafy Studio makes</h2>%s"
            "<h2>Which one to choose</h2><h3>Choose %s if</h3><p>%s</p><h3>Choose Velorafy if</h3><p>%s</p>"
            "<h2>Sources</h2><ul>%s<li><a href=\"/billing/pricing\">Velorafy pricing</a></li></ul>"
            ) % (_e(c["name"]), rows, _e(c["name"]), CHECKED, DEMO, _e(c["name"]), _e(c["pick_them"]), _e(c["pick_us"]), src)


# ---------------------------------------------------------------- build
PAGES = {}


def _build():
    # tools
    for t in TOOLS:
        path = "/tools/" + t["slug"]
        ch, cld = _crumbs([("Home", "/"), ("Free tools", "/tools"), (t["h1"], None)])
        fh, fld = _faq(t["faq"])
        others = "".join('<a class="card" href="/tools/%s">%s<span>%s</span></a>' % (o["slug"], _e(o["h1"]), _e(o["card"]))
                         for o in TOOLS if o is not t)
        main = (ch + "<h1>%s</h1><p class=\"upd\">Free · runs in your browser · updated %s</p><p class=\"lead\">%s</p>%s%s%s%s"
                "<h2>More free tools</h2><div class=\"cards\">%s</div><script>%s</script>"
                ) % (_e(t["h1"]), CHECKED, _e(t["lead"]), t["ui"], t["body"], CTA, fh, others, t["js"])
        app = {"@type": "WebApplication", "name": t["h1"], "url": SITE + path, "applicationCategory": "MultimediaApplication",
               "operatingSystem": "Any (web browser)", "isAccessibleForFree": True,
               "offers": {"@type": "Offer", "price": "0", "priceCurrency": "USD"}, "publisher": {"@id": SITE + "/#org"}}
        PAGES[path] = _page(path, t["title"], t["desc"], main, [app, cld, fld], "/tools")
    ch, cld = _crumbs([("Home", "/"), ("Free tools", None)])
    cards = "".join('<a class="card" href="/tools/%s">%s<span>%s</span></a>' % (t["slug"], _e(t["h1"]), _e(t["card"])) for t in TOOLS)
    PAGES["/tools"] = _page("/tools", "Free Video Tools: Calculators and Subtitle Converter | Velorafy",
                            "Free browser-based tools for video creators: words to minutes, aspect ratio, file size and bitrate, SRT to VTT. No sign-up, nothing uploaded.",
                            ch + "<h1>Free video tools</h1><p class=\"lead\">Small tools for planning and finishing videos. They run in your browser, need no account and upload nothing.</p>"
                            "<div class=\"cards\">%s</div>%s" % (cards, CTA),
                            [cld, {"@type": "CollectionPage", "name": "Free video tools", "url": SITE + "/tools"}], "/tools")
    # comparisons
    for c in COMPARES:
        path = "/compare/" + c["slug"]
        h1 = "Velorafy vs %s" % c["name"]
        ch, cld = _crumbs([("Home", "/"), ("Compare", "/compare"), (h1, None)])
        fh, fld = _faq(c["faq"])
        others = "".join('<a class="card" href="/compare/%s">Velorafy vs %s</a>' % (o["slug"], _e(o["name"])) for o in COMPARES if o is not c)
        main = (ch + "<h1>%s</h1><p class=\"upd\">Updated %s</p><p class=\"lead\">%s</p>%s%s%s<h2>Other comparisons</h2><div class=\"cards\">%s</div>"
                ) % (_e(h1), CHECKED, _e(c["lead"]), _compare_html(c), CTA, fh, others)
        art = {"@type": "Article", "headline": h1 + " (2026)", "datePublished": PUBLISHED, "dateModified": PUBLISHED,
               "author": {"@id": SITE + "/#org"}, "publisher": {"@id": SITE + "/#org"}, "mainEntityOfPage": SITE + path}
        PAGES[path] = _page(path, c["title"], c["desc"], main, [art, cld, fld, DEMO_LD], "/compare", "article")
    ch, cld = _crumbs([("Home", "/"), ("Compare", None)])
    cards = "".join('<a class="card" href="/compare/%s">Velorafy vs %s<span>%s</span></a>' % (c["slug"], _e(c["name"]), _e(c["desc"][:90] + "…")) for c in COMPARES)
    PAGES["/compare"] = _page("/compare", "Velorafy vs InVideo, Pictory and OpusClip | Velorafy",
                              "Honest comparisons of Velorafy Studio with InVideo AI, Pictory and OpusClip: pricing, video length, clips, captions and posting.",
                              ch + "<h1>Compare Velorafy</h1><p class=\"lead\">How Velorafy Studio compares with other AI video tools, with prices taken from their own pages and the cases where the other tool is the better pick.</p>"
                              "<div class=\"cards\">%s</div>%s" % (cards, CTA),
                              [cld, {"@type": "CollectionPage", "name": "Compare Velorafy", "url": SITE + "/compare"}], "/compare")


_build()
ALL_URLS = [SITE + p for p in PAGES]
SITEMAP = ('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
           + "".join("<url><loc>%s</loc><lastmod>%s</lastmod></url>\n" % (u, PUBLISHED) for u in ALL_URLS)
           + "</urlset>\n")

_FOOT_LINK = '<p><a href="/tools">Free video tools</a> · <a href="/compare">Compare Velorafy</a></p>'
_EN_PAGES = {"/about", "/help", "/models", "/terms", "/privacy", "/refunds", "/cookies", "/multi-model-ai-chat", "/affiliate-terms"}


def register(app):
    from starlette.responses import HTMLResponse, Response

    @app.middleware("http")
    async def en_growth_pages(request, call_next):
        path = request.url.path
        if path == "/tools/sitemap.xml":
            return Response(SITEMAP, media_type="application/xml", headers={"Cache-Control": "public, max-age=3600"})
        if path.startswith("/tools") or path.startswith("/compare"):
            p = path.rstrip("/") or "/"
            page = PAGES.get(p)
            if page is not None:
                if p != path:
                    return Response(status_code=301, headers={"Location": p})
                return HTMLResponse(page, headers={"Cache-Control": "public, max-age=600"})
        response = await call_next(request)
        if (path not in _EN_PAGES or request.method != "GET" or response.status_code != 200
                or "text/html" not in response.headers.get("content-type", "")
                or response.headers.get("content-encoding")):
            return response
        body = b""
        async for chunk in response.body_iterator:
            body += chunk
        headers = dict(response.headers)
        headers.pop("content-length", None)
        try:
            text = body.decode("utf-8")
            if "</footer>" in text and 'href="/tools"' not in text:
                i = text.rfind("</footer>")
                text = text[:i] + _FOOT_LINK + text[i:]
                body = text.encode("utf-8")
        except Exception:
            pass
        return Response(body, status_code=200, headers=headers)
