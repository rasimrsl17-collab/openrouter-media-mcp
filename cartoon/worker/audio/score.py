# Generic soundtrack for a cartoon short: own synthesized score + SFX (numpy/scipy, MIT dsp/instruments kit),
# mixed under the voice. Music ~10 LU under the voice, ducked -4 dB while speaking; master -14 LUFS, peak <= -1 dBFS.
# usage: python score.py <job_dir>   (reads voice.wav, timing.json, plan.json, lines.json; writes mix.wav)
import json, os, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import numpy as np
from scipy.ndimage import minimum_filter1d, uniform_filter1d
from dsp import SR, ns, tt, rng, lp, bp, st, pan, place, dbg, read_wav, write_wav, integrated, colored, make_ir, convolve_st
from instruments import m2f, pluck, pad, timpani, snare, cymbal, brass, glock

J = sys.argv[1]
timing = json.load(open(os.path.join(J, "timing.json"), encoding="utf-8"))
plan = json.load(open(os.path.join(J, "plan.json"), encoding="utf-8"))
lines = json.load(open(os.path.join(J, "lines.json"), encoding="utf-8"))  # [{mood, s, e}]
fps = plan.get("fps", 30)
DUR = plan["total"] / fps
N = ns(DUR)
R = rng(int(plan.get("seed", 7)))
music = np.zeros((2, N)); sfx = np.zeros((2, N))

SCALES = {  # root 62 (D)
    "hijaz": [62, 63, 66, 67, 69, 70, 72, 74], "minor": [62, 64, 65, 67, 69, 70, 72, 74],
    "major": [62, 64, 66, 67, 69, 71, 73, 74], "dorian": [62, 64, 65, 67, 69, 71, 72, 74],
}
SC = SCALES.get(plan.get("scale", "hijaz"), SCALES["hijaz"])
B = 0.3

def motif(seed):
    r = rng(seed); return [SC[i] if i is not None else None for i in [int(x) if x >= 0 else None for x in r.integers(-2, 8, 8)]]
A, Bm = motif(1), motif(2)

def lute(t0, t1, mot, vel=0.5, oct=0, stac=0.9, panp=-0.2):
    t, i = t0, 0
    while t < t1 - 0.05:
        m = mot[i % len(mot)]
        if m is not None:
            place(music, pan(pluck(m2f(m + 12 * oct), vel * (0.85 + 0.3 * R.random()), R, dur=stac), panp), t + 0.006 * R.standard_normal())
        t += B; i += 1

def drum(t0, t1, vel=0.6, dense=False):
    pat = [("d", 1), None, ("t", .6), ("t", .5), ("d", .9), None, ("t", .6), None] if not dense else [("d", 1), ("t", .5), ("t", .6), ("t", .5), ("d", .9), ("t", .5), ("d", .8), ("t", .6)]
    t, i = t0, 0
    while t < t1 - 0.05:
        p = pat[i % 8]
        if p:
            k, v = p
            x = timpani(m2f(38), vel * v, R, dur=0.6) if k == "d" else snare(vel * v * 0.45, R, dur=0.18, tune=1.6, snappy=0.2)
            place(music, pan(x, 0.1 if k == "t" else 0), t)
        t += B; i += 1

def drone(t0, t1, notes, vel=0.35, warm=700):
    if t1 - t0 > 0.4:
        place(music, pad([m2f(n) for n in notes], t1 - t0, vel, R, att=0.6, rel=1.0, warm=warm), t0)

def section(mood, t0, t1):
    if mood == "wait":
        place(music, pluck(m2f(SC[-1]), 0.6, R, dur=0.6), max(t0, t1 - 0.6)); return
    if mood in ("dark", "tense"):
        drone(t0, t1, [50, 56, 62], 0.38, 500); lute(t0, t1, [SC[0], None, None, SC[1], None, None, SC[0], None], 0.5, oct=-1)
        for t in np.arange(t0 + 0.2, t1, 2.4): place(music, timpani(m2f(38), 0.8, R, dur=1.6), t)
    elif mood in ("battle", "epic"):
        drone(t0, t1, [38, 50, 57], 0.45, 900); drum(t0, t1, 0.85, True); lute(t0, t1, A + Bm, 0.6)
        for i, t in enumerate(np.arange(t0, t1, 2.4)):
            place(music, pan(brass(m2f([50, 51, 54, 50, 57][i % 5]), 0.9, 0.85, R, kind="horn"), -0.3), t)
        place(music, cymbal(0.7, R, dur=2.2), t0)
    elif mood in ("light", "funny"):
        drone(t0, t1, [50, 57], 0.28); lute(t0, t1, [SC[7], None, SC[6], None, SC[5], SC[4], None, None], 0.5, stac=0.4, panp=0.3)
        lute(t0, t1, [SC[0], None, None, None, 57, None, None, None], 0.45, oct=-1)
    elif mood in ("sad", "ending"):
        drone(t0, t1, [50, 57, 62], 0.3, 450)
        lute(t0 + 0.2, t1, [SC[7 - (i // 4) % 8] if i % 4 == 0 else None for i in range(32)], 0.42, stac=1.6)
    elif mood == "hook":
        drone(t0, t1, [50, 57], 0.3); lute(t0 + 0.2, t1, [SC[0], None, SC[1], None, SC[2], None, SC[1], None], 0.45)
    else:  # calm / trade / story
        drone(t0, t1, [50, 57], 0.32); lute(t0, t1, A + Bm, 0.55)
        if mood in ("trade", "travel", "story"): drum(t0, t1, 0.55)

# sections follow the narration lines (each line runs until the next one starts)
for i, ln in enumerate(lines):
    t0 = 0 if i == 0 else ln["s"] - 0.1
    t1 = DUR - 0.3 if i == len(lines) - 1 else lines[i + 1]["s"] - 0.1
    section(ln.get("mood") or ("hook" if i == 0 else "story"), t0, t1)
fo = ns(1.5); music[:, -fo:] *= np.linspace(1, 0, fo)

# ---- SFX from the shot types
def noise(d, slope=0.0): return colored(ns(d), R, slope)
def whoosh(t, d=0.45, gain=0.5):
    n = ns(d); x = noise(d, -1.0); env = np.sin(np.linspace(0, np.pi, n)) ** 2
    sw = np.linspace(400, 3000, n); y = np.zeros(n)
    for a in range(0, n, 2400): y[a:a + 2400] = bp(x[a:a + 2400], max(200, sw[a] * 0.6), sw[a] * 1.4)
    place(sfx, y * env, max(0, t), gain)
def thud(t, f=55, gain=0.9, d=1.2):
    place(sfx, timpani(f, 1.0, R, dur=d) + lp(noise(d), 300) * np.exp(-tt(d) / 0.12) * 0.6, t, gain)
def coins(t, n=6, gain=0.25):
    for k in range(n): place(sfx, pan(glock(m2f(96 + R.integers(0, 6)), 0.5, R, dur=0.5), R.uniform(-.5, .5)), t + k * 0.07 + 0.02 * R.random(), gain)
def hooves(t0, t1, rate=9.0, gain=0.35):
    t = t0
    while t < t1:
        place(sfx, pan(lp(noise(0.08), 900) * np.exp(-tt(0.08) / 0.015), R.uniform(-.7, .7)), t, gain * R.uniform(0.6, 1)); t += R.exponential(1 / rate)

for s in plan["shots"]:
    a, b, ty = s["a"] / fps, s["b"] / fps, s.get("fallback") if s["type"] == "custom" else s["type"]
    if s["type"] == "custom" and not ty: ty = ""
    if ty in ("charge", "riders_depart", "siege"): hooves(a, b, 14 if ty == "charge" else 7, 0.4)
    if ty in ("caravan_road", "caravan_arrives"): coins(a + 0.3, 4, 0.18)
    if ty == "gate_falls": thud(a + (b - a) * 0.19, 45, 1.0, 1.8)
    if ty in ("town_burning", "city_conquered"): place(sfx, lp(noise(min(3, b - a)), 1200) * 0.4, a, 0.5)
    for k in (s.get("sfx") or []):
        if k == "coins": coins(a + 0.2)
        elif k == "thud": thud(a + 0.2)
        elif k == "hooves": hooves(a, b)
        elif k == "whoosh": whoosh(a - 0.15)
for t in plan.get("title_times", []): whoosh(t - 0.15, 0.35, 0.35)
if plan.get("flash_at"): thud(plan["flash_at"] / fps, 70, 0.5, 0.8)

# ---- mix
v, sr = read_wav(os.path.join(J, "voice.wav"))
if sr != SR:
    from scipy.signal import resample_poly
    from math import gcd
    gq = gcd(SR, sr); v = resample_poly(v, SR // gq, sr // gq, axis=-1)
v = st(v[:1]); voice = np.zeros((2, N)); voice[:, :min(N, v.shape[1])] = v[:, :N]
ir = make_ir(1.1, 3)
music = 0.8 * music + 0.2 * convolve_st(music, ir)[:, :N]
LV = integrated(voice)
music *= dbg(LV - 10 - integrated(music))
if np.any(sfx): sfx *= dbg(LV - 9 - integrated(sfx))
g = np.ones(N)
for w in timing["words"]: g[ns(max(0, w["s"] - 0.1)):ns(w["e"] + 0.15)] = dbg(-4)
g = np.convolve(g, np.ones(ns(0.12)) / ns(0.12), "same")
mix = voice + music * g[None, :] + sfx
mix *= dbg(-14 - integrated(mix))
lim = dbg(-1.0)
if np.max(np.abs(mix)) > lim:
    gg = np.minimum(1, lim / np.maximum(np.abs(mix).max(0), 1e-9))
    mix *= uniform_filter1d(minimum_filter1d(gg, ns(0.01)), ns(0.005))[None, :]
write_wav(os.path.join(J, "mix.wav"), np.clip(mix, -lim, lim), 16)
print("RESULT", json.dumps({"voice_lufs": round(LV, 1), "mix_lufs": round(integrated(mix), 1), "seconds": round(N / SR, 2)}))
