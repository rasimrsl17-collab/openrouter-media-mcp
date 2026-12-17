"""Kokoro-82M (ONNX) narration. Same outputs as tts.py: <key>.wav (48k mono) + durations.json.
usage: tts_kokoro.py OUT_DIR MODEL_DIR [voice] [speed]"""
import sys, os, subprocess, json
sys.path.insert(0, os.path.dirname(__file__))
from script_data import SEGMENTS, SHORTS
import numpy as np
import soundfile as sf
OUT, MD = sys.argv[1], sys.argv[2]
VOICE = sys.argv[3] if len(sys.argv) > 3 else "bm_george"
SPEED = float(sys.argv[4]) if len(sys.argv) > 4 else 0.95
os.makedirs(OUT, exist_ok=True)
# MODEL_DIR "torch" = PyTorch kokoro package (GPU if available); otherwise a folder with the ONNX files
if MD == "torch":
    import torch
    from kokoro import KPipeline
    pipe = KPipeline(lang_code=VOICE[0], device="cuda" if torch.cuda.is_available() else "cpu")
    def synth(text):
        parts = [(r.audio.detach().cpu().numpy() if hasattr(r.audio, "cpu") else np.asarray(r.audio)).astype(np.float32) for r in pipe(text, voice=VOICE, speed=SPEED) if r.audio is not None]
        return np.concatenate(parts), 24000
else:
    from kokoro_onnx import Kokoro
    k = Kokoro(os.path.join(MD, "kokoro-v1.0.onnx"), os.path.join(MD, "voices-v1.0.bin"))
    def synth(text):
        return k.create(text, voice=VOICE, speed=SPEED, lang="en-gb" if VOICE.startswith("b") else "en-us")
def say(key, text):
    open(os.path.join(OUT, key + ".txt"), "w", encoding="utf-8").write(text)
    samples, sr = synth(text)
    raw = os.path.join(OUT, key + "_raw.wav"); sf.write(raw, samples, sr)
    wav = os.path.join(OUT, key + ".wav")
    subprocess.run(["ffmpeg","-y","-loglevel","error","-i",raw,
        "-af","aresample=48000,highpass=f=70,loudnorm=I=-16:TP=-1.5,apad=pad_dur=0.35","-ac","1",wav],check=True)
    os.remove(raw)
    return float(subprocess.check_output(["ffprobe","-v","error","-show_entries","format=duration","-of","csv=p=0",wav]))
keys = sys.argv[5:]
dur = {}
items = [(a,t) for a,_,t in SEGMENTS] + [kt for segs in SHORTS.values() for kt in segs]
for key, t in items:
    if keys and key not in keys: continue
    dur[key] = say(key, t); print(key, round(dur[key],2), flush=True)
if not keys:
    json.dump(dur, open(os.path.join(OUT,"durations.json"),"w", encoding="utf-8"), indent=1)
    print("long total", sum(dur[a] for a,_,_ in SEGMENTS))
