"""Render the Aral Sea long video (1920x1080, 30 fps), one MP4 per scene.

usage: python3 -I long.py AUDIO_DIR OUT_DIR [scene ...]
"""
import sys, os, json, math, random
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from engine import *
from engine import _polys, _lines
from script_data import SEGMENTS

W, H = 1920, 1080
AUDIO, OUT = sys.argv[1], sys.argv[2]
os.makedirs(OUT, exist_ok=True)

world = World(60, 45, (-10, 0, 150, 82), "long2")
water = AralWater(world)
water.calibrate()

F_T = font(50, "Bold"); F_S = font(34, "Medium"); F_L = font(36, "Bold"); F_LS = font(29, "SemiBold")
F_BIG = font(96, "ExtraBold"); F_YEAR = font(84, "ExtraBold"); F_CR = font(20, "Medium")
F_HUGE = font(130, "ExtraBold")

ARAL = (60.1, 45.1, 760)
ARAL_W = (60.4, 45.1, 980)
ISL = (59.45, 45.15, 420)
NORTH = (60.75, 46.35, 300)
CASIA = (64.5, 42.0, 2700)
EURASIA = (62.0, 45.0, 7600)
FOCUS = ("Kazakhstan", "Uzbekistan")

def P(lon, lat, cam):
    return tuple(cam.to_px(world.p(lon, lat)))

def cam_of(v):
    x, y = world.p(v[0], v[1])
    return Camera(W, H, x, y, v[2])

_base_cache = {}
def base(cam, **kw):
    key = (round(cam.cx, 2), round(cam.cy, 2), round(cam.wk, 2), json.dumps(kw, sort_keys=True, default=str))
    if key not in _base_cache:
        if len(_base_cache) > 4:
            _base_cache.clear()
        _base_cache[key] = draw_base(world, cam, **kw)
    return _base_cache[key]

def credit(ov, approx=True):
    s = "Map data: Natural Earth" + ("  ·  shorelines between dated maps are approximate" if approx else "")
    label(ov, s, (30, H - 26), F_CR, 0.85, color=(235, 235, 235), anchor="ls", sw=2)

def year_badge(ov, year, alpha=1.0):
    card(ov, [(f"{int(round(year))}", F_YEAR, WHITE)], W - 60, 60, alpha, anchor="ra", pad=20)

def title(ov, text, alpha, y=60, sub=None, color=WHITE):
    lines = [(text, F_T, color)]
    if sub:
        lines.append((sub, F_S, (220, 226, 232)))
    card(ov, lines, 60, y, alpha)

def map_labels(ov, cam, t, items):
    for txt, lon, lat, t0, fnt in items:
        label(ov, txt, P(lon, lat, cam), fnt, ramp(t, t0, t0 + 0.6), color=WHITE)

def city(ov, cam, name, lon, lat, alpha, side="r"):
    x, y = P(lon, lat, cam)
    dot(ov, (x, y), 7, alpha, color=AMBER)
    if side == "r":
        label(ov, name, (x + 16, y), F_LS, alpha, anchor="lm")
    else:
        label(ov, name, (x - 16, y), F_LS, alpha, anchor="rm")

# ---------- rivers ----------
def river_parts(names):
    out = []
    for n in names:
        for g, sr in world.rivers.get(n, []):
            out += _lines(g)
    return out

AMU = river_parts(["Amu Darya", "Panj", "Pamir"])
SYR = river_parts(["Syr Darya", "Naryn"])
AMU_MOUTH = world.p(59.5, 43.8); SYR_MOUTH = world.p(61.5, 46.1)

def draw_river_reveal(draw, cam, parts, mouth, frac, width, ss, color=RIVER):
    """Reveal from source to mouth: show vertices whose distance to the mouth >= D."""
    allp = [np.asarray(l.coords)[:, :2] for l in parts]
    dmax = max(np.hypot(*(a - mouth).T).max() for a in allp)
    D = dmax * (1 - frac)
    for a in allp:
        d = np.hypot(*(a - mouth).T)
        keep = d >= D - 1e-6
        if frac >= 0.999:
            keep[:] = True
        run = []
        for pt, k in zip(a, keep):
            if k:
                run.append(pt)
            elif run:
                if len(run) > 1:
                    px = cam.to_px(np.array(run), ss)
                    draw.line([tuple(v) for v in px], fill=color, width=int(width * ss), joint="curve")
                run = []
        if len(run) > 1:
            px = cam.to_px(np.array(run), ss)
            draw.line([tuple(v) for v in px], fill=color, width=int(width * ss), joint="curve")

def river_layer(cam, items, ss=2):
    """items: list of (parts, mouth, frac, width, color). Returns RGBA at final size."""
    lay = Image.new("RGBA", (W * ss, H * ss), (0, 0, 0, 0))
    d = ImageDraw.Draw(lay)
    for parts, mouth, frac, width, color in items:
        if frac > 0 and width > 0:
            draw_river_reveal(d, cam, parts, mouth, frac, width, ss, color)
    return lay.resize((W, H), Image.LANCZOS)

KARAKUM = [(65.21, 37.83), (64.3, 37.62), (63.2, 37.55), (61.83, 37.6), (60.5, 37.38),
           (59.5, 37.62), (58.38, 37.95), (57.3, 38.35), (56.3, 38.95)]

def polyline_partial(draw, cam, lls, frac, color, width, ss):
    pts = np.array([world.p(*ll) for ll in lls])
    seg = np.hypot(*np.diff(pts, axis=0).T); L = seg.sum() * frac
    out = [pts[0]]; acc = 0
    for i, s in enumerate(seg):
        if acc + s <= L:
            out.append(pts[i + 1]); acc += s
        else:
            r = (L - acc) / s if s > 0 else 0
            out.append(pts[i] + (pts[i + 1] - pts[i]) * r)
            break
    if len(out) > 1:
        px = cam.to_px(np.array(out), ss)
        draw.line([tuple(v) for v in px], fill=color, width=int(width * ss), joint="curve")

# irrigation zones (illustrative): buffers along the middle and lower river courses
def _irrigation():
    parts = []
    for n in ("Amu Darya", "Syr Darya", "Zarafshon"):
        for g, sr in world.rivers.get(n, []):
            parts += _lines(g)
    zone = unary_union([l.buffer(22) for l in parts]).difference(water.world.aral_hist.buffer(5))
    lim = Polygon([world.p(*ll) for ll in [(56, 37), (71.5, 37), (71.5, 46), (56, 46)]])
    return zone.intersection(lim)
IRR = _irrigation()

def fill_rgba(ov_ss, cam, geom, rgba, ss):
    d = ImageDraw.Draw(ov_ss)
    for p in _polys(geom):
        px = cam.to_px(np.asarray(p.exterior.coords)[:, :2], ss)
        d.polygon([tuple(v) for v in px], fill=rgba)

# Lake Michigan outline at true size, centred on the 1960 Aral
def _michigan():
    for f in load_geo("lakes"):
        if (f["properties"].get("name") or "") == "Lake Michigan":
            g = shape(f["geometry"])
            c = g.centroid
            tr = Transformer.from_crs("EPSG:4326", f"+proj=laea +lat_0={c.y} +lon_0={c.x} +units=km", always_xy=True)
            gp = shp_transform(lambda x, y, z=None: tr.transform(x, y), g)
            ac = world.aral_hist.centroid
            from shapely.affinity import translate
            return translate(gp, ac.x, ac.y), gp.area
    return None, 0
MICH, MICH_AREA = _michigan()

def boats(ov, cam, t, alpha):
    d = ImageDraw.Draw(ov)
    for i, (lon, lat) in enumerate([(59.1, 45.6), (60.2, 44.7), (60.7, 46.45), (59.7, 44.35), (60.9, 45.3)]):
        x, y = P(lon + 0.05 * math.sin(t * 0.3 + i), lat + 0.03 * math.cos(t * 0.25 + i * 2), cam)
        a = int(255 * alpha)
        d.polygon([(x - 14, y + 4), (x + 14, y + 4), (x + 9, y + 11), (x - 9, y + 11)], fill=(40, 40, 40, a))
        d.polygon([(x - 1, y + 3), (x - 1, y - 20), (x + 12, y + 3)], fill=(255, 255, 255, a))

# dust particles from the dry seabed
_rng = np.random.default_rng(7)
def dust_particles(phi, n=1400):
    dry = (water.sdf0 > 0) & (phi <= 0)
    ii, jj = np.nonzero(dry)
    pick = _rng.integers(0, len(ii), n)
    xs = water.x0 + jj[pick] * water.res
    ys = water.y1 - ii[pick] * water.res
    birth = _rng.uniform(-4, 30, n)
    sp = _rng.uniform(25, 55, n)
    ang = np.deg2rad(_rng.normal(205, 18, n))
    return xs, ys, birth, sp * np.cos(ang), sp * np.sin(ang)

def draw_dust(ov, cam, parts, t, alpha):
    xs, ys, birth, vx, vy = parts
    age = t - birth
    m = (age > 0) & (age < 5)
    d = ImageDraw.Draw(ov)
    for x, y, ag, ux, uy in zip(xs[m], ys[m], age[m], vx[m], vy[m]):
        px, py = cam.to_px((x + ux * ag, y + uy * ag))
        a = math.sin(math.pi * ag / 5) * 0.8 * alpha
        r = 2.5 + ag * 1.8
        d.ellipse([px - r, py - r, px + r, py + r], fill=(196, 168, 120, int(255 * a)))

def nearest_water_point(phi, lon, lat):
    wet = phi > 0
    dist, (ii, jj) = ndimage.distance_transform_edt(~wet, return_indices=True)
    x, y = world.p(lon, lat)
    j = int((x - water.x0) / water.res); i = int((y - water.y1) / -water.res)
    wi, wj = ii[i, j], jj[i, j]
    return (water.x0 + wj * water.res, water.y1 - wi * water.res), dist[i, j] * water.res

# North Aral regrowth after the dam (2003 -> 2008)
def _north_growth():
    en = water.end_north
    sdf_n = (ndimage.distance_transform_edt(en) - ndimage.distance_transform_edt(~en)) * water.res
    full = en.sum() * water.res ** 2
    lo, hi = 0.0, 30.0
    for _ in range(25):
        dlt = (lo + hi) / 2
        if ((sdf_n - dlt) > 0).sum() * water.res ** 2 > full * 2550 / 3300:
            lo = dlt
        else:
            hi = dlt
    return sdf_n, (lo + hi) / 2
SDF_N, DELTA_N = _north_growth()

def north_phi(g):
    p = water.phi(2.0).copy()
    pn = SDF_N - (1 - g) * DELTA_N
    return np.where(water.north_mask, pn, p)

def dam_location():
    en = water.end_north
    ii, jj = np.nonzero(en)
    xs = water.x0 + jj * water.res; ys = water.y1 - ii * water.res
    sel = xs > world.p(60.6, 46)[0]
    k = np.argmin(np.where(sel, ys, 1e9))
    return xs[k], ys[k]
DAM = dam_location()

# ---------- scenes ----------
def S(t, T, cam, year=None, a=None, focus=FOCUS, ov_fn=None, salty=0.0, outline=0.0, phi=None,
      base_kw=None, pre=None, approx=True, show_water=True):
    b = base(cam, focus=focus, **(base_kw or {}))
    if pre:
        b = pre(b)
    if show_water:
        img = water.composite(b, cam, a=a, year=year, salty=salty, outline1960=outline, phi_override=phi)
    else:
        img = b
    ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    if ov_fn:
        ov_fn(ov)
    credit(ov, approx)
    return compose(img, ov)

def sc_hook(t, T):
    cam = lerp_cam(world, W, H, (60.1, 45.1, 800), (60.1, 45.1, 740), t / T)
    yr = 1960 + 54 * ramp(t, 0.42 * T, 0.82 * T)
    def ov(o):
        year_badge(o, yr)
        title(o, "1960: the 4th largest lake on Earth", ramp(t, 0.2, 0.8) * (1 - ramp(t, 0.40 * T, 0.46 * T)))
        title(o, "Today: mostly desert", ramp(t, 0.82 * T, 0.88 * T) * (1 - ramp(t, 0.9 * T, 0.95 * T)))
        card(o, [("It was a plan.", F_BIG, WHITE)], W / 2, H / 2, ramp(t, 0.88 * T, 0.94 * T), anchor="mm", pad=34)
    return S(t, T, cam, year=yr, ov_fn=ov)

def sc_locate(t, T):
    cam = lerp_cam(world, W, H, EURASIA, ARAL, ramp(t, 0.05 * T, 0.8 * T))
    def ov(o):
        title(o, "Central Asia", ramp(t, 0.3, 0.9), sub="1,000+ km from the nearest ocean")
        lab = ramp(t, 0.76 * T, 0.86 * T)
        label(o, "KAZAKHSTAN", P(63.3, 47.3, cam), F_L, lab)
        label(o, "UZBEKISTAN", P(61.0, 42.9, cam), F_L, lab)
        label(o, "Aral Sea", P(59.9, 45.0, cam), F_T, ramp(t, 0.82 * T, 0.92 * T))
    return S(t, T, cam, year=1960, ov_fn=ov, approx=False)

def sc_rivers(t, T):
    cam = lerp_cam(world, W, H, (63.0, 42.6, 2300), CASIA, t / T)
    fa = ramp(t, 0.08 * T, 0.55 * T); fs = ramp(t, 0.18 * T, 0.6 * T)
    def pre(b):
        lay = river_layer(cam, [(AMU, AMU_MOUTH, fa, 5.0, (90, 170, 235)), (SYR, SYR_MOUTH, fs, 5.0, (90, 170, 235))])
        bb = b.convert("RGBA"); bb.alpha_composite(lay); return bb.convert("RGB")
    def ov(o):
        label(o, "PAMIR", P(73.0, 38.4, cam), F_L, ramp(t, 0.12 * T, 0.2 * T), color=(240, 240, 240))
        label(o, "TIAN SHAN", P(76.0, 41.6, cam), F_L, ramp(t, 0.22 * T, 0.3 * T), color=(240, 240, 240))
        label(o, "Amu Darya", P(62.6, 40.1, cam), F_LS, ramp(t, 0.35 * T, 0.42 * T), color=(170, 215, 255))
        label(o, "Syr Darya", P(66.2, 44.3, cam), F_LS, ramp(t, 0.4 * T, 0.47 * T), color=(170, 215, 255))
        title(o, "≈55 km³ of river water a year", ramp(t, 0.6 * T, 0.66 * T), sub="average inflow, 1926–1960")
        card(o, [("Inflow ≈ evaporation", F_S, WHITE), ("so the sea stayed in balance", F_S, (220, 226, 232))],
             60, 250, ramp(t, 0.84 * T, 0.9 * T))
    return S(t, T, cam, year=1960, ov_fn=ov, pre=pre, base_kw={"river_w": {"Amu Darya": 0, "Syr Darya": 0, "Panj": 0, "Pamir": 0, "Naryn": 0}})

def sc_size(t, T):
    cam = cam_of(ARAL)
    def ov(o):
        ma = ramp(t, 0.12 * T, 0.2 * T) * (1 - ramp(t, 0.6 * T, 0.66 * T))
        if ma > 0 and MICH is not None:
            ss = 2
            lay = Image.new("RGBA", (W * ss, H * ss), (0, 0, 0, 0))
            dd = ImageDraw.Draw(lay)
            for p in _polys(MICH):
                px = cam.to_px(np.asarray(p.exterior.coords)[:, :2], ss)
                dd.polygon([tuple(v) for v in px], fill=(226, 82, 64, int(70 * ma)), outline=None)
                dd.line([tuple(v) for v in px] + [tuple(px[0])], fill=(255, 120, 100, int(255 * ma)), width=6)
            o.alpha_composite(lay.resize((W, H), Image.LANCZOS))
        card(o, [("Aral Sea, 1960", F_LS, (170, 215, 255)), ("≈68,000 km²", F_T, WHITE)], 60, 60, ramp(t, 0.05 * T, 0.12 * T))
        card(o, [("Lake Michigan", F_LS, (255, 150, 130)), ("≈58,000 km²", F_T, WHITE)], 60, 230, ma)
        city(o, cam, "Aralsk", 61.67, 46.80, ramp(t, 0.68 * T, 0.75 * T))
        city(o, cam, "Muynak", 59.02, 43.77, ramp(t, 0.76 * T, 0.83 * T), side="l")
    return S(t, T, cam, year=1960, ov_fn=ov)

def sc_fishing(t, T):
    cam = lerp_cam(world, W, H, ARAL, (60.1, 45.1, 700), t / T)
    def ov(o):
        boats(o, cam, t, ramp(t, 0.0, 1.0))
        city(o, cam, "Aralsk", 61.67, 46.80, 1.0)
        city(o, cam, "Muynak", 59.02, 43.77, 1.0, side="l")
        card(o, [("≈40,000", F_BIG, AMBER), ("people worked in fishing", F_S, WHITE)], 60, 60, ramp(t, 0.12 * T, 0.2 * T))
        card(o, [("≈1/6", F_BIG, AMBER), ("of the whole Soviet fish catch", F_S, WHITE)], 60, 330, ramp(t, 0.5 * T, 0.58 * T))
    return S(t, T, cam, year=1960, ov_fn=ov)

def sc_cotton(t, T):
    cam = cam_of(CASIA)
    thin = ramp(t, 0.45 * T, 0.95 * T)
    rw = 5.0 - 3.2 * thin
    yr = 1960 + 8 * ramp(t, 0.5 * T, T)
    def pre(b):
        ss = 2
        lay = Image.new("RGBA", (W * ss, H * ss), (0, 0, 0, 0))
        ia = ramp(t, 0.5 * T, 0.6 * T)
        if ia > 0:
            fill_rgba(lay, cam, IRR, (120, 170, 70, int(150 * ia)), ss)
        dd = ImageDraw.Draw(lay)
        draw_river_reveal(dd, cam, AMU, AMU_MOUTH, 1, rw, ss, (90, 170, 235))
        draw_river_reveal(dd, cam, SYR, SYR_MOUTH, 1, rw, ss, (90, 170, 235))
        polyline_partial(dd, cam, KARAKUM, ramp(t, 0.25 * T, 0.45 * T), (90, 170, 235), 4, ss)
        bb = b.convert("RGBA"); bb.alpha_composite(lay.resize((W, H), Image.LANCZOS)); return bb.convert("RGB")
    def ov(o):
        title(o, "“White gold”", ramp(t, 0.05 * T, 0.12 * T) * (1 - ramp(t, 0.27 * T, 0.32 * T)), sub="cotton in the desert")
        title(o, "1954: Karakum Canal begins", ramp(t, 0.3 * T, 0.36 * T) * (1 - ramp(t, 0.55 * T, 0.6 * T)),
              sub="route on map is approximate")
        label(o, "Karakum Canal", P(61.2, 38.3, cam), F_LS, ramp(t, 0.4 * T, 0.46 * T), color=(170, 215, 255))
        label(o, "irrigated land (illustrative)", P(65.5, 40.9, cam), F_LS, ramp(t, 0.56 * T, 0.62 * T), color=(200, 235, 160))
        title(o, "1990: ≈90% of Soviet cotton", ramp(t, 0.78 * T, 0.84 * T), sub="grown with water from the Aral basin")
        label(o, "TURKMENISTAN", P(59.5, 39.6, cam), F_LS, 0.9)
        label(o, "UZBEKISTAN", P(64.6, 41.6, cam), F_LS, 0.9)
        label(o, "KAZAKHSTAN", P(66.5, 46.6, cam), F_LS, 0.9)
    off = {"Amu Darya": 0, "Syr Darya": 0, "Panj": 0, "Pamir": 0, "Naryn": 0}
    return S(t, T, cam, year=yr, ov_fn=ov, pre=pre, base_kw={"river_w": off})

def sc_decline(t, T):
    cam = cam_of(ARAL)
    yr = 1960 + 26 * ramp(t, 0.05 * T, 0.98 * T)
    def ov(o):
        year_badge(o, yr)
        title(o, "1960s: −20 cm a year", ramp(t, 0.1 * T, 0.16 * T), sub="water level drop")
        label(o, "shallow eastern side", P(61.0, 44.9, cam), F_L, ramp(t, 0.62 * T, 0.7 * T), color=AMBER)
    return S(t, T, cam, year=yr, ov_fn=ov)

def sc_split(t, T):
    cam = lerp_cam(world, W, H, ARAL, (60.1, 45.35, 700), t / T)
    yr = 1986 + 2 * ramp(t, 0.1 * T, 0.6 * T)
    def ov(o):
        year_badge(o, yr)
        title(o, "1987: the sea splits in two", ramp(t, 0.35 * T, 0.42 * T))
        label(o, "North Aral", P(60.9, 46.5, cam), F_L, ramp(t, 0.5 * T, 0.58 * T))
        label(o, "(Kazakhstan)", P(60.9, 46.38, cam), F_LS, ramp(t, 0.5 * T, 0.58 * T))
        label(o, "South Aral", P(59.4, 44.6, cam), F_L, ramp(t, 0.66 * T, 0.74 * T))
        label(o, "(Kazakhstan / Uzbekistan)", P(59.4, 44.47, cam), F_LS, ramp(t, 0.66 * T, 0.74 * T))
    return S(t, T, cam, year=yr, ov_fn=ov)

_MUY = {}
def sc_salt(t, T):
    cam = cam_of(ARAL)
    yr = 1988 + 3 * ramp(t, 0.0, T)
    if "p" not in _MUY:
        _MUY["p"] = nearest_water_point(water.phi(water.a_of_year(1990)), 59.02, 43.77)
    (wx, wy), dkm = _MUY["p"]
    def ov(o):
        year_badge(o, yr)
        card(o, [("24", F_BIG, AMBER), ("native fish species", F_S, WHITE)], 60, 60,
             ramp(t, 0.2 * T, 0.27 * T) * (1 - ramp(t, 0.4 * T, 0.44 * T)))
        card(o, [("0", F_BIG, AMBER), ("left by 1990", F_S, WHITE)], 60, 60, ramp(t, 0.44 * T, 0.5 * T))
        a = ramp(t, 0.68 * T, 0.75 * T)
        if a > 0:
            m = P(59.02, 43.77, cam); wpt = tuple(cam.to_px((wx, wy)))
            d = ImageDraw.Draw(o)
            n = 18
            for i in range(n):
                if i % 2 == 0:
                    p0 = (m[0] + (wpt[0] - m[0]) * i / n, m[1] + (wpt[1] - m[1]) * i / n)
                    p1 = (m[0] + (wpt[0] - m[0]) * (i + 1) / n, m[1] + (wpt[1] - m[1]) * (i + 1) / n)
                    d.line([p0, p1], fill=(255, 255, 255, int(230 * a)), width=4)
            city(o, cam, "Muynak", 59.02, 43.77, a, side="l")
            card(o, [("Muynak: tens of km", F_S, WHITE), ("from the shore", F_S, WHITE)], m[0] - 40, m[1] - 30, a, anchor="rb")
    return S(t, T, cam, year=yr, ov_fn=ov, salty=ramp(t, 0.1 * T, 0.6 * T))

_DUST = {}
def sc_dust(t, T):
    cam = cam_of(ARAL_W)
    yr = 1992 + 4 * ramp(t, 0, T)
    if "p" not in _DUST:
        _DUST["p"] = dust_particles(water.phi(water.a_of_year(1994)))
    def ov(o):
        draw_dust(o, cam, _DUST["p"], t * 1.2, ramp(t, 0.05 * T, 0.2 * T))
        year_badge(o, yr)
        card(o, [("≈43 million tons", F_T, AMBER), ("of salty dust a year", F_S, WHITE), ("1990 estimate", F_LS, (200, 205, 210))],
             60, 60, ramp(t, 0.3 * T, 0.36 * T))
        card(o, [("Colder winters", F_S, (170, 215, 255)), ("Hotter summers", F_S, (255, 170, 140))], 60, 330,
             ramp(t, 0.82 * T, 0.88 * T))
    return S(t, T, cam, year=yr, ov_fn=ov, salty=1.0)

def sc_island(t, T):
    cam = lerp_cam(world, W, H, ARAL, ISL, ramp(t, 0.0, 0.3 * T))
    yr = 1990 + 12 * ramp(t, 0.42 * T, 0.88 * T)
    def ov(o):
        year_badge(o, yr)
        lab = ramp(t, 0.18 * T, 0.26 * T)
        x, y = P(59.30, 45.15, cam)
        label(o, "Vozrozhdeniya Island", (x + 70, y - 40), F_L, lab, anchor="lm", color=AMBER)
        title(o, "Secret bioweapons lab", ramp(t, 0.22 * T, 0.28 * T), sub="from 1948")
        title(o, "2001: joined to the mainland", ramp(t, 0.86 * T, 0.92 * T), y=230)
    return S(t, T, cam, year=yr, ov_fn=ov, salty=1.0)

def sc_numbers(t, T):
    cam = cam_of(ARAL)
    if t < 0.3 * T:
        yr = 1998
    elif t < 0.52 * T:
        yr = 1998 + 6 * ramp(t, 0.3 * T, 0.5 * T)
    else:
        yr = 2004 + 3 * ramp(t, 0.6 * T, 0.8 * T)
    def ov(o):
        year_badge(o, yr)
        card(o, [("1998", F_LS, (200, 205, 210)), ("≈28,700 km²", F_T, WHITE)], 60, 60, ramp(t, 0.05 * T, 0.12 * T))
        card(o, [("2004", F_LS, (200, 205, 210)), ("≈17,200 km²  (¼ left)", F_T, WHITE)], 60, 230, ramp(t, 0.45 * T, 0.52 * T))
        card(o, [("2007", F_LS, (200, 205, 210)), ("≈10% left, four lakes", F_T, WHITE)], 60, 400, ramp(t, 0.78 * T, 0.85 * T))
    return S(t, T, cam, year=yr, ov_fn=ov, salty=1.0, outline=0.5)

def sc_aralkum(t, T):
    cam = cam_of(ARAL)
    yr = 2007 + 7 * ramp(t, 0.05 * T, 0.55 * T)
    def ov(o):
        year_badge(o, yr)
        title(o, "August 2014", ramp(t, 0.45 * T, 0.52 * T), sub="the eastern basin is completely dry")
        label(o, "ARALKUM DESERT", P(60.35, 45.0, cam), F_T, ramp(t, 0.7 * T, 0.8 * T), color=AMBER)
        label(o, "the youngest desert on Earth", P(60.35, 44.8, cam), F_LS, ramp(t, 0.78 * T, 0.86 * T))
    return S(t, T, cam, year=yr, ov_fn=ov, salty=1.0, outline=0.5)

def sc_dam(t, T):
    cam = lerp_cam(world, W, H, ARAL, NORTH, ramp(t, 0.0, 0.28 * T))
    g = ramp(t, 0.5 * T, 0.78 * T)
    phi = north_phi(g)
    yr = 2003 + 5 * g
    def ov(o):
        year_badge(o, yr, ramp(t, 0.4 * T, 0.46 * T))
        da = ramp(t, 0.18 * T, 0.26 * T)
        if da > 0:
            dd = ImageDraw.Draw(o)
            p0 = tuple(cam.to_px((DAM[0] - 6.5, DAM[1] - 0.8))); p1 = tuple(cam.to_px((DAM[0] + 6.5, DAM[1] + 0.8)))
            dd.line([p0, p1], fill=(30, 30, 30, int(255 * da)), width=14)
            dd.line([p0, p1], fill=(255, 210, 90, int(255 * da)), width=8)
            label(o, "Kok-Aral dam", (p1[0] + 24, p1[1] + 30), F_L, da, anchor="lm", color=AMBER)
        title(o, "2005: Kok-Aral dam", ramp(t, 0.12 * T, 0.18 * T) * (1 - ramp(t, 0.45 * T, 0.5 * T)), sub="Kazakhstan")
        title(o, "North Aral grows", ramp(t, 0.48 * T, 0.54 * T), sub="≈2,550 km² (2003) → ≈3,300 km² (2008)")
        card(o, [("Less salt. Fish came back.", F_S, WHITE)], 60, 250, ramp(t, 0.84 * T, 0.9 * T))
    return S(t, T, cam, phi=phi, ov_fn=ov, salty=0.3 * (1 - g))

def sc_south(t, T):
    cam = lerp_cam(world, W, H, NORTH, (59.9, 44.9, 900), ramp(t, 0, 0.25 * T))
    def ov(o):
        label(o, "South Aral", P(58.9, 44.9, cam), F_L, ramp(t, 0.15 * T, 0.25 * T))
        label(o, "Amu Darya: little water reaches the sea", P(59.4, 43.4, cam), F_LS, ramp(t, 0.25 * T, 0.33 * T), color=(170, 215, 255))
        card(o, [("“One of the planet's worst", F_T, WHITE), ("environmental disasters.”", F_T, WHITE),
                 ("Ban Ki-moon, UN Secretary-General, 2011", F_LS, (200, 205, 210))],
             W / 2, H - 90, ramp(t, 0.55 * T, 0.62 * T), anchor="mb", pad=30)
    return S(t, T, cam, year=2014, ov_fn=ov, salty=1.0, outline=0.5)

def sc_outro(t, T):
    cam = lerp_cam(world, W, H, (59.9, 44.9, 900), ARAL, ramp(t, 0, 0.2 * T))
    k = ramp(t, 0.12 * T, 0.5 * T)
    yr = 1960 + 54 * k
    def ov(o):
        year_badge(o, yr)
        title(o, "60 years", ramp(t, 0.05 * T, 0.12 * T) * (1 - ramp(t, 0.55 * T, 0.6 * T)))
        card(o, [("Subscribe", F_BIG, WHITE), ("for more stories of maps that changed", F_S, (220, 226, 232))],
             W / 2, H / 2, ramp(t, T - 4.5, T - 4.0), anchor="mm", pad=36)
    return S(t, T, cam, year=yr, ov_fn=ov, salty=k, outline=0.6 * k)

SCENES = {"s01": sc_hook, "s02": sc_locate, "s03": sc_rivers, "s04": sc_size, "s05": sc_fishing,
          "s06": sc_cotton, "s07": sc_decline, "s08": sc_split, "s09": sc_salt, "s10": sc_dust,
          "s11": sc_island, "s12": sc_numbers, "s13": sc_aralkum, "s14": sc_dam, "s15": sc_south,
          "s16": sc_outro}

def timeline():
    dur = json.load(open(os.path.join(AUDIO, "durations.json"), encoding="utf-8"))
    tl, t0 = [], 0.0
    for k, _, _ in SEGMENTS:
        d = dur[k] + 0.25 + (2.0 if k == "s16" else 0.0)
        f0, f1 = round(t0 * FPS), round((t0 + d) * FPS)
        tl.append((k, t0, d, f1 - f0))
        t0 += d
    return tl

def render_scene(k, nframes, T):
    out = os.path.join(OUT, f"{k}.mp4")
    enc = Encoder(out, W, H)
    fn = SCENES[k]
    for i in range(nframes):
        enc.write(fn(i / FPS, T))
    enc.close()
    return out

if __name__ == "__main__":
    tl = timeline()
    json.dump(tl, open(os.path.join(OUT, "timeline.json"), "w", encoding="utf-8"), indent=1)
    want = sys.argv[3:]
    preview = os.environ.get("PREVIEW")
    for k, t0, d, nf in tl:
        if want and k not in want:
            continue
        if preview:
            for frac in (0.15, 0.5, 0.92):
                SCENES[k](frac * d, d).save(os.path.join(OUT, f"prev_{k}_{int(frac*100)}.jpg"), quality=88)
            print("preview", k, flush=True)
        else:
            render_scene(k, nf, d)
            print("done", k, nf, flush=True)
