#!/usr/bin/env python3
"""
Animated historical border map -> MP4, for the studio MCP tool make_map_video (and map_lookup).
Drawn with code from real border data (no AI pictures), encoded with FFmpeg. CPU only.

Data (in the Docker image, see ../Dockerfile):
  MAP_DATA_DIR/hb  historical-basemaps by A. Ourednik (GPL-3.0): world_<year>.geojson, world_bc<year>.geojson
  MAP_DATA_DIR/ne  Natural Earth 1:50m (public domain): ne_50m_land, ne_50m_lakes, ne_50m_rivers_lake_centerlines

How the animation is built:
  The dataset has border snapshots for some years only (e.g. 1200, 1279, 1300, 1400, 1492, ...). Every snapshot in
  the chosen year range is shown exactly as the data has it. Between two snapshots the land that changes hands is
  gained (spreading out from the land already held) or lost (from the outer edge inward), so in-between years are an
  approximation. Optional `stages` give real conquest dates for parts of the land between two snapshots.

Usage:
  render.py --spec spec.json --out video.mp4 [--width 1280 --height 720 --workers 2]
  render.py --spec spec.json --stills DIR --at 1.5,8,20        (PNG check frames, no video)
  render.py --info '{"query": "ottoman", "from_year": 1300, "to_year": 1700}'
Progress: lines "PROGRESS <percent>" on stdout; the last stdout line is "RESULT <json>".
Errors the user can fix: exit code 2, last stderr line "ERROR: <message>".
"""
import argparse
import json
import math
import os
import re
import subprocess
import sys
import time

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage

DATA_DIR = os.environ.get("MAP_DATA_DIR", "/opt/mapdata")
FONT_REG = os.environ.get("MAP_FONT", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf")
FONT_BOLD = os.environ.get("MAP_FONT_BOLD", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf")
FPS = 30
SS = 2  # supersampling of the territory masks (smooth edges)
CREDIT = "Borders: historical-basemaps (A. Ourednik, GPL-3.0) · Base map: Natural Earth · Borders approximate; years between snapshots interpolated"

OCEAN = (14, 25, 41)
LAND = (44, 49, 57)
COAST = (70, 78, 90)
RIVER = (40, 72, 104)
TEXT = (236, 232, 222)
MUTED = (160, 167, 178)


class UserError(Exception):
    pass


def log(*a):
    print(*a, file=sys.stderr, flush=True)


# ------------------------------------------------------------------ data

def norm(s):
    return re.sub(r"\s+", " ", str(s or "")).strip().casefold()


def dataset_years():
    d = os.path.join(DATA_DIR, "hb")
    out = {}
    for f in os.listdir(d):
        m = re.fullmatch(r"world_(bc)?(\d+)\.geojson", f)
        if m:
            out[-int(m.group(2)) if m.group(1) else int(m.group(2))] = os.path.join(d, f)
    if not out:
        raise RuntimeError(f"no border data in {d}")
    return dict(sorted(out.items()))


_FEAT = {}


def features(year):
    if year not in _FEAT:
        with open(dataset_years()[year]) as f:
            _FEAT[year] = [x for x in json.load(f)["features"] if x.get("geometry")]
    return _FEAT[year]


def names_of(feat):
    p = feat["properties"]
    return [norm(p.get("NAME")), norm(p.get("SUBJECTO")), norm(p.get("PARTOF"))]


def polygons(geom):
    """GeoJSON geometry -> list of polygons, each a list of rings (numpy arrays of lon, lat)."""
    t, c = geom.get("type"), geom.get("coordinates")
    if t == "Polygon":
        c = [c]
    elif t != "MultiPolygon":
        return []
    out = []
    for poly in c:
        rings = [np.asarray([p[:2] for p in r], dtype=np.float64) for r in poly if len(r) >= 3]
        if rings:
            out.append(rings)
    return out


def ne_features(name):
    with open(os.path.join(DATA_DIR, "ne", f"{name}.geojson")) as f:
        return json.load(f)["features"]


# ------------------------------------------------------------------ view (equirectangular, x scaled by cos(lat))

class View:
    def __init__(self, lon0, lat_top, scale, k, w, h):
        self.lon0, self.lat_top, self.scale, self.k, self.w, self.h = lon0, lat_top, scale, k, w, h

    def xy(self, lon, lat, ss=1):
        x = (np.asarray(lon, dtype=np.float64) - self.lon0) * self.k * self.scale * ss
        y = (self.lat_top - np.asarray(lat, dtype=np.float64)) * self.scale * ss
        return x, y

    def lonlat(self, x, y, ss=1):
        """pixel centres (at ss) -> lon, lat"""
        lon = self.lon0 + (np.asarray(x) + 0.5) / (self.k * self.scale * ss)
        lat = self.lat_top - (np.asarray(y) + 0.5) / (self.scale * ss)
        return lon, lat


def fit_view(bbox, w, h, safe, pad=0.06, min_width_deg=8.0):
    """bbox (lon0, lat0, lon1, lat1) placed in the safe box (x0, y0, x1, y1) of a w x h frame."""
    lon0, lat0, lon1, lat1 = bbox
    lat0, lat1 = max(lat0, -80.0), min(lat1, 84.0)
    cl, ct = (lon0 + lon1) / 2, (lat0 + lat1) / 2
    k = math.cos(math.radians(max(-70.0, min(70.0, ct))))
    dlon = max(lon1 - lon0, min_width_deg)
    dlat = max(lat1 - lat0, min_width_deg * 0.5)
    sw, sh = (safe[2] - safe[0]) * (1 - 2 * pad), (safe[3] - safe[1]) * (1 - 2 * pad)
    scale = min(sw / (dlon * k), sh / dlat)
    scale = min(scale, w / (360 * k) * 40)  # never closer than ~1/40 of the world width
    cx, cy = (safe[0] + safe[2]) / 2, (safe[1] + safe[3]) / 2
    return View(cl - cx / (k * scale), ct + cy / scale, scale, k, w, h)


def raster_polys(polys, view, ss, shape, out=None, value=1):
    """Fill polygons (holes respected per polygon) into out (2D array) with value."""
    if out is None:
        out = np.zeros(shape, np.uint8)
    H2, W2 = shape
    for rings in polys:
        xs, ys = view.xy(rings[0][:, 0], rings[0][:, 1], ss)
        x0, x1 = int(max(0, math.floor(xs.min()))), int(min(W2, math.ceil(xs.max()) + 1))
        y0, y1 = int(max(0, math.floor(ys.min()))), int(min(H2, math.ceil(ys.max()) + 1))
        if x1 <= x0 or y1 <= y0:
            continue
        img = Image.new("1", (x1 - x0, y1 - y0), 0)
        d = ImageDraw.Draw(img)
        d.polygon(list(zip((xs - x0).tolist(), (ys - y0).tolist())), fill=1)
        for hole in rings[1:]:
            hx, hy = view.xy(hole[:, 0], hole[:, 1], ss)
            d.polygon(list(zip((hx - x0).tolist(), (hy - y0).tolist())), fill=0)
        m = np.asarray(img, dtype=bool)
        out[y0:y1, x0:x1][m] = value
    return out


def downsample(a, ss=SS):
    """box filter by ss (float32). Strided adds: several times faster than reshape().mean()"""
    h, w = a.shape[0] // ss, a.shape[1] // ss
    a = a[:h * ss, :w * ss]
    out = np.zeros((h, w), np.float32)
    for dy in range(ss):
        for dx in range(ss):
            out += a[dy::ss, dx::ss]
    out *= 1.0 / (ss * ss)
    return out


# ------------------------------------------------------------------ fonts and text

_FONTS = {}


def font(bold, size):
    size = max(8, int(round(size)))
    key = (bold, size)
    if key not in _FONTS:
        try:
            _FONTS[key] = ImageFont.truetype(FONT_BOLD if bold else FONT_REG, size)
        except OSError:
            _FONTS[key] = ImageFont.load_default()
    return _FONTS[key]


def text_w(d, s, f):
    return d.textlength(s, font=f)


def wrap(d, s, f, max_w, max_lines=2):
    words, lines, cur = s.split(), [], ""
    for w_ in words:
        t = (cur + " " + w_).strip()
        if text_w(d, t, f) <= max_w or not cur:
            cur = t
        else:
            lines.append(cur)
            cur = w_
    if cur:
        lines.append(cur)
    return lines if len(lines) <= max_lines else None


def fit_lines(d, s, bold, size, max_w, max_lines=2, min_size=12):
    """Biggest font (<= size) at which s fits in max_lines lines of max_w."""
    while True:
        f = font(bold, size)
        lines = wrap(d, s, f, max_w, max_lines)
        if lines or size <= min_size:
            return f, lines or [s]
        size *= 0.92


def shadow_text(d, xy, s, f, fill, alpha=255, anchor="la", sh=2):
    if alpha <= 0:
        return
    x, y = xy
    d.text((x + sh, y + sh), s, font=f, fill=(0, 0, 0, int(alpha * 0.6)), anchor=anchor)
    d.text((x, y), s, font=f, fill=tuple(fill) + (int(alpha),), anchor=anchor)


def ease(t):
    t = min(max(t, 0.0), 1.0)
    return t * t * (3 - 2 * t)


def hex_rgb(h, default):
    m = re.fullmatch(r"#?([0-9a-fA-F]{6})", str(h or ""))
    if not m:
        return default
    v = m.group(1)
    return tuple(int(v[i:i + 2], 16) for i in (0, 2, 4))


def year_text(y, bc):
    y = int(math.floor(y + 1e-6))
    return f"{-y} {bc}" if y < 0 else str(y)


# ------------------------------------------------------------------ spec

def load_spec(spec):
    s = dict(spec)
    try:
        s["start_year"] = int(s["start_year"])
        s["end_year"] = int(s["end_year"])
    except (KeyError, TypeError, ValueError):
        raise UserError("start_year and end_year are required (whole years; BC as negative numbers)")
    if s["end_year"] <= s["start_year"]:
        raise UserError("end_year must be after start_year")
    s["match"] = [norm(x) for x in s.get("match") or [] if norm(x)]
    if not s["match"]:
        raise UserError("match: give the state's name as the border data spells it (map_lookup finds it)")
    s["exclude"] = {norm(x) for x in s.get("exclude") or []}
    s["vassals"] = {norm(x) for x in s.get("vassals") or []}
    s["seconds"] = float(s.get("seconds") or 30)
    if not 8 <= s["seconds"] <= 600:
        raise UserError("seconds must be between 8 and 600")
    s["color"] = hex_rgb(s.get("color"), (214, 158, 62))
    s.setdefault("title", "")
    s.setdefault("subtitle", "")
    s.setdefault("bc_label", "BC")
    leg = s.get("legend") or {}
    s["legend"] = {"main": leg.get("main") or "", "vassal": leg.get("vassal") or ""}
    for key in ("cities", "events", "labels", "stages", "divisions"):
        s[key] = list(s.get(key) or [])
    return s


def pick_snapshots(spec, years):
    a, b = spec["start_year"], spec["end_year"]
    allowed = sorted(set(int(y) for y in spec["snapshots"])) if spec.get("snapshots") else list(years)
    for y in allowed:
        if y not in years:
            raise UserError(f"snapshots: the border data has no year {y}. Years: {', '.join(map(str, years))}")
    before = [y for y in allowed if y <= a]
    after = [y for y in allowed if y >= b]
    S = ([before[-1]] if before else []) + [y for y in allowed if a < y < b] + ([after[0]] if after else [])
    S = sorted(set(S))
    if not S:
        raise UserError("no border snapshot near these years")
    return S


# ------------------------------------------------------------------ geometry of the story

class Story:
    """Everything that does not change per frame: masks, change times, labels."""

    def __init__(self, spec, W, H):
        self.spec, self.W, self.H = spec, W, H
        self.s = min(W, H) / 1080.0
        self.warnings = []
        years = dataset_years()
        self.S = pick_snapshots(spec, years)
        self.layout()

        # territory per snapshot (lon/lat polygons first, for the view)
        self.parts = {}
        lon0 = lat0 = 1e9
        lon1 = lat1 = -1e9
        for y in self.S:
            main, vas = [], []
            for f in features(y):
                nm = names_of(f)
                if nm[0] in spec["exclude"] or not any(n in spec["match"] for n in nm):
                    continue
                ps = polygons(f["geometry"])
                (vas if nm[0] in spec["vassals"] else main).append(ps)
                for p in ps:
                    r = p[0]
                    lon0, lon1 = min(lon0, r[:, 0].min()), max(lon1, r[:, 0].max())
                    lat0, lat1 = min(lat0, r[:, 1].min()), max(lat1, r[:, 1].max())
            self.parts[y] = (main, vas)
        found = [y for y in self.S if self.parts[y][0] or self.parts[y][1]]
        if not found:
            raise UserError(f"nothing in the border data matches {spec['match']} in the years {self.S}. Use map_lookup to find the name.")
        missing = [y for y in self.S if y not in found]
        if missing:
            self.warnings.append(f"no matching territory in the data for {', '.join(map(str, missing))}")
        self.data_years = found

        v = spec.get("view")
        if v:
            bbox = (float(v["min_lon"]), float(v["min_lat"]), float(v["max_lon"]), float(v["max_lat"]))
        else:
            bbox = (lon0, lat0, lon1, lat1)
            for c in spec["cities"]:  # keep the cities in the picture
                bbox = (min(bbox[0], c["lon"]), min(bbox[1], c["lat"]), max(bbox[2], c["lon"]), max(bbox[3], c["lat"]))
        self.view = fit_view(bbox, W, H, self.safe)
        self.shape2 = (H * SS, W * SS)

        t0 = time.time()
        self.masks = {}
        self.vmasks = {}
        for y in self.S:
            main, vas = self.parts[y]
            m = np.zeros(self.shape2, np.uint8)
            for ps in main:
                raster_polys(ps, self.view, SS, self.shape2, m)
            vm = np.zeros(self.shape2, np.uint8)
            for ps in vas:
                raster_polys(ps, self.view, SS, self.shape2, vm)
            m |= vm
            # drop slivers thinner than about one output pixel (thin data artefacts look like stray lines)
            m = ndimage.binary_opening(m.astype(bool), iterations=SS, border_value=1)
            self.masks[y] = m
            vm = vm.astype(bool) & m
            self.vmasks[y] = vm
        log(f"masks {time.time() - t0:.1f}s")
        self.timeline()
        t0 = time.time()
        self.build_segments()
        log(f"segments {time.time() - t0:.1f}s")
        self.place_labels()
        self.build_divisions()

    # ---- frame layout: header, caption, legend and the safe box for the map
    def layout(self):
        W, H, s = self.W, self.H, self.s
        self.m = 56 * s
        self.portrait = H > W * 1.05
        sp = self.spec
        probe = ImageDraw.Draw(Image.new("RGBA", (W, H)))
        yw = text_w(probe, "8888", font(True, 110 * s))
        if self.portrait:
            self.f_title, self.title_lines = fit_lines(probe, sp["title"], True, 62 * s, W - 2 * self.m, 2) if sp["title"] else (None, [])
            y = self.m
            y += len(self.title_lines) * 72 * s
            self.f_sub, self.sub_lines = fit_lines(probe, sp["subtitle"], False, 28 * s, W - 2 * self.m, 2) if sp["subtitle"] else (None, [])
            self.sub_y = y + 6 * s
            y = self.sub_y + len(self.sub_lines) * 36 * s
            self.year_xy, self.year_anchor, self.f_year = (W / 2, y + 12 * s), "ma", font(True, 120 * s)
            header_bottom = y + 150 * s
        else:
            tw = W - 3 * self.m - yw
            self.f_title, self.title_lines = fit_lines(probe, sp["title"], True, 64 * s, tw, 1) if sp["title"] else (None, [])
            self.f_sub, self.sub_lines = fit_lines(probe, sp["subtitle"], False, 26 * s, tw, 2) if sp["subtitle"] else (None, [])
            self.sub_y = self.m + (80 * s if self.title_lines else 0)
            self.year_xy, self.year_anchor, self.f_year = (W - self.m, self.m - 16 * s), "ra", font(True, 110 * s)
            header_bottom = max(self.sub_y + len(self.sub_lines) * 32 * s, self.m + 120 * s)
        self.header_bottom = header_bottom
        # bottom: credit line, legend, caption
        self.f_credit = font(False, max(11, 15 * s))
        cw = text_w(probe, CREDIT, self.f_credit)
        self.credit_lines = [CREDIT] if cw <= W - 2 * 24 * s else wrap(probe, CREDIT, self.f_credit, W - 48 * s, 3) or [CREDIT]
        credit_h = len(self.credit_lines) * 20 * s + 22 * s
        self.f_leg = font(False, 20 * s)
        leg_items = [x for x in (sp["legend"]["main"], sp["legend"]["vassal"] if sp["vassals"] or any(st.get("vassal") for st in sp["stages"]) else "") if x]
        self.leg_items = leg_items
        leg_w = max([text_w(probe, x, self.f_leg) for x in leg_items] or [0]) + 40 * s
        leg_h = len(leg_items) * 32 * s
        self.leg_xy = (self.m, H - credit_h - leg_h - 8 * s)
        self.f_cap = font(True, 32 * s)
        if self.portrait or W < 1.5 * H:
            self.cap_max_w = W - 2 * self.m
            self.cap_bottom = self.leg_xy[1] - 16 * s
        else:
            self.cap_max_w = W - 2 * (self.m + leg_w + 24 * s)
            self.cap_bottom = H - credit_h - 24 * s
        cap_top = self.cap_bottom - 2 * 42 * s - 24 * s
        top = header_bottom * (0.7 if not self.portrait else 1.0)
        self.safe = (self.m, top, W - self.m, min(cap_top, self.leg_xy[1]) if self.portrait else cap_top + 40 * s)

    def timeline(self):
        sec = self.spec["seconds"]
        self.t_intro = 2.0
        self.t_final = 4.5 if (self.spec["divisions"] or self.spec.get("final_text")) else 0.0
        self.t_hold = 2.5
        self.t_grow = sec - self.t_intro - self.t_final - self.t_hold
        if self.t_grow < 4:
            raise UserError(f"seconds too short: at least {math.ceil(self.t_intro + self.t_final + self.t_hold + 4)} s for this map")
        self.total = sec
        self.nframes = int(round(sec * FPS))
        Y0, Y1 = self.spec["start_year"], self.spec["end_year"]
        self.soft = max(0.25, (Y1 - Y0) / self.t_grow * 0.35)  # years of soft edge (about 0.35 s on screen)

    def soft_for(self, span):
        """years of soft edge for a change that takes `span` years: the moving front stays a narrow band"""
        return self.soft if span <= 0 else max(min(self.soft, 0.04 * span), 0.02)

    def year_at(self, t):
        Y0, Y1 = self.spec["start_year"], self.spec["end_year"]
        return Y0 + (Y1 - Y0) * min(max((t - self.t_intro) / self.t_grow, 0.0), 1.0)

    def t_of_year(self, y):
        Y0, Y1 = self.spec["start_year"], self.spec["end_year"]
        return self.t_intro + (y - Y0) / (Y1 - Y0) * self.t_grow

    # ---- distances on the 1x grid (fast), read back per supersampled pixel
    def dist_from(self, held2, idx, seed=None):
        """distance (1x pixels) from held2 (or the seed point) for the flat supersampled indices idx"""
        H, W = self.H, self.W
        if held2 is not None and held2.any():
            held1 = downsample(held2.astype(np.float32)) > 0.25
            if not held1.any():
                held1 = np.zeros((H, W), bool)
                ys, xs = np.nonzero(held2)
                held1[ys[0] // SS, xs[0] // SS] = True
        else:
            held1 = np.zeros((H, W), bool)
            sx, sy = seed if seed is not None else (W / 2, H / 2)
            held1[int(min(max(sy, 0), H - 1)), int(min(max(sx, 0), W - 1))] = True
        d1 = ndimage.distance_transform_edt(~held1)
        ys, xs = np.unravel_index(idx, self.shape2)
        d = d1[ys // SS, xs // SS]
        if d.size:
            # a little smooth noise, so the moving front is not a copy of the old border's shape
            d = d + self.noise()[ys // SS, xs // SS] * 0.07 * (d.max() - d.min())
        return d

    def noise(self):
        if getattr(self, "_noise", None) is None:
            rng = np.random.default_rng(1279)
            yy, xx = np.mgrid[0:self.H, 0:self.W].astype(np.float32)
            n = np.zeros((self.H, self.W), np.float32)
            for wl, a in ((260, 0.5), (110, 0.3), (45, 0.2)):
                for _ in range(2):
                    th, ph = rng.uniform(0, 2 * np.pi, 2)
                    n += a / 2 * np.sin((xx * np.cos(th) + yy * np.sin(th)) * 2 * np.pi / (wl * self.s) + ph)
            self._noise = n
        return self._noise

    def seed_point(self, mask2):
        o = self.spec.get("origin")
        if o:
            x, y = self.view.xy(o["lon"], o["lat"])
            return float(x), float(y)
        if self.spec["cities"]:
            c = sorted(self.spec["cities"], key=lambda c: c.get("year", -1e9))[0]
            x, y = self.view.xy(c["lon"], c["lat"])
            return float(x), float(y)
        m1 = downsample(mask2.astype(np.float32)) > 0.5
        if m1.any():
            d = ndimage.distance_transform_edt(m1)
            y, x = np.unravel_index(np.argmax(d), d.shape)
            return float(x), float(y)
        return None

    def wobble(self, lon, lat, amp):
        """smooth pseudo-random offset (degrees), so a split along a line of longitude/latitude looks like a border"""
        rng = np.random.default_rng(1206)
        out = []
        for _ in range(2):
            n = np.zeros_like(lon)
            for wl, a in ((7.0, 0.6), (2.6, 0.4)):
                th, ph = rng.uniform(0, 2 * np.pi, 2)
                n += a * np.sin((lon * np.cos(th) + lat * np.sin(th)) * 2 * np.pi / wl + ph)
            out.append(n * amp)
        return lon + out[0], lat + out[1]

    def stage_pixels(self, st, Ma, Mb, Ya):
        """flat indices (supersampled) of the end territory that stage st covers"""
        cand = Mb.copy()
        pols = [norm(p) for p in st.get("polities") or []]
        if pols:
            year = int(st.get("year", Ya))
            if year not in dataset_years():
                raise UserError(f"stages: the border data has no year {year}")
            feats = [f for f in features(year) if norm(f["properties"].get("NAME")) in pols]
            unknown = sorted(set(pols) - {norm(f["properties"].get("NAME")) for f in feats})
            if unknown:
                self.warnings.append(f"stage {st.get('from')}-{st.get('to')}: no state called {', '.join(unknown)} in {year}")
            pm = np.zeros(self.shape2, np.uint8)
            for f in feats:  # each stage's own polygons, so overlapping neighbours in the data take nothing away
                raster_polys(polygons(f["geometry"]), self.view, SS, self.shape2, pm)
            # same sliver clean-up as the territory masks
            cand &= ndimage.binary_opening(pm.astype(bool), iterations=SS, border_value=1)
        idx = np.flatnonzero(cand)
        area = st.get("area") or {}
        if area and idx.size:
            ys, xs = np.unravel_index(idx, self.shape2)
            lon, lat = self.view.lonlat(xs, ys, SS)
            lon, lat = self.wobble(lon, lat, float(st.get("wobble", 0.7)))
            ok = np.ones(idx.size, bool)
            if "min_lon" in area:
                ok &= lon >= float(area["min_lon"])
            if "max_lon" in area:
                ok &= lon < float(area["max_lon"])
            if "min_lat" in area:
                ok &= lat >= float(area["min_lat"])
            if "max_lat" in area:
                ok &= lat < float(area["max_lat"])
            idx = idx[ok]
        return idx

    def build_segments(self):
        self.segs = []
        S = self.S
        stages = [dict(st) for st in self.spec["stages"]]
        for st in stages:
            st["from"], st["to"] = float(st["from"]), float(st["to"])
            if st["to"] < st["from"]:
                raise UserError(f"stage {st['from']}-{st['to']}: 'to' is before 'from'")
        used = set()
        for k in range(max(1, len(S) - 1)):
            Ya = S[k]
            Yb = S[k + 1] if k + 1 < len(S) else S[k]
            Ma, Mb = self.masks[Ya], self.masks[Yb]
            seg = {"Ya": Ya, "Yb": Yb}
            flat_b = Mb.ravel()
            staged = np.zeros(Mb.size, np.int32) - 1
            mine = [(i, st) for i, st in enumerate(stages) if Ya < st["to"] <= Yb or (k == 0 and st["to"] <= Ya)]
            for i, st in mine:
                idx = self.stage_pixels(st, Ma, Mb, Ya)
                idx = idx[staged[idx] < 0]
                staged[idx] = i
                if idx.size:
                    used.add(i)
            gained = flat_b & ~Ma.ravel()
            any_stage = (staged >= 0).any()
            if any_stage:
                # land gained here that no stage names takes the stage of the nearest named pixel
                st1 = np.full((self.H, self.W), -1, np.int32)
                sid = np.flatnonzero(staged >= 0)
                ys, xs = np.unravel_index(sid, self.shape2)
                st1[ys // SS, xs // SS] = staged[sid]
                _, (iy, ix) = ndimage.distance_transform_edt(st1 < 0, return_indices=True)
                ids_ = np.flatnonzero(gained & (staged < 0))
                if ids_.size:
                    ys, xs = np.unravel_index(ids_, self.shape2)
                    staged[ids_] = st1[iy[ys // SS, xs // SS], ix[ys // SS, xs // SS]]
            base = (Ma.ravel() & flat_b & (staged < 0))
            gidx, gt, gs = [], [], []
            vas_extra = np.zeros(Mb.size, bool)
            if any_stage:
                order = sorted({int(i) for i in np.unique(staged) if i >= 0}, key=lambda i: (stages[i]["from"], stages[i]["to"]))
                for i in order:
                    st = stages[i]
                    idx = np.flatnonzero(staged == i)
                    if st.get("vassal"):
                        vas_extra[idx] = True
                    if st["from"] == st["to"]:
                        t = np.full(idx.size, st["from"])
                    else:
                        held = base.copy()
                        for j in order:
                            if stages[j]["to"] <= st["from"]:
                                held[staged == j] = True
                        d = self.dist_from(held.reshape(Mb.shape) if held.any() else None, idx, self.seed_point(Mb))
                        t = st["from"] + (d - d.min()) / max(d.max() - d.min(), 1e-6) * (st["to"] - st["from"])
                    gidx.append(idx)
                    gt.append(t)
                    gs.append(np.full(idx.size, self.soft_for(st["to"] - st["from"]), np.float32))
            else:
                idx = np.flatnonzero(gained)
                if idx.size:
                    held = base.reshape(Mb.shape)
                    d = self.dist_from(held if held.any() else None, idx, self.seed_point(Mb))
                    gidx.append(idx)
                    gt.append(Ya + (d - d.min()) / max(d.max() - d.min(), 1e-6) * (Yb - Ya))
                    gs.append(np.full(idx.size, self.soft_for(Yb - Ya), np.float32))
            lidx = np.flatnonzero(Ma.ravel() & ~flat_b)
            lt = np.zeros(0)
            if lidx.size:
                keep = flat_b.reshape(Mb.shape)
                d = self.dist_from(keep if keep.any() else None, lidx, self.seed_point(Ma))
                # far from what is kept = lost first
                lt = Ya + (1 - (d - d.min()) / max(d.max() - d.min(), 1e-6)) * (Yb - Ya)
            seg["base"] = base.reshape(Mb.shape)
            seg["gidx"] = np.concatenate(gidx) if gidx else np.zeros(0, np.int64)
            seg["gt"] = np.concatenate(gt).astype(np.float32) if gt else np.zeros(0, np.float32)
            seg["gs"] = np.concatenate(gs) if gs else np.zeros(0, np.float32)
            seg["lidx"], seg["lt"] = lidx, lt.astype(np.float32)
            seg["ls"] = self.soft_for(Yb - Ya)
            va = self.vmasks[Ya].ravel() | vas_extra
            vb = self.vmasks[Yb].ravel() | vas_extra
            seg["vas_a"] = downsample(va.reshape(Mb.shape).astype(np.float32))
            seg["vas_b"] = downsample(vb.reshape(Mb.shape).astype(np.float32))
            # land that changes hands takes its vassal status when it changes hands, the rest at mid-segment
            seg["moving"] = downsample((gained | (Ma.ravel() & ~flat_b)).reshape(Mb.shape).astype(np.float32))
            self.segs.append(seg)
        for i, st in enumerate(stages):
            if i not in used:
                self.warnings.append(f"stage {st['from']:g}-{st['to']:g} covered no land of the end territory (check polities/area/year)")
        # free the big per-year masks; the segments hold what is needed
        self.masks_end = self.masks[S[-1]]
        self.masks = None

    def alpha2(self, y):
        """territory coverage 0..1 at supersampled size for year y, and the soft front"""
        seg = self.segs[-1]
        for s_ in self.segs:
            if y < s_["Yb"]:
                seg = s_
                break
        a = seg["base"].astype(np.float32)
        flat = a.ravel()
        front = []
        if seg["gidx"].size:
            v = np.clip((y - seg["gt"]) / seg["gs"] + 1.0, 0, 1)
            flat[seg["gidx"]] = v
            front.append(seg["gidx"][(v > 0.02) & (v < 0.98)])
        if seg["lidx"].size:
            v = 1 - np.clip((y - seg["lt"]) / seg["ls"] + 1.0, 0, 1)
            flat[seg["lidx"]] = v
            front.append(seg["lidx"][(v > 0.02) & (v < 0.98)])
        mid = (seg["Ya"] + seg["Yb"]) / 2
        mv = seg["moving"]
        vas = seg["vas_b"] * mv + (seg["vas_a"] if y < mid else seg["vas_b"]) * (1 - mv)
        return a, (np.concatenate(front) if front else np.zeros(0, np.int64)), vas

    # ---- final view: groups (e.g. the four khanates) with borders between them
    def build_divisions(self):
        self.div_line = None
        self.div_labels = []
        divs = self.spec["divisions"]
        if not divs:
            return
        Y1 = self.spec["end_year"]
        y = min(self.S, key=lambda v: (abs(v - Y1), -v))
        g = np.zeros(self.shape2, np.int16)
        for i, dv in enumerate(divs):
            names = {norm(n) for n in dv.get("names") or []}
            for f in features(y):
                if norm(f["properties"].get("NAME")) in names:
                    raster_polys(polygons(f["geometry"]), self.view, SS, self.shape2, g, i + 1)
        g[~self.masks_end] = 0
        b = np.zeros(self.shape2, bool)
        for dy, dx in ((0, 1), (1, 0)):
            o = np.roll(np.roll(g, -dy, 0), -dx, 1)
            b |= (g != o) & (g > 0) & (o > 0)
        b = ndimage.binary_dilation(b, iterations=max(1, int(round(1.6 * self.s * SS / 2))))
        self.div_line = downsample(b.astype(np.float32))
        g1 = g[::SS, ::SS]
        for i, dv in enumerate(divs):
            m1 = g1 == i + 1
            if not m1.any():
                self.warnings.append(f"division '{dv.get('label')}': none of {dv.get('names')} found in {y}")
                continue
            if "lon" in dv and "lat" in dv:
                x, yy = self.view.xy(dv["lon"], dv["lat"])
                self.div_labels.append((dv.get("label", ""), float(x), float(yy), None))
            else:
                # widest spot of the group that keeps clear of city names
                free = m1.copy()
                pad = 14 * self.s
                for b in self.city_boxes:
                    free[max(0, int(b[1] - pad)):int(b[3] + pad), max(0, int(b[0] - pad * 3)):int(b[2] + pad * 3)] = False
                d = ndimage.distance_transform_edt(free if free.sum() > m1.sum() * 0.2 else m1)
                yy, x = np.unravel_index(np.argmax(d), d.shape)
                self.div_labels.append((dv.get("label", ""), float(x), float(yy), float(d.max())))

    # ---- cities: label on the side with room (no overlap with other labels, header or caption)
    def place_labels(self):
        s = self.s
        probe = ImageDraw.Draw(Image.new("RGBA", (self.W, self.H)))
        self.f_city = font(False, 22 * s)
        boxes = [(0, 0, self.W, self.header_bottom * 0.75 if not self.portrait else self.header_bottom),
                 (self.W / 2 - self.cap_max_w / 2, self.cap_bottom - 100 * s, self.W / 2 + self.cap_max_w / 2, self.H)]
        self.cities = []
        self.city_boxes = []
        r = 6 * s

        def hit(b):
            return any(not (b[2] < o[0] or b[0] > o[2] or b[3] < o[1] or b[1] > o[3]) for o in boxes)

        for c in self.spec["cities"]:
            x, y = self.view.xy(c["lon"], c["lat"])
            x, y = float(x), float(y)
            if not (0 <= x < self.W and 0 <= y < self.H):
                self.warnings.append(f"city {c.get('name')} is outside the map view")
                continue
            name = str(c.get("name", ""))
            tw, th = text_w(probe, name, self.f_city), 26 * s
            opts = [("lm", x + 2 * r, y, (x + 2 * r, y - th / 2, x + 2 * r + tw, y + th / 2)),
                    ("rm", x - 2 * r, y, (x - 2 * r - tw, y - th / 2, x - 2 * r, y + th / 2)),
                    ("mb", x, y - 2 * r, (x - tw / 2, y - 2 * r - th, x + tw / 2, y - 2 * r)),
                    ("mt", x, y + 2 * r, (x - tw / 2, y + 2 * r, x + tw / 2, y + 2 * r + th))]
            choice = None
            for o in opts:
                b = o[3]
                if b[0] >= 4 and b[2] <= self.W - 4 and b[1] >= 4 and b[3] <= self.H - 4 and not hit(b):
                    choice = o
                    break
            if choice is None:
                choice = opts[0] if opts[0][3][2] <= self.W - 4 else opts[1]
                self.warnings.append(f"city label {name} overlaps another label")
            boxes.append(choice[3])
            boxes.append((x - r, y - r, x + r, y + r))
            self.city_boxes += [choice[3], (x - r, y - r, x + r, y + r)]
            self.cities.append({"name": name, "x": x, "y": y, "anchor": choice[0], "tx": choice[1], "ty": choice[2],
                                "year": float(c.get("year", self.spec["start_year"])), "until": c.get("until")})
        self.free_labels = []
        for lb in self.spec["labels"]:
            x, y = self.view.xy(lb["lon"], lb["lat"])
            self.free_labels.append({"text": str(lb.get("text", "")), "x": float(x), "y": float(y),
                                     "from": float(lb.get("from_year", self.spec["start_year"])), "until": lb.get("until_year")})
        # event captions: one at a time, at least 1.8 s each, at most 3 s unless it is the last
        ev = sorted(({"year": float(e["year"]), "text": str(e.get("text", ""))} for e in self.spec["events"]), key=lambda e: e["year"])
        t_end = self.t_intro + self.t_grow + self.t_hold
        last = -1e9
        for e in ev:
            e["t0"] = max(self.t_of_year(e["year"]), last + 1.8, 0.6)
            last = e["t0"]
        for i, e in enumerate(ev):
            nxt = ev[i + 1]["t0"] if i + 1 < len(ev) else t_end
            e["t1"] = min(nxt, e["t0"] + 3.0) if i + 1 < len(ev) else t_end
            if e["t0"] > t_end - 0.8:
                self.warnings.append(f"event {e['year']:g} comes too late to be shown (too many events close together)")
        self.events = [e for e in ev if e["t0"] <= t_end - 0.8]
        late = [e for e in ev if e["t0"] - self.t_of_year(e["year"]) > 1.5]
        if late:
            self.warnings.append("some events are close together; their captions are shown a little later than their year")

    # ------------------------------------------------------------------ drawing
    def base_map(self):
        W, H, v = self.W, self.H, self.view
        W2, H2 = W * SS, H * SS
        img = Image.new("RGB", (W2, H2), OCEAN)
        d = ImageDraw.Draw(img)
        lw = max(1, int(round(1.1 * self.s * SS)))
        for f in ne_features("ne_50m_land"):
            for rings in polygons(f["geometry"]):
                xs, ys = v.xy(rings[0][:, 0], rings[0][:, 1], SS)
                if xs.max() < 0 or xs.min() > W2 or ys.max() < 0 or ys.min() > H2:
                    continue
                d.polygon(list(zip(xs.tolist(), ys.tolist())), fill=LAND, outline=COAST, width=lw)
                for hole in rings[1:]:  # inland seas such as the Caspian are holes in the land
                    hx, hy = v.xy(hole[:, 0], hole[:, 1], SS)
                    d.polygon(list(zip(hx.tolist(), hy.tolist())), fill=OCEAN, outline=COAST, width=lw)
        for f in ne_features("ne_50m_lakes"):
            for rings in polygons(f["geometry"]):
                xs, ys = v.xy(rings[0][:, 0], rings[0][:, 1], SS)
                if xs.max() < 0 or xs.min() > W2 or ys.max() < 0 or ys.min() > H2:
                    continue
                d.polygon(list(zip(xs.tolist(), ys.tolist())), fill=OCEAN)
        zoom = v.scale * v.k * 360 / W  # how many frame widths the world is wide
        rank = 5 if zoom < 6 else 7
        for f in ne_features("ne_50m_rivers_lake_centerlines"):
            if (f["properties"].get("scalerank") or 9) > rank or not f.get("geometry"):
                continue
            g = f["geometry"]
            lines = [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"] if g["type"] == "MultiLineString" else []
            for ln in lines:
                a = np.asarray([p[:2] for p in ln])
                xs, ys = v.xy(a[:, 0], a[:, 1], SS)
                d.line(list(zip(xs.tolist(), ys.tolist())), fill=RIVER, width=max(1, int(round(0.9 * self.s * SS))))
        base = np.asarray(img.resize((W, H), Image.BOX), dtype=np.float32)
        # faint graticule
        g = Image.new("L", (W, H), 0)
        gd = ImageDraw.Draw(g)
        step = 15 if zoom < 8 else 10 if zoom < 16 else 5
        lon_a, lat_b = v.lonlat(0, H)
        lon_b, lat_a = v.lonlat(W, 0)
        for lon in range(int(math.floor(lon_a / step) * step), int(lon_b) + step, step):
            x, _ = v.xy(lon, 0)
            gd.line([(float(x), 0), (float(x), H)], fill=255, width=1)
        for lat in range(int(math.floor(lat_b / step) * step), int(lat_a) + step, step):
            _, y = v.xy(0, lat)
            gd.line([(0, float(y)), (W, float(y))], fill=255, width=1)
        ga = np.asarray(g, dtype=np.float32)[..., None] / 255 * 0.05
        base = base * (1 - ga) + 255 * ga
        yy, xx = np.mgrid[0:H, 0:W]
        r = np.sqrt(((xx - W / 2) / (W / 2)) ** 2 + ((yy - H / 2) / (H / 2)) ** 2)
        base *= (1 - 0.35 * np.clip(r - 0.55, 0, 1) ** 1.5)[..., None]
        # darker behind the header so the title reads well
        shade = 1 - 0.55 * np.clip(1 - np.arange(H, dtype=np.float32) / max(self.header_bottom * 1.1, 1), 0, 1) ** 1.6
        base *= shade[:, None, None]
        self.base = base.astype(np.float32)
        self.base_u8 = np.clip(base, 0, 255).astype(np.uint8)


class Renderer:
    def __init__(self, story):
        self.st = story
        sp = story.spec
        self.fill = np.array(sp["color"], np.float32)
        self.edge_c = np.minimum(self.fill * 1.15 + 50, 255)
        self.front_c = np.minimum(self.fill * 0.5 + 140, 255)
        s = story.s
        self.f_sub = story.f_sub
        self.f_leg = story.f_leg
        self.f_label = font(True, 26 * s)

    def frame(self, i):
        st, sp, s = self.st, self.st.spec, self.st.s
        W, H = st.W, st.H
        t = i / FPS
        y = st.year_at(t)
        a2, front_idx, vas = st.alpha2(y)
        if t < st.t_intro:  # the first territory fades in during the intro
            a2 *= ease(t / 1.2)
        a = downsample(a2)
        # border line: coverage minus the smallest neighbour coverage (1 px, anti-aliased)
        p = np.pad(a, 1)
        edge = a - np.minimum(np.minimum(p[:-2, 1:-1], p[2:, 1:-1]), np.minimum(p[1:-1, :-2], p[1:-1, 2:]))
        np.clip(edge, 0, 1, out=edge)
        if front_idx.size:  # share of each output pixel that is on the moving front
            ys, xs = np.unravel_index(front_idx, a2.shape)
            front = np.bincount((ys // SS) * W + xs // SS, minlength=W * H).reshape(H, W).astype(np.float32) / (SS * SS)
        else:
            front = np.zeros((H, W), np.float32)
        t_fin = st.t_intro + st.t_grow + st.t_hold
        split = ease((t - t_fin) / 1.5) if st.t_final else 0.0
        arr = st.base_u8.copy()
        rows, cols = np.flatnonzero(a.any(axis=1)), np.flatnonzero(a.any(axis=0))
        if rows.size:  # blend only inside the territory's bounding box
            sl = (slice(rows[0], rows[-1] + 1), slice(cols[0], cols[-1] + 1))
            img = st.base[sl].copy()

            def lerp(target, amount):
                tmp = np.asarray(target, np.float32) - img
                tmp *= amount[..., None]
                img.__iadd__(tmp)

            lerp(self.fill, a[sl] * (0.72 - 0.37 * vas[sl]))
            lerp(self.edge_c, edge[sl] * 0.9)
            lerp(self.front_c, front[sl] * 0.4)
            if split > 0 and st.div_line is not None:
                lerp(np.array([20, 22, 28], np.float32), st.div_line[sl] * (split * 0.95))
            np.clip(img, 0, 255, out=img)
            arr[sl] = img.astype(np.uint8)
        out = Image.fromarray(arr).convert("RGBA")
        ov = Image.new("RGBA", out.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(ov)
        ta = 255 * ease(t / 1.0)

        # header
        if st.title_lines:
            for j, line in enumerate(st.title_lines):
                if st.portrait:
                    shadow_text(d, (W / 2, st.m + j * 72 * s), line, st.f_title, TEXT, ta, "ma")
                else:
                    shadow_text(d, (st.m, st.m - 4 * s), line, st.f_title, TEXT, ta)
        for j, line in enumerate(st.sub_lines):
            if st.portrait:
                shadow_text(d, (W / 2, st.sub_y + j * 36 * s), line, st.f_sub, MUTED, ta, "ma")
            else:
                shadow_text(d, (st.m + 4 * s, st.sub_y + j * 32 * s), line, st.f_sub, MUTED, ta)
        shadow_text(d, st.year_xy, year_text(y, sp["bc_label"]), st.f_year, TEXT, ta, st.year_anchor, sh=3)

        # free labels (regions, peoples)
        for lb in st.free_labels:
            al = ease((y - lb["from"]) / max(st.soft * 2, 1)) if t >= st.t_intro or lb["from"] <= sp["start_year"] else 0
            if lb["from"] <= sp["start_year"]:
                al = ease((t - 0.8) / 1.0)
            if lb["until"] is not None:
                al *= ease((float(lb["until"]) - y) / max(st.soft * 2, 1))
            al *= 1 - split
            if al > 0:
                shadow_text(d, (lb["x"], lb["y"]), lb["text"], self.f_label, (255, 246, 226), 255 * al * 0.9, "mm")

        # cities
        for c in st.cities:
            if c["year"] <= sp["start_year"]:
                ca = ease((t - 0.8) / 1.0)
            else:
                ca = ease((y - c["year"]) / max(st.soft * 2, 1)) if t >= st.t_intro else 0
            if c["until"] is not None:
                ca *= ease((float(c["until"]) - y) / max(st.soft * 2, 1))
            if ca <= 0:
                continue
            al = int(255 * ca)
            r = 6 * s
            d.ellipse((c["x"] - r, c["y"] - r, c["x"] + r, c["y"] + r), fill=(18, 20, 26, al), outline=TEXT + (al,), width=max(1, int(2 * s)))
            shadow_text(d, (c["tx"], c["ty"]), c["name"], st.f_city, TEXT, al, c["anchor"])

        # event caption
        cap = None
        for e in st.events:
            if e["t0"] <= t < e["t1"] + 0.4:
                ca = ease((t - e["t0"]) / 0.4) * ease((e["t1"] + 0.4 - t) / 0.4)
                cap = (f"{year_text(e['year'], sp['bc_label'])}  ·  {e['text']}", ca)
        if split > 0 and sp.get("final_text"):
            cap = (sp["final_text"], split)
        if cap and cap[1] > 0:
            self.caption(d, cap[0], cap[1])

        # final labels of the divisions
        if split > 0:
            for txt, x, yy, room in st.div_labels:
                f = self.f_label
                if room is not None:
                    size = 26 * s
                    while size > 17 * s and text_w(d, txt, font(True, size)) > room * 4:
                        size *= 0.9
                    f = font(True, size)
                shadow_text(d, (x, yy), txt, f, (255, 246, 226), 255 * split, "mm")

        # legend
        la = 255 * ease((t - 1.0) / 1.0)
        lx, ly = st.leg_xy
        for j, txt in enumerate(st.leg_items):
            yy = ly + j * 32 * s
            fa = 0.85 if j == 0 else 0.4
            d.rectangle((lx, yy, lx + 26 * s, yy + 18 * s), fill=tuple(int(c) for c in self.fill) + (int(fa * la),),
                        outline=tuple(int(c) for c in self.edge_c) + (int(la),))
            d.text((lx + 38 * s, yy + 9 * s), txt, font=self.f_leg, fill=TEXT + (int(la),), anchor="lm")
        # credit (required by the data licence)
        n = len(st.credit_lines)
        for j, line in enumerate(st.credit_lines):
            yy = st.H - 14 * s - (n - 1 - j) * 20 * s
            if n == 1 and not st.portrait:
                d.text((W - 24 * s, yy), line, font=st.f_credit, fill=MUTED + (200,), anchor="rd")
            else:
                d.text((W / 2, yy), line, font=st.f_credit, fill=MUTED + (200,), anchor="md")
        out = Image.alpha_composite(out, ov).convert("RGB")
        g = ease(t / 0.6) * ease((st.total - t) / 0.8)
        if g < 1:
            out = Image.fromarray((np.asarray(out).astype(np.float32) * g).astype(np.uint8))
        return out

    def caption(self, d, text, alpha):
        st, s = self.st, self.st.s
        f, lines = fit_lines(d, text, True, 32 * s, st.cap_max_w - 56 * s, 2, 16 * s)
        lh = getattr(f, "size", 16) * 1.3
        bw = max(text_w(d, ln, f) for ln in lines) + 56 * s
        bh = len(lines) * lh + 24 * s
        x0, x1 = st.W / 2 - bw / 2, st.W / 2 + bw / 2
        y1 = st.cap_bottom
        y0 = y1 - bh
        d.rounded_rectangle((x0, y0, x1, y1), 14 * s, fill=(12, 14, 20, int(190 * alpha)))
        for j, ln in enumerate(lines):
            d.text((st.W / 2, y0 + 12 * s + lh * (j + 0.5)), ln, font=f, fill=TEXT + (int(255 * alpha),), anchor="mm")


# ------------------------------------------------------------------ video

_R = None


def _render(i):
    return _R.frame(i).tobytes()


def encode(story, out, workers):
    global _R
    _R = Renderer(story)
    W, H = story.W, story.H
    tmp = out + ".part.mp4"
    ff = subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}",
                           "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-preset", "faster", "-crf", "20",
                           "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mp4", tmp], stdin=subprocess.PIPE)
    n = story.nframes
    last = -1
    try:
        if workers > 1:
            import multiprocessing as mp
            with mp.get_context("fork").Pool(workers) as pool:
                for i, buf in enumerate(pool.imap(_render, range(n), chunksize=4)):
                    ff.stdin.write(buf)
                    p = int(i * 100 / n)
                    if p != last:
                        print(f"PROGRESS {p}", flush=True)
                        last = p
        else:
            for i in range(n):
                ff.stdin.write(_render(i))
                p = int(i * 100 / n)
                if p != last:
                    print(f"PROGRESS {p}", flush=True)
                    last = p
        ff.stdin.close()
        if ff.wait() != 0:
            raise RuntimeError("ffmpeg failed")
        os.replace(tmp, out)
    finally:
        if ff.poll() is None:
            ff.kill()
        if os.path.exists(tmp):
            os.remove(tmp)


# ------------------------------------------------------------------ lookup (map_lookup tool)

def info(q):
    years = list(dataset_years())
    a = int(q.get("from_year", years[0]))
    b = int(q.get("to_year", years[-1]))
    res = {"dataset_years": years, "years_in_range": [y for y in years if a <= y <= b]}
    if q.get("query"):
        qq = norm(q["query"])
        found = []
        for y in res["years_in_range"]:
            names = {}
            for f in features(y):
                p = f["properties"]
                nm = [str(p.get(k) or "") for k in ("NAME", "SUBJECTO", "PARTOF")]
                if not any(qq in norm(x) for x in nm):
                    continue
                key = tuple(nm)
                box = names.setdefault(key, [1e9, 1e9, -1e9, -1e9])
                for poly in polygons(f["geometry"]):
                    r = poly[0]
                    box[0], box[1] = min(box[0], r[:, 0].min()), min(box[1], r[:, 1].min())
                    box[2], box[3] = max(box[2], r[:, 0].max()), max(box[3], r[:, 1].max())
            if names:
                found.append({"year": y, "states": [{"name": k[0], "subject_of": k[1], "part_of": k[2],
                                                     "bbox": [round(float(v), 1) for v in bx]} for k, bx in sorted(names.items())][:30]})
        res["matches"] = found[:60]
    r = q.get("region_of")
    if not q.get("query") and not r:
        res["hint"] = "Give `query` (part of a state's name) to list states, or `region_of` (match + year) with lookup_year. Without them this only lists the data years."
    if r:
        ry = int(r["year"])
        ly = int(q.get("lookup_year", ry))
        for yy in (ry, ly):
            if yy not in years:
                raise UserError(f"no border data for {yy}")
        match = {norm(x) for x in r.get("match") or []}
        polys = [p for f in features(ry) if any(n in match for n in names_of(f)) for p in polygons(f["geometry"])]
        if not polys:
            have = [y for y in years if any(n in match for f in features(y) for n in names_of(f))]
            hint = (f" These names have border data in: {', '.join(str(y) for y in have[:40])}. Use one of these years as region_of.year."
                    if have else " These names are not in the data in any year: use map_lookup with `query` to get the exact names.")
            raise UserError(f"region_of: nothing matches {sorted(match)} in {ry}." + hint)
        lo0 = min(p[0][:, 0].min() for p in polys)
        lo1 = max(p[0][:, 0].max() for p in polys)
        la0 = min(p[0][:, 1].min() for p in polys)
        la1 = max(p[0][:, 1].max() for p in polys)
        w, h = 900, 600
        v = fit_view((lo0, la0, lo1, la1), w, h, (0, 0, w, h), pad=0.01)
        reg = raster_polys(polys, v, 1, (h, w)).astype(bool)
        feats = features(ly)
        lab = np.zeros((h, w), np.int32)
        for i, f in enumerate(feats):
            raster_polys(polygons(f["geometry"]), v, 1, (h, w), lab, i + 1)
        ids, cnt = np.unique(lab[reg], return_counts=True)
        tot = reg.sum()
        out = []
        for i_, c in sorted(zip(ids.tolist(), cnt.tolist()), key=lambda x: -x[1]):
            if i_ == 0:
                out.append({"name": "(no state in the data)", "share_percent": round(100 * c / tot, 1)})
                continue
            f = feats[i_ - 1]
            ys, xs = np.nonzero(reg & (lab == i_))
            lon, lat = v.lonlat(xs, ys)
            out.append({"name": f["properties"].get("NAME"), "subject_of": f["properties"].get("SUBJECTO"),
                        "share_percent": round(100 * c / tot, 1),
                        "bbox": [round(float(lon.min()), 1), round(float(lat.min()), 1), round(float(lon.max()), 1), round(float(lat.max()), 1)]})
        res["region"] = {"of": sorted(match), "year": ry, "lookup_year": ly, "states": [o for o in out if o["share_percent"] >= 0.3][:40]}
    return res


# ------------------------------------------------------------------ main

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--spec")
    ap.add_argument("--out")
    ap.add_argument("--width", type=int, default=1280)
    ap.add_argument("--height", type=int, default=720)
    ap.add_argument("--workers", type=int, default=int(os.environ.get("MAP_WORKERS", "2")))
    ap.add_argument("--stills")
    ap.add_argument("--at", default="1.5,6,12,18,24")
    ap.add_argument("--info")
    a = ap.parse_args()
    try:
        if a.info:
            print("RESULT " + json.dumps(info(json.loads(a.info)), ensure_ascii=False), flush=True)
            return
        with open(a.spec) as f:
            spec = load_spec(json.load(f))
        if a.width % 2 or a.height % 2 or not (320 <= a.width <= 3840 and 320 <= a.height <= 3840):
            raise UserError("width/height must be even, 320..3840")
        t0 = time.time()
        story = Story(spec, a.width, a.height)
        story.base_map()
        log(f"prepared in {time.time() - t0:.1f}s, {story.nframes} frames")
        if a.stills:
            os.makedirs(a.stills, exist_ok=True)
            r = Renderer(story)
            global _R
            _R = r
            for tt in [float(x) for x in a.at.split(",")]:
                r.frame(min(int(tt * FPS), story.nframes - 1)).save(os.path.join(a.stills, f"t{tt:06.2f}.png"))
        else:
            encode(story, a.out, max(1, a.workers))
        print("RESULT " + json.dumps({"ok": True, "seconds": story.total, "width": story.W, "height": story.H,
                                      "data_years": story.data_years, "warnings": story.warnings}, ensure_ascii=False), flush=True)
    except UserError as e:
        print(f"ERROR: {e}", file=sys.stderr, flush=True)
        sys.exit(2)


if __name__ == "__main__":
    main()
