"""Map rendering engine for the Aral videos (PIL + numpy, no GPU).

Projection: Lambert azimuthal equal-area in km (pyproj), so sizes compare fairly.
Aral water: signed-distance morph between the late-1950s shoreline (Natural Earth
lakes_historic) and the present lakes (Natural Earth lakes). Shorelines between
those two are an approximation, calibrated to published areas.
"""
import json, os, math, pickle, subprocess
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter
from shapely.geometry import shape, box, Point, LineString, MultiLineString, Polygon, MultiPolygon
from shapely.ops import transform as shp_transform, unary_union, linemerge
from shapely.strtree import STRtree
from pyproj import Transformer
from scipy import ndimage

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "..", "data")
CACHE = os.environ.get("MAPVID_CACHE") or os.path.join(HERE, "..", "cache")
os.makedirs(CACHE, exist_ok=True)
FPS = 30

FONT_DIR = os.environ.get("MAPVID_FONTS") or next((d for d in (os.path.join(HERE, "..", "..", "fonts"), "/usr/share/fonts/opentype/inter") if os.path.isdir(d)), "fonts")
def font(size, weight="Bold"):
    return ImageFont.truetype(os.path.join(FONT_DIR, f"Inter-{weight}.otf"), int(size))

# palette
OCEAN = (22, 44, 66)
LAND = (214, 199, 165)
LAND_FOCUS = (232, 219, 188)
LAND_DIM = (188, 176, 150)
BORDER = (120, 104, 82)
RIVER = (64, 136, 190)
LAKE = (52, 118, 168)
WATER = np.array([46, 128, 186], np.float32)
WATER_SALTY = np.array([84, 160, 170], np.float32)
SHORE = np.array([24, 70, 110], np.float32)
SEABED = np.array([240, 232, 210], np.float32)
AMBER = (242, 177, 52)
WHITE = (255, 255, 255)
RED = (226, 82, 64)

def ease(x):
    x = min(1.0, max(0.0, x))
    return x * x * (3 - 2 * x)

def ramp(t, a, b):
    """0 before a, 1 after b, smooth in between (t, a, b in same units)."""
    if b <= a:
        return 1.0 if t >= a else 0.0
    return ease((t - a) / (b - a))

def load_geo(name):
    with open(os.path.join(DATA, f"ne_10m_{name}.geojson"), encoding="utf-8") as f:
        return json.load(f)["features"]


class World:
    """Natural Earth layers projected into one LAEA frame (km)."""

    def __init__(self, lon0, lat0, region, tag):
        self.lon0, self.lat0 = lon0, lat0
        self.tr = Transformer.from_crs("EPSG:4326",
            f"+proj=laea +lat_0={lat0} +lon_0={lon0} +units=km +ellps=WGS84", always_xy=True)
        ck = os.path.join(CACHE, f"world_{tag}.pkl")
        if os.path.exists(ck):
            self.__dict__.update(pickle.load(open(ck, "rb")))
            self._index()
            return
        rb = box(*region)
        def proj(g):
            g = g.intersection(rb)
            if g.is_empty:
                return None
            return shp_transform(lambda x, y, z=None: self.tr.transform(x, y), g)
        land = [proj(shape(f["geometry"])) for f in load_geo("land")]
        self.land = [g for g in land if g is not None]
        self.countries = {}
        for f in load_geo("admin_0_countries"):
            g = proj(shape(f["geometry"]).buffer(0))
            if g is not None:
                self.countries[f["properties"]["NAME"]] = g
        if "Baikonur" in self.countries and "Kazakhstan" in self.countries:
            self.countries["Kazakhstan"] = unary_union([self.countries["Kazakhstan"], self.countries.pop("Baikonur")])
        aral_hist = shape(load_geo("lakes_historic")[0]["geometry"]) if False else None
        self.lakes = {}
        for f in load_geo("lakes"):
            g0 = shape(f["geometry"])
            g = proj(g0)
            if g is not None:
                nm = f["properties"].get("name") or f"lake_{len(self.lakes)}"
                self.lakes[nm + f"#{len(self.lakes)}"] = g
        self.rivers = {}
        for f in load_geo("rivers_lake_centerlines"):
            g = proj(shape(f["geometry"]))
            if g is not None:
                nm = (f["properties"].get("name") or "").replace("  ", " ")
                sr = f["properties"].get("scalerank", 9)
                self.rivers.setdefault(nm, []).append((g, sr))
        for f in load_geo("lakes_historic"):
            if (f["properties"].get("name") or "").startswith("Aral"):
                self.aral_hist_ll = shape(f["geometry"])
        self.aral_hist = proj(self.aral_hist_ll)
        d = {k: v for k, v in self.__dict__.items() if k not in ("tr",)}
        pickle.dump(d, open(ck, "wb"))
        self._index()

    def _index(self):
        self.tr = Transformer.from_crs("EPSG:4326",
            f"+proj=laea +lat_0={self.lat0} +lon_0={self.lon0} +units=km +ellps=WGS84", always_xy=True)
        self._simpl = {}

    def p(self, lon, lat):
        return self.tr.transform(lon, lat)

    def simplified(self, key, geoms, tol):
        k = (key, tol)
        if k not in self._simpl:
            self._simpl[k] = [g.simplify(tol, preserve_topology=True) for g in geoms]
        return self._simpl[k]


class Camera:
    def __init__(self, W, H, cx, cy, width_km):
        self.W, self.H, self.cx, self.cy, self.wk = W, H, cx, cy, width_km
        self.kmpp = width_km / W

    def to_px(self, xy, ss=1):
        xy = np.asarray(xy, np.float64)
        sx = ((xy[..., 0] - self.cx) / self.kmpp + self.W / 2) * ss
        sy = (-(xy[..., 1] - self.cy) / self.kmpp + self.H / 2) * ss
        return np.stack([sx, sy], -1)

    def bounds_km(self, pad=0.1):
        hw = self.W * self.kmpp / 2 * (1 + pad)
        hh = self.H * self.kmpp / 2 * (1 + pad)
        return (self.cx - hw, self.cy - hh, self.cx + hw, self.cy + hh)


def lerp_cam(world, W, H, a, b, t):
    """a, b = (lon, lat, width_km); geometric zoom interpolation."""
    ax, ay = world.p(a[0], a[1]); bx, by = world.p(b[0], b[1])
    t = ease(t)
    wk = math.exp(math.log(a[2]) * (1 - t) + math.log(b[2]) * t)
    # keep the zoom feeling even: weight centre move by zoom progress
    u = (a[2] - wk) / (a[2] - b[2]) if a[2] != b[2] else t
    return Camera(W, H, ax + (bx - ax) * u, ay + (by - ay) * u, wk)


def _polys(g):
    if g is None or g.is_empty:
        return []
    if isinstance(g, Polygon):
        return [g]
    if isinstance(g, MultiPolygon):
        return list(g.geoms)
    if hasattr(g, "geoms"):
        out = []
        for gg in g.geoms:
            out += _polys(gg)
        return out
    return []

def _lines(g):
    if g is None or g.is_empty:
        return []
    if isinstance(g, LineString):
        return [g]
    if hasattr(g, "geoms"):
        out = []
        for gg in g.geoms:
            out += _lines(gg)
        return out
    return []


def fill_geom(draw, cam, g, color, ss, bbox, hole=OCEAN):
    for p in _polys(g):
        if not p.intersects(bbox):
            continue
        ext = cam.to_px(np.asarray(p.exterior.coords)[:, :2], ss)
        if len(ext) >= 3:
            draw.polygon([tuple(v) for v in ext], fill=color)
        for r in p.interiors:
            pts = cam.to_px(np.asarray(r.coords)[:, :2], ss)
            if len(pts) >= 3:
                if hole is not None:
                    draw.polygon([tuple(v) for v in pts], fill=hole)

def stroke_geom(draw, cam, g, color, width, ss, bbox):
    rings = []
    for p in _polys(g):
        if p.intersects(bbox):
            rings.append(p.exterior)
            rings += list(p.interiors)
    for l in _lines(g):
        if l.intersects(bbox):
            rings.append(l)
    for r in rings:
        pts = cam.to_px(np.asarray(r.coords)[:, :2], ss)
        if len(pts) >= 2:
            draw.line([tuple(v) for v in pts], fill=color, width=max(1, int(width * ss)), joint="curve")


def draw_base(world, cam, ss=2, focus=(), dim=(), highlight=None, river_w=None,
              rivers_extra=None, borders=True, aral_names=("Aral",)):
    """Ocean, land, countries, lakes, rivers. Returns RGB image at final size."""
    W, H = cam.W, cam.H
    img = Image.new("RGB", (W * ss, H * ss), OCEAN)
    d = ImageDraw.Draw(img)
    bb = box(*cam.bounds_km())
    tol = max(0.15, cam.kmpp * 0.6)
    tol = round(tol, 1) if tol < 2 else round(tol)
    for g in world.simplified("land", world.land, tol):
        if g.intersects(bb):
            fill_geom(d, cam, g, LAND_DIM if focus else LAND, ss, bb)
    names = list(world.countries)
    cs = world.simplified("countries", [world.countries[n] for n in names], tol)
    cmap = dict(zip(names, cs))
    highlight = highlight or {}
    for n in focus:
        if n in cmap:
            fill_geom(d, cam, cmap[n], LAND_FOCUS, ss, bb, hole=None)
    for n, col in highlight.items():
        if n in cmap:
            fill_geom(d, cam, cmap[n], col, ss, bb, hole=None)
    for n, g in world.lakes.items():
        if any(a in n for a in aral_names) or n.startswith("Barsakelmes"):
            continue
        if g.intersects(bb) and g.area > (cam.kmpp * 3) ** 2:
            # skip present-day Aral fragments (drawn by the water model)
            if world.aral_hist is not None and world.aral_hist.buffer(5).contains(g.representative_point()):
                continue
            fill_geom(d, cam, g.simplify(tol), LAKE, ss, bb)
    if borders:
        bw = 1.3 if cam.kmpp < 3 else 1.0
        for n, g in cmap.items():
            if g.intersects(bb):
                stroke_geom(d, cam, g.boundary, BORDER, bw, ss, bb)
    # rivers
    rw = river_w or {}
    for nm, parts in world.rivers.items():
        for g, sr in parts:
            if not g.intersects(bb) or sr > 7:
                continue
            w = rw.get(nm, 1.6 if sr <= 5 else 1.0)
            if w <= 0:
                continue
            stroke_geom(d, cam, g.simplify(tol), RIVER, w, ss, bb)
    if rivers_extra:
        rivers_extra(d, ss)
    return img.resize((W, H), Image.LANCZOS)


class AralWater:
    """Signed-distance morph of the Aral shoreline, in the world's km frame.

    Parameter a runs 0..2:
      0 = late-1950s shoreline (Natural Earth lakes_historic)
      1 = a 2004-like state: present lakes plus a synthetic eastern lobe whose
          total area matches the published 2004 figure (~17,160 km2)
      2 = present lakes (Natural Earth lakes), eastern basin dry (2014 onward)
    A smooth barrier term makes the Small (north) and Large (south) seas part at
    about the 1987 area (~41,000 km2). Everything between dated states is an
    approximation, and the video says so on screen.
    """

    ISLANDS = [  # (lon, lat, semi-axis x km, semi-axis y km): approximate 1960 islands
        (59.30, 45.15, 6.0, 12.0),   # Vozrozhdeniya
        (59.92, 45.67, 9.0, 5.0),    # Barsakelmes
    ]
    BARRIER = [(59.45, 46.14), (60.2, 46.08), (60.8, 46.05), (61.35, 45.98)]
    A2004 = 17160.0

    def __init__(self, world, res=0.4, tag="laea2"):
        self.world = world
        self.res = res
        ck = os.path.join(CACHE, f"aralwater_{tag}_{res}.npz")
        hist = world.aral_hist
        x0, y0, x1, y1 = hist.bounds
        pad = 25
        self.x0, self.y1 = x0 - pad, y1 + pad
        self.nx = int((x1 - x0 + 2 * pad) / res) + 1
        self.ny = int((y1 - y0 + 2 * pad) / res) + 1
        keys = ["sdf0", "sdfm", "sdf1", "areas", "alist", "split_a", "island_a", "north_mask", "end_north", "chan"]
        if os.path.exists(ck):
            z = np.load(ck)
            for k in keys:
                setattr(self, k, z[k])
            self.split_a, self.island_a = float(self.split_a), float(self.island_a)
        else:
            X, Y = self._grid_xy()
            m0 = self._raster(hist)
            ends = [g for n, g in world.lakes.items()
                    if g.intersects(hist) and hist.buffer(3).contains(g.representative_point())]
            end = unary_union(ends).intersection(hist.buffer(2))
            m1 = self._raster(end)
            isl = np.zeros_like(m0)
            for lon, lat, ax, ay in self.ISLANDS:
                cx, cy = world.p(lon, lat)
                isl |= ((X - cx) / ax) ** 2 + ((Y - cy) / ay) ** 2 <= 1
            m0 &= ~isl
            m1 &= ~isl
            m1 &= m0 | ndimage.binary_dilation(m0, iterations=3)
            self.sdf0 = self._sdf(m0)
            self.sdf1 = self._sdf(m1)
            # eastern lobe for the 2004-like state
            ex0 = world.p(59.55, 45.0)[0]
            ey0, ey1 = world.p(60, 44.3)[1], world.p(60, 45.85)[1]
            reg = (X > ex0) & (Y > ey0) & (Y < ey1)
            wbox = ndimage.gaussian_filter(reg.astype(np.float32), sigma=14.0 / res)
            depth = self.sdf0 * wbox
            lo, hi = 0.0, 80.0
            for _ in range(30):
                d = (lo + hi) / 2
                mm = m1 | (depth > d)
                if mm.sum() * res ** 2 > self.A2004:
                    lo = d
                else:
                    hi = d
            mm = m1 | (depth > (lo + hi) / 2)
            self.sdfm_raw = self._sdf(mm)
            bl = LineString([world.p(*ll) for ll in self.BARRIER])
            self.dbar = ndimage.distance_transform_edt(~self._raster_line(bl)) * res
            # keep the strip between the later west and east lobes wet until ~2000
            cx0, cx1 = world.p(58.9, 45)[0], world.p(59.8, 45)[0]
            cy0, cy1 = world.p(59.3, 44.45)[1], world.p(59.3, 45.95)[1]
            ch = (self.sdfm_raw < 0) & (self.sdf0 > 0) & (X > cx0) & (X < cx1) & (Y > cy0) & (Y < cy1)
            chs = ndimage.gaussian_filter(ch.astype(np.float32), sigma=6.0 / res)
            self.chan = chs * np.clip(self.sdf0 / 2.0, 0, 1)
            self.alist = np.linspace(0, 2, 801)
            nx_, ny_ = world.p(60.6, 46.08)
            self.north_mask = (Y > ny_) & (X > world.p(59.85, 46.0)[0])
            self.end_north = m1 & self.north_mask
            # choose barrier strength K so the seas part at ~41,000 km2
            target = 41000.0 * (m0.sum() * res ** 2) / 68000.0
            lo, hi = 0.0, 120.0
            for _ in range(12):
                K = (lo + hi) / 2
                self._set_barrier(K)
                sa = self._find_split()
                A = self.area(sa)
                if A > target:
                    hi = K
                else:
                    lo = K
            self._set_barrier((lo + hi) / 2)
            self.split_a = self._find_split()
            self.areas = np.array([self.area(a) for a in self.alist])
            self.island_a = self._find_island()
            np.savez_compressed(ck, **{k: getattr(self, k) for k in keys})
        self.year_pts = None

    def _set_barrier(self, K, L=14.0):
        f = np.clip(-self.sdfm_raw / 4.0, 0, 1)
        self.sdfm = self.sdfm_raw - f * K * np.exp(-(self.dbar / L) ** 2)

    def _raster_line(self, line):
        img = Image.new("L", (self.nx, self.ny), 0)
        d = ImageDraw.Draw(img)
        pts = [((x - self.x0) / self.res, (self.y1 - y) / self.res) for x, y in line.coords]
        d.line(pts, fill=255, width=2)
        return np.asarray(img) > 127

    CH_A = (0.62, 0.84)   # morph range over which the middle strip dries

    def phi(self, a):
        if a <= 1:
            p = (1 - a) * self.sdf0 + a * self.sdfm
            w = 1.0 - ease((a - self.CH_A[0]) / (self.CH_A[1] - self.CH_A[0])) if a > self.CH_A[0] else 1.0
            if w > 0 and hasattr(self, "chan"):
                p = p + self.chan * 30.0 * w * min(1.0, a / 0.15)
            return p
        b = a - 1
        return (1 - b) * self.sdfm + b * self.sdf1

    def _grid_xy(self):
        xs = self.x0 + np.arange(self.nx) * self.res
        ys = self.y1 - np.arange(self.ny) * self.res
        return np.meshgrid(xs, ys)

    def _raster(self, geom):
        img = Image.new("L", (self.nx, self.ny), 0)
        d = ImageDraw.Draw(img)
        for p in _polys(geom):
            pts = [((x - self.x0) / self.res, (self.y1 - y) / self.res) for x, y in np.asarray(p.exterior.coords)[:, :2]]
            d.polygon(pts, fill=255)
            for r in p.interiors:
                pts = [((x - self.x0) / self.res, (self.y1 - y) / self.res) for x, y in np.asarray(r.coords)[:, :2]]
                d.polygon(pts, fill=0)
        return np.asarray(img) > 127

    def _sdf(self, m):
        return (ndimage.distance_transform_edt(m) - ndimage.distance_transform_edt(~m)) * self.res

    def area(self, a):
        return float((self.phi(a) > 0).sum()) * self.res ** 2

    def _find_split(self):
        nx_, ny_ = self.world.p(60.9, 46.45)
        sx_, sy_ = self.world.p(58.8, 45.0)
        ni = (int((self.y1 - ny_) / self.res), int((nx_ - self.x0) / self.res))
        si = (int((self.y1 - sy_) / self.res), int((sx_ - self.x0) / self.res))
        for a in np.linspace(0, 1, 201):
            lab, _ = ndimage.label(self.phi(a) > 0)
            if lab[ni] == 0 or lab[si] == 0 or lab[ni] != lab[si]:
                return float(a)
        return 1.0

    def _find_island(self):
        lon, lat, _, _ = self.ISLANDS[0]
        ix, iy = self.world.p(lon, lat)
        ii = (int((self.y1 - iy) / self.res), int((ix - self.x0) / self.res))
        for a in np.linspace(0, 1, 401):
            land = self.phi(a) <= 0
            lab, _ = ndimage.label(land)
            if lab[ii] != 0 and lab[ii] == lab[0, 0]:
                return float(a)
        return 1.0

    def a_for_area(self, A, lo=0.0, hi=2.0):
        sel = (self.alist >= lo) & (self.alist <= hi)
        al, ar = self.alist[sel], self.areas[sel]
        return float(np.interp(-A, -ar, al))

    def calibrate(self):
        """Map years to morph parameter a (monotone)."""
        A0 = self.areas[0]
        anchors = [(1960, 0.0), (1970, self.a_for_area(A0 * 60000 / 68000, 0, 1)),
                   (1980, self.a_for_area(A0 * 51000 / 68000, 0, 1)), (1987, self.split_a),
                   (1998, self.a_for_area(28687, 0, 1)), (2004, 1.0),
                   (2007, self.a_for_area(9500, 1, 2)), (2010, self.a_for_area(8200, 1, 2)), (2014, 2.0)]
        ys, aa = zip(*anchors)
        aa = np.maximum.accumulate(np.array(aa))
        self.year_pts = (np.array(ys, float), aa)
        return anchors

    def a_of_year(self, year):
        ys, aa = self.year_pts
        return float(np.interp(year, ys, aa))

    def composite(self, img, cam, a=None, year=None, salty=0.0, show_seabed=True,
                  outline1960=0.0, phi_override=None, shore_w=1.6):
        """Draw water / dry seabed onto img (PIL RGB, final size). Returns img."""
        if a is None:
            a = self.a_of_year(year)
        phi = self.phi(a) if phi_override is None else phi_override
        W, H = cam.W, cam.H
        # screen bbox of grid
        gx0, gy1 = self.x0, self.y1
        gx1 = self.x0 + (self.nx - 1) * self.res
        gy0 = self.y1 - (self.ny - 1) * self.res
        p0 = cam.to_px((gx0, gy1)); p1 = cam.to_px((gx1, gy0))
        sx0, sy0 = max(0, int(p0[0])), max(0, int(p0[1]))
        sx1, sy1 = min(W, int(math.ceil(p1[0])) + 1), min(H, int(math.ceil(p1[1])) + 1)
        if sx1 <= sx0 or sy1 <= sy0:
            return img
        px = np.arange(sx0, sx1) + 0.5
        py = np.arange(sy0, sy1) + 0.5
        kx = (px - W / 2) * cam.kmpp + cam.cx
        ky = -(py - H / 2) * cam.kmpp + cam.cy
        gi = (gy1 - ky) / self.res
        gj = (kx - gx0) / self.res
        GI, GJ = np.meshgrid(gi, gj, indexing="ij")
        coords = np.stack([GI, GJ])
        ph = ndimage.map_coordinates(phi.astype(np.float32), coords, order=1, mode="nearest")
        arr = np.asarray(img, np.float32).copy()
        sub = arr[sy0:sy1, sx0:sx1]
        k = cam.kmpp
        if show_seabed:
            s0 = ndimage.map_coordinates(self.sdf0.astype(np.float32), coords, order=1, mode="nearest")
            al = np.clip(s0 / k + 0.5, 0, 1)[..., None] * 0.92
            sub = sub * (1 - al) + SEABED * al
        wcol = WATER * (1 - salty) + WATER_SALTY * salty
        gy, gx = np.gradient(ph)
        g = np.maximum(np.hypot(gx, gy), k * 0.15)  # km per screen pixel
        al = np.clip(ph / g + 0.5, 0, 1)[..., None]
        sub = sub * (1 - al) + wcol * al
        sl = np.clip(1.0 - np.abs(ph / g) / shore_w, 0, 1)[..., None] * 0.9
        sub = sub * (1 - sl) + SHORE * sl
        if outline1960 > 0:
            s0 = ndimage.map_coordinates(self.sdf0.astype(np.float32), coords, order=1, mode="nearest")
            ol = np.clip(1.0 - np.abs(s0 / k) / 1.4, 0, 1)[..., None] * outline1960
            sub = sub * (1 - ol) + np.array([255, 255, 255], np.float32) * ol
        arr[sy0:sy1, sx0:sx1] = sub
        return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))

    def is_water(self, phi, x, y):
        j = (x - self.x0) / self.res; i = (self.y1 - y) / self.res
        if 0 <= i < self.ny - 1 and 0 <= j < self.nx - 1:
            return phi[int(i), int(j)] > 0
        return False

    def nearest_water_km(self, phi, x, y):
        water = phi > 0
        if not water.any():
            return None
        dist = ndimage.distance_transform_edt(~water) * self.res
        j = int((x - self.x0) / self.res); i = int((self.y1 - y) / self.res)
        return float(dist[i, j])


# ---------- UI overlay helpers (drawn on an RGBA layer) ----------

def text_size(fnt, s):
    b = fnt.getbbox(s)
    return b[2] - b[0], b[3] - b[1]

def card(ov, lines, x, y, alpha, anchor="la", pad=22, bg=(12, 22, 34), maxw=None, radius=18):
    """lines: list of (text, font, color). Draws a rounded dark panel with text."""
    if alpha <= 0.01:
        return
    d = ImageDraw.Draw(ov)
    ws, hs = [], []
    for t, f, c in lines:
        w, h = text_size(f, t)
        ws.append(w); hs.append(int(f.size * 1.22))
    W = max(ws) + 2 * pad
    Hh = sum(hs) + 2 * pad - int(lines[-1][1].size * 0.22)
    if anchor[0] == "m":
        x = x - W / 2
    elif anchor[0] == "r":
        x = x - W
    if anchor[1] == "m":
        y = y - Hh / 2
    elif anchor[1] == "b":
        y = y - Hh
    dy = (1 - alpha) * 14
    d.rounded_rectangle([x, y + dy, x + W, y + dy + Hh], radius=radius,
                        fill=bg + (int(205 * alpha),))
    cy = y + dy + pad
    for (t, f, c), h in zip(lines, hs):
        d.text((x + pad, cy - f.getbbox(t)[1] + 2), t, font=f, fill=tuple(c[:3]) + (int(255 * alpha),))
        cy += h

def label(ov, s, xy, fnt, alpha, color=WHITE, halo=(10, 20, 30), anchor="mm", sw=None):
    if alpha <= 0.01:
        return
    d = ImageDraw.Draw(ov)
    sw = sw if sw is not None else max(2, fnt.size // 9)
    d.text(xy, s, font=fnt, fill=tuple(color[:3]) + (int(255 * alpha),), anchor=anchor,
           stroke_width=sw, stroke_fill=halo + (int(200 * alpha),))

def dot(ov, xy, r, alpha, color=WHITE, ring=(10, 20, 30)):
    if alpha <= 0.01:
        return
    d = ImageDraw.Draw(ov)
    x, y = xy
    d.ellipse([x - r - 3, y - r - 3, x + r + 3, y + r + 3], fill=ring + (int(220 * alpha),))
    d.ellipse([x - r, y - r, x + r, y + r], fill=tuple(color[:3]) + (int(255 * alpha),))

def compose(base, ov):
    b = base.convert("RGBA")
    b.alpha_composite(ov)
    return b.convert("RGB")


class Encoder:
    def __init__(self, path, W, H, fps=FPS, crf=18):
        self.p = subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
            "-s", f"{W}x{H}", "-r", str(fps), "-i", "-", "-c:v", "libx264", "-preset", "medium",
            "-crf", str(crf), "-pix_fmt", "yuv420p", "-r", str(fps), path], stdin=subprocess.PIPE)
    def write(self, img):
        self.p.stdin.write(img.tobytes())
    def close(self):
        self.p.stdin.close(); self.p.wait()
