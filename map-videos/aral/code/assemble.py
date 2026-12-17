"""Mux scenes + voice + a quiet synthesized music bed; write SRT. Nothing is uploaded.

usage: python3 -I assemble.py AUDIO_DIR SCENES_DIR SHORTS_DIR OUT_DIR
"""
import sys, os, json, re, subprocess
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from script_data import SEGMENTS, SHORTS
AUDIO, SCENES, SHORTS_DIR, OUT = sys.argv[1:5]
os.makedirs(OUT, exist_ok=True)
FPS = 30
SR = 48000

def run(*a):
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", *a], check=True)

def write_wav(path, x):
    import wave
    x = np.clip(x, -1, 1)
    with wave.open(path, "wb") as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((x * 32767).astype("<i2").tobytes())

def music_bed(seconds, seed=3):
    """Slow ambient pad: soft detuned chords with long fades (original, synthesized)."""
    rng = np.random.default_rng(seed)
    n = int(seconds * SR); t = np.arange(n) / SR
    chords = [[50, 57, 62, 65], [46, 53, 58, 62], [48, 55, 60, 64], [45, 52, 57, 60]]  # Dm Bb C Am
    out = np.zeros((n, 2))
    L = 8.0
    for i in range(int(seconds // L) + 2):
        c = chords[i % 4]
        s0 = int((i * L - 1.5) * SR)
        seg = int((L + 3.0) * SR)
        tt = np.arange(seg) / SR
        env = np.minimum(1, tt / 2.5) * np.minimum(1, (L + 3.0 - tt) / 2.5)
        sig = np.zeros((seg, 2))
        for m in c:
            f = 440 * 2 ** ((m - 69) / 12)
            for det, pan in ((-0.15, 0.3), (0.15, 0.7)):
                ph = rng.uniform(0, 6.28)
                v = np.sin(2 * np.pi * (f + det) * tt + ph) + 0.25 * np.sin(2 * np.pi * 2 * (f + det) * tt)
                sig[:, 0] += v * (1 - pan); sig[:, 1] += v * pan
        sig *= env[:, None]
        a, b = max(0, s0), min(n, s0 + seg)
        if b > a:
            out[a:b] += sig[a - s0:b - s0]
    # gentle low-pass via moving average
    k = 24
    ker = np.ones(k) / k
    for ch in range(2):
        out[:, ch] = np.convolve(out[:, ch], ker, mode="same")
    out /= np.abs(out).max() + 1e-9
    fade = np.minimum(1, t / 3) * np.minimum(1, (seconds - t) / 4)
    return out * 0.5 * fade[:, None]

def mix(video, voice_wav, total, out, extra_v=None):
    bed = os.path.join(OUT, "_bed.wav")
    write_wav(bed, music_bed(total))
    vf = []
    run("-i", video, "-i", voice_wav, "-i", bed, "-filter_complex",
        "[1:a]aformat=sample_rates=48000:channel_layouts=stereo,asplit=2[v1][v2];"
        "[2:a]volume=0.16[m];[m][v2]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=400[md];"
        "[v1][md]amix=inputs=2:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11[a]",
        "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
        "-movflags", "+faststart", "-shortest", out)
    os.remove(bed)

def srt_time(s):
    ms = int(round(s * 1000)); h, ms = divmod(ms, 3600000); m, ms = divmod(ms, 60000); sec, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{sec:02d},{ms:03d}"

def long_video():
    tl = json.load(open(os.path.join(SCENES, "timeline.json"), encoding="utf-8"))
    dur = json.load(open(os.path.join(AUDIO, "durations.json"), encoding="utf-8"))
    parts, srt, idx = [], [], 1
    t = 0.0
    lst = os.path.join(OUT, "_list.txt")
    with open(lst, "w", encoding="utf-8") as f:
        for k, t0, d, nf in tl:
            f.write(f"file '{os.path.abspath(os.path.join(SCENES, k + '.mp4')).replace(os.sep, '/')}'\n")
    # voice track: each segment padded to its scene length (frames / fps)
    vparts = []
    for k, t0, d, nf in tl:
        p = os.path.join(OUT, f"_{k}.wav")
        run("-i", os.path.join(AUDIO, k + ".wav"), "-af", f"apad=whole_dur={nf / FPS}", "-t", f"{nf / FPS}",
            "-ar", "48000", "-ac", "1", p)
        vparts.append(p)
        text = dict((s[0], s[2]) for s in SEGMENTS)[k]
        sents = re.split(r"(?<=[.!?])\s+", text.strip())
        speak = dur[k] - 0.35
        tot = sum(len(s) for s in sents)
        acc = t
        for s in sents:
            dd = speak * len(s) / tot
            srt.append(f"{idx}\n{srt_time(acc)} --> {srt_time(acc + dd - 0.05)}\n{s}\n")
            idx += 1; acc += dd
        t += nf / FPS
    vl = os.path.join(OUT, "_vlist.txt")
    open(vl, "w", encoding="utf-8").write("".join(f"file '{os.path.abspath(p).replace(os.sep, '/')}'\n" for p in vparts))
    voice = os.path.join(OUT, "_voice.wav")
    run("-f", "concat", "-safe", "0", "-i", vl, "-c", "copy", voice)
    silent = os.path.join(OUT, "_silent.mp4")
    run("-f", "concat", "-safe", "0", "-i", lst, "-c", "copy", silent)
    final = os.path.join(OUT, "aral_sea_long_" + os.environ.get("SUFFIX", "v1_scratch_voice") + ".mp4")
    mix(silent, voice, t, final)
    open(os.path.join(OUT, "aral_sea_long_" + os.environ.get("SUFFIX", "v1").split("_")[0] + ".srt"), "w", encoding="utf-8").write("\n".join(srt))
    for p in vparts + [voice, silent, lst, vl]:
        os.remove(p)
    return final, t

def shorts():
    outs = []
    for key in SHORTS:
        v = os.path.join(SHORTS_DIR, key + ".mp4"); a = os.path.join(SHORTS_DIR, key + "_voice.wav")
        if not os.path.exists(v):
            continue
        T = float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", v]))
        o = os.path.join(OUT, f"{key}_" + os.environ.get("SUFFIX", "v1_scratch_voice") + ".mp4")
        mix(v, a, T, o)
        outs.append((o, T))
    return outs

if __name__ == "__main__":
    what = os.environ.get("WHAT", "all")
    if what in ("all", "long"):
        print(long_video())
    if what in ("all", "shorts"):
        print(shorts())
