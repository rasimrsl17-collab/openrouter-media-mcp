"""Download the Natural Earth 1:10m layers the map engine needs into <project>/data (public domain data)."""
import os, sys, urllib.request
BASE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/"
LAYERS = ["admin_0_countries", "coastline", "lakes", "lakes_historic", "land", "ocean", "rivers_lake_centerlines"]
out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "aral", "data")
os.makedirs(out, exist_ok=True)
for name in LAYERS:
    p = os.path.join(out, f"ne_10m_{name}.geojson")
    if os.path.exists(p) and os.path.getsize(p) > 1000:
        print("have", p); continue
    print("get ", p, flush=True)
    urllib.request.urlretrieve(BASE + f"ne_10m_{name}.geojson", p)
print("data ok")
