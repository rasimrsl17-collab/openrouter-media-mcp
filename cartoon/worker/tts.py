"""Narration for a cartoon short with Kokoro-82M (free, Apache-2.0, runs on the GPU or the CPU).

usage: python tts.py <spec.json> <out_dir>
Writes out_dir/voice.wav (24 kHz mono) and out_dir/timing.json:
  {"lines": [{"s": start, "e": end}, ...], "words": [{"w": word, "s": start, "e": end}, ...], "seconds": total}
Word times come from Kokoro's own durations (English); for other languages they are spread over each line by length.
"""
import json
import os
import re
import sys

import numpy as np
import soundfile as sf

SR = 24000
GAP = 0.28        # silence between lines (s)
LEAD = 0.12       # silence before the first line
TAIL = 0.9        # silence after the last line
# language -> (Kokoro lang_code, default voice)
LANGS = {
    "en": ("a", "am_michael"), "en-gb": ("b", "bm_george"), "es": ("e", "em_alex"), "fr": ("f", "ff_siwis"),
    "hi": ("h", "hm_omega"), "it": ("i", "im_nicola"), "ja": ("j", "jm_kumo"), "pt": ("p", "pm_alex"), "zh": ("z", "zm_yunjian"),
}


def spread_words(text, s, e):
    ws = text.split()
    if not ws:
        return []
    weights = np.array([len(w) + 2 for w in ws], float)
    edges = s + np.concatenate([[0], np.cumsum(weights)]) / weights.sum() * (e - s)
    return [{"w": w, "s": round(float(edges[i]), 3), "e": round(float(edges[i + 1]) - 0.02, 3)} for i, w in enumerate(ws)]


def main():
    spec = json.load(open(sys.argv[1], encoding="utf-8"))
    out = sys.argv[2]
    os.makedirs(out, exist_ok=True)
    lang = str(spec.get("language", "en")).lower()
    if lang not in LANGS:
        raise SystemExit(f"ERROR: narration language {lang} is not supported by the free voice (supported: {', '.join(LANGS)})")
    code, default_voice = LANGS[lang]
    voice = spec.get("voice") or default_voice
    speed = float(spec.get("speed") or 1.0)
    from kokoro import KPipeline
    import torch
    dev = "cuda" if torch.cuda.is_available() else "cpu"
    pipe = KPipeline(lang_code=code, device=dev, repo_id="hexgrad/Kokoro-82M")
    chunks, lines, words = [np.zeros(int(LEAD * SR), np.float32)], [], []
    t = LEAD
    for line in spec["lines"]:
        text = re.sub(r"\s+", " ", str(line.get("say") or line["text"])).strip()
        shown = re.sub(r"\s+", " ", str(line["text"])).strip()
        audio_parts, toks, t0 = [], [], t
        for res in pipe(text, voice=voice, speed=speed, split_pattern=r"\n+"):
            a = res.audio if hasattr(res, "audio") else res[2]
            if a is None:
                continue
            a = a.detach().cpu().numpy() if hasattr(a, "detach") else np.asarray(a)
            base = sum(len(x) for x in audio_parts) / SR
            for tk in getattr(res, "tokens", None) or []:
                if getattr(tk, "start_ts", None) is None or getattr(tk, "end_ts", None) is None:
                    continue
                if re.search(r"\w", tk.text or ""):
                    toks.append((tk.text + (tk.whitespace and "" or ""), base + tk.start_ts, base + tk.end_ts))
            audio_parts.append(a.astype(np.float32))
        a = np.concatenate(audio_parts) if audio_parts else np.zeros(int(0.5 * SR), np.float32)
        # trim leading/trailing silence so lines butt up evenly
        nz = np.flatnonzero(np.abs(a) > 0.01)
        if len(nz):
            lo, hi = max(0, nz[0] - int(0.03 * SR)), min(len(a), nz[-1] + int(0.08 * SR))
            off = lo / SR
            a = a[lo:hi]
            toks = [(w, s - off, e - off) for w, s, e in toks]
        dur = len(a) / SR
        shown_words = shown.split()
        if toks and text == shown and len(toks) >= len(shown_words) * 0.6:
            # Kokoro tokens (punctuation dropped) -> the shown words, in order
            j = 0
            for w in shown_words:
                core = re.sub(r"\W", "", w).lower()
                hit = None
                for m in range(j, min(len(toks), j + 4)):
                    if re.sub(r"\W", "", toks[m][0]).lower() == core:
                        hit = m
                        break
                if hit is None and j < len(toks):
                    hit = j
                if hit is None:
                    break
                _, s, e = toks[hit]
                words.append({"w": w, "s": round(t0 + max(0, s), 3), "e": round(t0 + min(dur, e), 3)})
                j = hit + 1
            else:
                pass
            if not words or words[-1]["w"] != shown_words[-1]:
                words = [x for x in words if x["s"] < t0] + spread_words(shown, t0, t0 + dur)
        else:
            words += spread_words(shown, t0, t0 + dur)
        lines.append({"s": round(t0, 3), "e": round(t0 + dur, 3)})
        chunks += [a, np.zeros(int(GAP * SR), np.float32)]
        t = t0 + dur + GAP
    chunks.append(np.zeros(int((TAIL - GAP) * SR), np.float32))
    v = np.concatenate(chunks)
    peak = float(np.max(np.abs(v))) or 1.0
    v = (v / peak * 0.89).astype(np.float32)
    sf.write(os.path.join(out, "voice.wav"), v, SR, subtype="PCM_16")
    json.dump({"lines": lines, "words": words, "seconds": round(len(v) / SR, 3), "voice": voice, "device": dev}, open(os.path.join(out, "timing.json"), "w", encoding="utf-8"))
    print("RESULT", json.dumps({"seconds": round(len(v) / SR, 2), "lines": len(lines), "device": dev}))


if __name__ == "__main__":
    main()
