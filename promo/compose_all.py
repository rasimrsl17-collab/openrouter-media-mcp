#!/usr/bin/env python3
"""Run inside the remotion-mcp container: build the three promo videos from made.json."""
import glob, json, os, shutil, subprocess, sys

W = os.path.dirname(os.path.abspath(__file__))
made = json.load(open(os.path.join(W, "made.json")))
langs = sys.argv[1:] or ["az", "tr", "en"]
os.makedirs(os.path.join(W, "out"), exist_ok=True)


def local(url):
    name = url.rsplit("/", 1)[-1]
    hits = [p for p in glob.glob("/data/remotion/**/" + name, recursive=True) if "promo-work" not in p]
    if not hits:
        raise SystemExit("missing file " + name)
    return hits[0]


for l in langs:
    for kind in ("map", "ad"):
        shutil.copy(local(made["%s_%s" % (kind, l)]["url"]), os.path.join(W, "%s_%s.mp4" % (kind, l)))
    out = os.path.join(W, "out", "studio-%s.mp4" % l)
    subprocess.run([sys.executable, os.path.join(W, "compose.py"), os.path.join(W, "lang_%s.json" % l), out],
                   cwd=W, check=True)
    print(l, os.path.getsize(out), "bytes")
