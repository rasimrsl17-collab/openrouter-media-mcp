"""Render the three vertical Shorts (1080x1920, 30 fps) with burned-in captions.

usage: python3 -I shorts.py AUDIO_DIR OUT_DIR [short1_aral short2_uzbekistan short3_kazakhstan]
"""
import sys, os, json, math
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engine import *
from engine import _polys
from script_data import SHORTS
from shapely.affinity import translate

W, H = 1080, 1920
AUDIO, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)
DUR = json.load(open(os.path.join(AUDIO, "durations.json"), encoding="utf-8"))

F_TOP = font(70, "ExtraBold"); F_CAP = font(66, "ExtraBold"); F_L = font(44, "Bold"); F_LS = font(36, "SemiBold")
F_BIG = font(120, "ExtraBold"); F_MED = font(52, "Bold"); F_CR = font(24, "Medium"); F_YEAR = font(150, "ExtraBold")
CAP_Y = 1480

def seg_times(key):
    segs = SHORTS[key]
    out, t = [], 0.35
    for k, txt in segs:
        d = DUR[k] + 0.15
        out.append((k, txt, t, d))
        t += d
    return out, t + 0.8

def captions(ov, segs, t):
    for k, txt, t0, d in segs:
        if not (t0 <= t < t0 + d):
            continue
        words = txt.split()
        groups, cur = [], []
        for w in words:
            cur.append(w)
            if len(" ".join(cur)) > 16 or w.endswith((".", ",", "?")):
                groups.append(" ".join(cur)); cur = []
        if cur:
            groups.append(" ".join(cur))
        total = sum(len(g) + 4 for g in groups)
        acc = t0
        for g in groups:
            gd = (d - 0.15) * (len(g) + 4) / total
            if acc <= t < acc + gd or g is groups[-1] and t >= acc:
                s = (t - acc) / 0.12
                a = min(1.0, s)
                label(ov, g, (W / 2, CAP_Y), F_CAP, a, color=WHITE, halo=(0, 0, 0), sw=8)
                break
            acc += gd

def top_text(ov, s, a, y=170, color=WHITE):
    size = 70
    f = F_TOP
    while text_size(f, s)[0] > W - 90 and size > 40:
        size -= 2
        f = font(size, "ExtraBold")
    label(ov, s, (W / 2, y), f, a, color=color, halo=(0, 0, 0), sw=8)

def credit(ov, approx=False):
    s = "Map data: Natural Earth" + ("  ·  shorelines approximate" if approx else "")
    label(ov, s, (W / 2, H - 60), F_CR, 0.8, anchor="ms", sw=2)

def render(key, fn):
    segs, T = seg_times(key)
    n = int(round(T * FPS))
    enc = Encoder(os.path.join(OUT, f"{key}.mp4"), W, H)
    for i in range(n):
        enc.write(fn(i / FPS, T, segs))
    enc.close()
    # audio: voice segments placed at their start times
    inputs, filt = [], []
    for j, (k, txt, t0, d) in enumerate(segs):
        inputs += ["-i", os.path.join(AUDIO, f"{k}.wav")]
        filt.append(f"[{j}:a]adelay={int(t0*1000)}|{int(t0*1000)}[a{j}]")
    mix = "".join(f"[a{j}]" for j in range(len(segs)))
    filt.append(f"{mix}amix=inputs={len(segs)}:normalize=0,apad=whole_dur={T},atrim=0:{T}[a]")
    wav = os.path.join(OUT, f"{key}_voice.wav")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", *inputs, "-filter_complex", ";".join(filt),
                    "-map", "[a]", "-ar", "48000", "-ac", "1", wav], check=True)
    return T

def seg_at(segs, t):
    for idx, (k, txt, t0, d) in enumerate(segs):
        if t < t0 + d:
            return idx, (t - t0) / d
    return len(segs) - 1, 1.0

# ---------- Short 1: Aral, 60 years ----------
def short1():
    world = World(60, 45, (-10, 0, 150, 82), "long2")
    water = AralWater(world); water.calibrate()
    x, y = world.p(60.05, 45.05)
    cam = Camera(W, H, x, y, 420)
    bkey = {}
    def fn(t, T, segs):
        if "b" not in bkey:
            bkey["b"] = draw_base(world, cam, focus=("Kazakhstan", "Uzbekistan"))
        s1 = segs[1]; s3 = segs[2]
        k = ramp(t, s1[2] + 0.3, s3[2] + s3[3] - 0.3)
        yr = 1960 + 54 * k
        img = water.composite(bkey["b"], cam, year=yr, salty=k, outline1960=0.7 * k)
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        top_text(ov, "60 YEARS IN 30 SECONDS", ramp(t, 0.0, 0.4), y=150)
        label(ov, f"{int(round(yr))}", (W / 2, 330), F_YEAR, 1.0, color=AMBER, halo=(0, 0, 0), sw=8)
        idx, f = seg_at(segs, t)
        if idx == 3:
            a = ramp(f, 0.05, 0.2)
            px = cam.to_px(world.p(60.85, 46.5)); label(ov, "saved by a dam", (px[0], px[1] - 60), F_LS, a, color=WHITE)
            px = cam.to_px(world.p(60.3, 45.0)); label(ov, "ARALKUM DESERT", tuple(px), F_L, ramp(f, 0.45, 0.6), color=AMBER)
        captions(ov, segs, t)
        credit(ov, approx=True)
        return compose(img, ov)
    return fn

# ---------- Short 2: Uzbekistan, doubly landlocked ----------
NEIGH = ["Kazakhstan", "Kyrgyzstan", "Tajikistan", "Afghanistan", "Turkmenistan"]
ROUTE = [(69.24, 41.30), (67.28, 37.22), (67.11, 36.71), (69.17, 34.53), (71.10, 34.12), (71.58, 34.01),
         (68.37, 25.40), (67.01, 24.86)]

def short2():
    wu = World(65, 37, (30, 5, 100, 60), "uzb")
    wl = World(9.55, 47.15, (0, 40, 22, 52), "lie")
    camL = Camera(W, H, *wl.p(9.55, 47.14), 95)
    camU = Camera(W, H, *wu.p(64.5, 40.6), 1900)
    camS = Camera(W, H, *wu.p(67.5, 33.0), 3600)
    cache = {}
    def base(name, world, cam, **kw):
        k = (name, round(cam.wk, 1), json.dumps(kw, sort_keys=True))
        if k not in cache:
            if len(cache) > 6:
                cache.clear()
            cache[k] = draw_base(world, cam, **kw)
        return cache[k]
    def fn(t, T, segs):
        idx, f = seg_at(segs, t)
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        if idx == 0 and f < 0.55:
            img = base("L", wl, camL, highlight={"Liechtenstein": AMBER})
            label(ov, "LIECHTENSTEIN", tuple(camL.to_px(wl.p(9.47, 47.14))), F_L, ramp(f, 0.08, 0.2), color=AMBER, anchor="rm")
            label(ov, "Switzerland", tuple(camL.to_px(wl.p(9.30, 46.92))), F_LS, 0.9)
            label(ov, "Austria", tuple(camL.to_px(wl.p(9.90, 47.18))), F_LS, 0.9)
            mix = ramp(f, 0.45, 0.55)
            if mix > 0:
                img = Image.blend(img, base("U", wu, camU, highlight={"Uzbekistan": AMBER}), mix)
        else:
            hl = {"Uzbekistan": AMBER}
            cam = camU
            if idx >= 2:
                n_on = 5 if idx > 2 else int(min(4, f * 5.2)) + 1
                for nm in NEIGH[:n_on]:
                    hl[nm] = (176, 204, 150)
            if idx == 3:
                z = ramp(f, 0.0, 0.3)
                cam = Camera(W, H, camU.cx + (camS.cx - camU.cx) * z, camU.cy + (camS.cy - camU.cy) * z,
                             math.exp(math.log(camU.wk) * (1 - z) + math.log(camS.wk) * z))
                img = draw_base(wu, cam, highlight=hl) if 0 < z < 1 else base("S" if z >= 1 else "U3", wu, cam, highlight=hl)
            else:
                img = base(f"U{idx}{len(hl)}", wu, cam, highlight=hl)
            if idx >= 1 or f >= 0.5:
                label(ov, "UZBEKISTAN", tuple(cam.to_px(wu.p(64.0, 41.6))), F_L, 1.0, color=AMBER)
            if idx == 2 or idx == 3:
                pos = {"Kazakhstan": (68.0, 46.5), "Kyrgyzstan": (74.5, 41.5), "Tajikistan": (71.2, 38.7),
                       "Afghanistan": (66.0, 34.2), "Turkmenistan": (59.5, 39.3)}
                n_on = 5 if idx > 2 else int(min(4, f * 5.2)) + 1
                for nm in NEIGH[:n_on]:
                    label(ov, nm, tuple(cam.to_px(wu.p(*pos[nm]))), F_LS, 1.0)
            if idx == 1:
                card(ov, [("No coast.", F_MED, WHITE), ("Neighbors: no coast either.", F_LS, (220, 226, 232))],
                     W / 2, 300, ramp(f, 0.1, 0.25), anchor="mm")
            if idx == 3:
                r = ramp(f, 0.3, 0.85)
                if r > 0:
                    lay = Image.new("RGBA", (W * 2, H * 2), (0, 0, 0, 0))
                    d = ImageDraw.Draw(lay)
                    pts = np.array([wu.p(*ll) for ll in ROUTE])
                    seg = np.hypot(*np.diff(pts, axis=0).T); L = seg.sum() * r
                    out = [pts[0]]; acc = 0
                    for i2, s in enumerate(seg):
                        if acc + s <= L:
                            out.append(pts[i2 + 1]); acc += s
                        else:
                            out.append(pts[i2] + (pts[i2 + 1] - pts[i2]) * (L - acc) / s); break
                    px = cam.to_px(np.array(out), 2)
                    d.line([tuple(v) for v in px], fill=(255, 255, 255, 255), width=14, joint="curve")
                    ov.alpha_composite(lay.resize((W, H), Image.LANCZOS))
                for j, (ll, tt) in enumerate([((67.28, 37.22), 0.42), ((71.10, 34.12), 0.62)]):
                    a = ramp(f, tt, tt + 0.06)
                    p = cam.to_px(wu.p(*ll))
                    dot(ov, tuple(p), 26, a, color=RED)
                    label(ov, str(j + 1), tuple(p), F_LS, a, halo=(120, 20, 20), sw=0)
                label(ov, "Arabian Sea", tuple(cam.to_px(wu.p(64.0, 21.5))), F_L, ramp(f, 0.8, 0.9), color=(170, 215, 255))
        top_text(ov, "ONLY 2 COUNTRIES LIKE THIS", 1.0, y=150)
        captions(ov, segs, t)
        credit(ov)
        return compose(img, ov)
    return fn

# ---------- Short 3: Kazakhstan, true size on Western Europe ----------
EU5 = ["France", "Spain", "Germany", "Italy", "United Kingdom"]

def short3():
    wk = World(67.0, 48.0, (15, 10, 125, 78), "kaz2")
    we = World(4.0, 47.5, (-35, 0, 60, 76), "eur3")
    camK = Camera(W, H, 0, 0, 3600)
    camE = Camera(W, H, 0, -150, 3600)
    kz = wk.countries["Kazakhstan"]
    c = kz.centroid
    kz0 = translate(kz, -c.x, -c.y)
    kz_eu = translate(kz0, camE.cx + 60, camE.cy + 120)
    cache = {}
    def base(name, world, cam, **kw):
        if name not in cache:
            cache[name] = draw_base(world, cam, **kw)
        return cache[name]
    def shape_layer(geom, cam, a, fill_a=0.45):
        lay = Image.new("RGBA", (W * 2, H * 2), (0, 0, 0, 0))
        d = ImageDraw.Draw(lay)
        for p in _polys(geom):
            px = cam.to_px(np.asarray(p.exterior.coords)[:, :2], 2)
            d.polygon([tuple(v) for v in px], fill=(242, 177, 52, int(255 * fill_a * a)))
            d.line([tuple(v) for v in px] + [tuple(px[0])], fill=(255, 210, 90, int(255 * a)), width=10)
        return lay.resize((W, H), Image.LANCZOS)
    def fn(t, T, segs):
        idx, f = seg_at(segs, t)
        ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        asia = base("K", wk, camK, highlight={"Kazakhstan": LAND_FOCUS})
        eur = base("E", we, camE, highlight={n: (176, 204, 150) for n in EU5})
        cam_k_shift = Camera(W, H, camK.cx - c.x * 0, camK.cy, camK.wk)
        if idx <= 1 or (idx == 2 and f < 0.25):
            img = asia
            sl = shape_layer(translate(kz0, c.x, c.y), camK, 1.0, 0.35)
            mix = ramp(f, 0.05, 0.25) if idx == 2 else 0.0
            if mix > 0:
                img = Image.blend(asia, eur, mix)
            ov.alpha_composite(sl)
            label(ov, "KAZAKHSTAN", tuple(camK.to_px((c.x, c.y))), F_L, 1.0 - mix, color=WHITE)
            if idx == 1:
                card(ov, [("2.72 million km²", F_MED, AMBER), ("9th largest country", F_LS, WHITE)],
                     W / 2, 400, ramp(f, 0.05, 0.2), anchor="mm")
        else:
            img = eur
            # the shape glides from its home position to the Europe overlay
            g = ramp(f, 0.25, 0.45) if idx == 2 else 1.0
            src = translate(kz0, c.x, c.y)
            cur = translate(kz0, c.x + (kz_eu.centroid.x - c.x) * g, c.y + (kz_eu.centroid.y - c.y) * g)
            ov.alpha_composite(shape_layer(cur, camE, 1.0, 0.30))
            la = ramp(f, 0.5, 0.65) if idx == 2 else 1.0
            pos = {"France": (2.5, 46.6), "Spain": (-3.7, 40.2), "Germany": (10.3, 51.1), "Italy": (12.6, 42.8),
                   "United Kingdom": (-1.8, 52.8)}
            for nm, ll in pos.items():
                label(ov, "UK" if nm == "United Kingdom" else nm, tuple(camE.to_px(we.p(*ll))), F_LS, la, color=WHITE)
            if idx == 2:
                card(ov, [("France + Spain + Germany", F_LS, WHITE), ("+ Italy + UK ≈ 1.96M km²", F_LS, WHITE),
                          ("Kazakhstan ≈ 2.72M km²", F_MED, AMBER)], W / 2, 420, ramp(f, 0.7, 0.82), anchor="mm")
            if idx == 3:
                card(ov, [("≈20 million people", F_MED, AMBER)], W / 2, 400, ramp(f, 0.05, 0.2), anchor="mm")
        top_text(ov, "BIGGEST COUNTRY", 1.0, y=130); top_text(ov, "WITH NO COAST", 1.0, y=210)
        label(ov, "true size, equal-area projection", (W / 2, 275), F_LS, 0.9, color=(230, 230, 230), halo=(0, 0, 0))
        captions(ov, segs, t)
        credit(ov)
        return compose(img, ov)
    return fn

MAKERS = {"short1_aral": short1, "short2_uzbekistan": short2, "short3_kazakhstan": short3}

if __name__ == "__main__":
    want = sys.argv[3:] or list(MAKERS)
    for key in want:
        fn = MAKERS[key]()
        if os.environ.get("PREVIEW"):
            segs, T = seg_times(key)
            for fr in (0.05, 0.3, 0.55, 0.8, 0.97):
                fn(fr * T, T, segs).save(os.path.join(OUT, f"prev_{key}_{int(fr*100)}.jpg"), quality=85)
            print("preview", key, flush=True)
            continue
        T = render(key, fn)
        print("done", key, T, flush=True)
