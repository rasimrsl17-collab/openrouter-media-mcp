"""make_video: runs an approved plan end to end on the server, so the agent cannot stop half-way.

Steps (each retried; a failed step degrades instead of stopping the video):
  pictures -> AI clips -> narration per shot -> music -> timeline -> one Remotion render (Explainer) -> QA.
"""

from __future__ import annotations

import json
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable

SIZES = {"9:16": (1080, 1920), "16:9": (1920, 1080), "1:1": (1080, 1080), "4:5": (1080, 1350)}
MOTIONS = ["zoom-in", "ken-burns", "zoom-out", "ken-burns-slow-zoom"]


def probe_seconds(path: Path) -> float:
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
            capture_output=True, text=True, timeout=60,
        ).stdout.strip()
        return float(out)
    except Exception:
        return 0.0


def has_audio(path: Path) -> bool:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, timeout=60,
    ).stdout.strip()
    return bool(out)


class Producer:
    """`h` holds the server helpers: registry, take_quota, give_back_quota, add_spend, file_url, heavy_slot,
    wait_memory, composer, max_render_seconds, concurrency."""

    def __init__(self, job: dict, user_id: str, ws: Path, plan: dict, opts: dict, h: dict):
        self.job, self.uid, self.ws, self.plan, self.opts, self.h = job, user_id, ws, plan, opts, h
        self.dir = ws / "videos" / job["id"]
        self.dir.mkdir(parents=True, exist_ok=True)
        self.notes: list[str] = []
        self.cost = 0.0
        self.title_size = 120 if plan.get("aspect_ratio", "9:16") in ("9:16", "4:5") else 96

    # ---------------------------------------------------------------- helpers

    def stage(self, text: str) -> None:
        self.job["stage"] = text
        if self.job.get("state") == "cancelled":
            raise InterruptedError("cancelled")

    def tool(self, name: str, inputs: dict, quota: str | None, tries: int = 2) -> dict | None:
        """Run an OpenMontage tool in this process; returns data or None."""
        t = self.h["registry"]().get(name)
        if t is None:
            self.notes.append(f"{name} is not installed")
            return None
        for attempt in range(tries):
            if self.job.get("state") == "cancelled":
                raise InterruptedError("cancelled")
            if quota:
                reason = self.h["take_quota"](self.uid, quota)
                if reason:
                    self.notes.append(reason)
                    return None
            try:
                r = t.execute(dict(inputs))
            except Exception as err:  # noqa: BLE001
                r = None
                err_text = f"{type(err).__name__}: {err}"
            else:
                err_text = r.error or ""
            if r is not None and r.success:
                if r.cost_usd:
                    self.h["add_spend"](self.uid, float(r.cost_usd))
                    self.cost += float(r.cost_usd)
                return r.data or {}
            if quota:
                self.h["give_back_quota"](self.uid, quota)
            if attempt == tries - 1:
                self.notes.append(f"{name} failed: {err_text[:200]}")
            time.sleep(2)
        return None

    def url(self, p: Path) -> str:
        return self.h["file_url"](self.ws, p, internal=True)

    # ---------------------------------------------------------------- steps

    def pictures(self, shots: list[dict]) -> None:
        style = self.opts.get("style", "").strip()
        look = self.opts.get("character", "").strip()
        ar = self.plan.get("aspect_ratio", "9:16")
        need = [s for s in shots if s["method"] in ("still", "ai_video") and s.get("picture", "ai") == "ai"]
        self.stage(f"pictures 0/{len(need)}")
        done = [0]
        lock = threading.Lock()

        def one(s: dict) -> None:
            prompt = s["content"]
            if look and s.get("has_character", True):
                prompt += f". Main character: {look}"
            if style:
                prompt += f". Style: {style}"
            prompt += ". No text, no letters, no watermark."
            out = self.dir / f"{s['id']}.png"
            data = self.tool("openrouter_image", {"prompt": prompt, "aspect_ratio": ar, "output_path": str(out)},
                             "ai_image")
            if data and Path(data.get("output", out)).exists():
                s["image"] = Path(data.get("output", out))
            with lock:
                done[0] += 1
                self.stage(f"pictures {done[0]}/{len(need)}")

        with ThreadPoolExecutor(max_workers=4) as ex:
            list(ex.map(one, need))
        for s in shots:
            if s["method"] in ("still", "ai_video") and s.get("picture", "ai") == "provided":
                src = s.get("source")
                if src and Path(src).exists():
                    s["image"] = Path(src)
            if s["method"] in ("still", "ai_video") and not s.get("image"):
                self.notes.append(f"{s['id']}: no picture, shown as a title card")
                s["method"] = "text"

    def clips(self, shots: list[dict]) -> None:
        todo = [s for s in shots if s["method"] == "ai_video"]
        ar = self.plan.get("aspect_ratio", "9:16")
        self.stage(f"AI clips 0/{len(todo)}")
        done = [0]

        def one(s: dict) -> None:
            out = self.dir / f"{s['id']}.mp4"
            data = self.tool("openrouter_video", {
                "prompt": s.get("motion") or s["content"], "first_frame": str(s["image"]), "aspect_ratio": ar,
                "duration": int(s.get("clip_seconds", 6)), "output_path": str(out)}, "ai_video", tries=1)
            p = Path(data.get("output", out)) if data else None
            if p and p.exists() and probe_seconds(p) > 0.5:
                s["clip"] = p
            else:
                self.notes.append(f"{s['id']}: AI clip failed, the picture is moved by code instead")
                s["method"] = "still"
            done[0] += 1
            self.stage(f"AI clips {done[0]}/{len(todo)}")

        with ThreadPoolExecutor(max_workers=3) as ex:
            list(ex.map(one, todo))

    def narration(self, shots: list[dict]) -> Path | None:
        lines = [s for s in shots if s.get("narration", "").strip()]
        if not lines:
            return None
        self.stage(f"voice 0/{len(lines)}")
        voice = self.opts.get("voice") or None
        done = [0]

        def one(s: dict) -> None:
            out = self.dir / f"{s['id']}_voice.mp3"
            inp = {"text": s["narration"], "output_path": str(out)}
            if voice:
                inp["voice"] = voice
            if self.opts.get("voice_style"):
                inp["instructions"] = self.opts["voice_style"]
            data = self.tool("openrouter_tts", inp, "tts", tries=3)
            p = Path(data.get("output", out)) if data else None
            if p and p.exists():
                s["voice"] = p
                s["voice_seconds"] = probe_seconds(p)
            done[0] += 1
            self.stage(f"voice {done[0]}/{len(lines)}")

        with ThreadPoolExecutor(max_workers=3) as ex:
            list(ex.map(one, lines))
        missing = [s["id"] for s in lines if not s.get("voice")]
        if missing:
            self.notes.append(f"no voice for {', '.join(missing)}")
        return None

    def timeline(self, shots: list[dict]) -> float:
        t = 0.0
        for s in shots:
            dur = float(s.get("seconds") or 4)
            if s.get("voice_seconds"):
                dur = max(dur, s["voice_seconds"] + 0.5)
            s["start"], s["end"] = round(t, 3), round(t + dur, 3)
            t += dur
        return t

    def voice_track(self, shots: list[dict], total: float) -> Path | None:
        with_voice = [s for s in shots if s.get("voice")]
        if not with_voice:
            return None
        self.stage("mixing voice")
        out = self.dir / "narration.m4a"
        args = ["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-t", f"{total:.3f}",
                "-i", "anullsrc=r=44100:cl=stereo"]
        filters, labels = [], ["[0:a]"]
        for i, s in enumerate(with_voice, start=1):
            args += ["-i", str(s["voice"])]
            ms = int(s["start"] * 1000 + 150)
            filters.append(f"[{i}:a]aresample=44100,aformat=channel_layouts=stereo,adelay={ms}|{ms}[v{i}]")
            labels.append(f"[v{i}]")
        filters.append(f"{''.join(labels)}amix=inputs={len(labels)}:normalize=0:dropout_transition=0[a]")
        args += ["-filter_complex", ";".join(filters), "-map", "[a]", "-t", f"{total:.3f}", "-c:a", "aac",
                 "-b:a", "160k", str(out)]
        r = subprocess.run(args, capture_output=True, text=True, timeout=300)
        if r.returncode != 0 or not out.exists():
            self.notes.append("voice mix failed: " + r.stderr[-200:])
            return None
        return out

    def music(self) -> Path | None:
        prompt = self.opts.get("music")
        if prompt is False or prompt == "none":
            return None
        self.stage("music")
        out = self.dir / "music.mp3"
        p = prompt if isinstance(prompt, str) and prompt.strip() else \
            "calm cinematic instrumental background score, no vocals"
        data = self.tool("openrouter_music", {"prompt": p + ", instrumental, no vocals", "output_path": str(out)},
                         "music", tries=2)
        path = Path(data.get("output", out)) if data else None
        if path and path.exists() and probe_seconds(path) > 3:
            return path
        self.notes.append("music skipped")
        return None

    def captions(self, shots: list[dict]) -> list[dict]:
        words: list[dict] = []
        for s in shots:
            text = s.get("narration", "").strip()
            if not text or not s.get("voice_seconds"):
                continue
            ws = text.split()
            span = s["voice_seconds"] * 1000
            start = s["start"] * 1000 + 150
            weights = [max(2, len(re.sub(r"\W", "", w))) for w in ws]
            total = sum(weights)
            t = start
            for w, k in zip(ws, weights):
                d = span * k / total
                words.append({"word": w, "startMs": int(t), "endMs": int(t + d)})
                t += d
            if words:
                words[-1]["pageBreakAfter"] = True
        return words

    def cuts(self, shots: list[dict]) -> list[dict]:
        cuts: list[dict] = []
        n = 0
        for s in shots:
            base = {"id": s["id"], "in_seconds": s["start"], "out_seconds": s["end"]}
            if s["method"] == "text":
                cuts.append({**base, "source": "", "type": "hero_title",
                             "text": s.get("on_screen_text") or s["content"][:80],
                             "heroSubtitle": s.get("subtitle", ""), "titleFontSize": self.title_size})
                continue
            if s["method"] in ("ai_video", "provided_video") and s.get("clip"):
                clip_len = probe_seconds(s["clip"])
                dur = s["end"] - s["start"]
                if clip_len >= dur - 0.05:
                    cuts.append({**base, "source": self.url(s["clip"]), "source_in_seconds": 0})
                    continue
                # clip is shorter than the shot: play it, then hold its last frame with slow motion
                mid = round(s["start"] + clip_len - 0.05, 3)
                cuts.append({**base, "out_seconds": mid, "source": self.url(s["clip"]), "source_in_seconds": 0})
                last = self.dir / f"{s['id']}_last.png"
                subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-sseof", "-0.2", "-i", str(s["clip"]),
                                "-frames:v", "1", str(last)], timeout=60)
                img = last if last.exists() else s.get("image")
                if img:
                    cuts.append({"id": s["id"] + "_hold", "in_seconds": mid, "out_seconds": s["end"],
                                 "source": self.url(Path(img)), "animation": "zoom-in"})
                continue
            img = s.get("image")
            cut = {**base, "source": self.url(Path(img)), "animation": s.get("animation") or MOTIONS[n % len(MOTIONS)]}
            if s.get("on_screen_text"):
                cut.update({"type": "hero_title", "text": s["on_screen_text"], "backgroundImage": cut["source"],
                            "backgroundOverlay": 0.35, "titleFontSize": self.title_size})
            cuts.append(cut)
            n += 1
        return cuts

    def render(self, props: dict, out: Path, size: tuple[int, int], expected: float) -> bool:
        props_file = self.dir / "props.json"
        props_file.write_text(json.dumps(props, ensure_ascii=False))
        for attempt in range(2):
            self.stage("waiting for a render slot" if attempt == 0 else "rendering again (safe mode)")
            with self.h["heavy_slot"]():
                self.h["wait_memory"](self.job)
                self.stage("rendering" if attempt == 0 else "rendering again (safe mode)")
                conc = self.h["concurrency"] if attempt == 0 else "1"
                cmd = ["npx", "remotion", "render", "src/index.tsx", "Explainer", str(out), f"--props={props_file}",
                       f"--width={size[0]}", f"--height={size[1]}", f"--concurrency={conc}", "--log=warn"]
                if self.h.get("browser"):
                    cmd.append(f"--browser-executable={self.h['browser']}")
                proc = subprocess.Popen(cmd, cwd=str(self.h["composer"]), stdout=subprocess.PIPE,
                                        stderr=subprocess.STDOUT, text=True, env=self.h["env"],
                                        start_new_session=True)
                self.job["proc"] = proc
                try:
                    log, _ = proc.communicate(timeout=self.h["max_render_seconds"])
                except subprocess.TimeoutExpired:
                    import os
                    import signal

                    os.killpg(proc.pid, signal.SIGKILL)
                    log = "render timed out"
                finally:
                    self.job.pop("proc", None)
            if self.job.get("state") == "cancelled":
                raise InterruptedError("cancelled")
            got = probe_seconds(out) if out.exists() else 0
            if got > 0 and abs(got - expected) <= max(2.0, expected * 0.1):
                return True
            self.notes.append(f"render try {attempt + 1} failed: {(log or '')[-300:]}")
            props = {**props, "captions": []}  # safe mode: no captions
            props_file.write_text(json.dumps(props, ensure_ascii=False))
        return False

    # ---------------------------------------------------------------- run

    def run(self) -> dict:
        shots = [dict(s) for s in self.plan["shots"]]
        for s in shots:
            src = s.get("source")
            if src:
                s["source"] = src
        self.pictures(shots)
        self.clips(shots)
        for s in shots:
            if s["method"] == "provided_video" and s.get("source") and Path(s["source"]).exists():
                s["clip"] = Path(s["source"])
            elif s["method"] == "provided_video":
                s["method"] = "text"
        self.narration(shots)
        total = self.timeline(shots)
        voice = self.voice_track(shots, total)
        music = self.music()
        self.stage("building the timeline")
        props: dict[str, Any] = {"cuts": self.cuts(shots), "overlays": [], "audio": {}, "tailPaddingSeconds": 0.6}
        if self.opts.get("theme"):
            props["theme"] = self.opts["theme"]
        if voice:
            props["audio"]["narration"] = {"src": self.url(voice), "volume": 1}
        if music:
            props["audio"]["music"] = {"src": self.url(music), "volume": 0.12 if voice else 0.5, "loop": True,
                                       "fadeInSeconds": 1, "fadeOutSeconds": 2}
        if self.opts.get("captions", True) and voice:
            props["captions"] = self.captions(shots)
            vertical = self.plan.get("aspect_ratio", "9:16") in ("9:16", "4:5")
            props["captionStyle"] = {"wordsPerPage": 3 if vertical else 6, "fontSize": 64 if vertical else 52,
                                     "bottomOffset": 320 if vertical else 110}
        size = SIZES.get(self.plan.get("aspect_ratio", "9:16"), SIZES["9:16"])
        out = self.ws / "renders" / f"{re.sub(r'[^A-Za-z0-9_-]+', '_', self.plan.get('title') or 'video')[:40]}_{self.job['id']}.mp4"
        out.parent.mkdir(parents=True, exist_ok=True)
        if self.h["take_quota"](self.uid, "render"):
            return {"success": False, "error": "daily render limit reached; the pieces are saved", "notes": self.notes}
        ok = self.render(props, out, size, total + 0.6)
        if not ok:
            self.h["give_back_quota"](self.uid, "render")
            return {"success": False, "error": "the final render failed twice", "notes": self.notes[-6:]}
        self.stage("checking the video")
        if voice and not has_audio(out):
            self.notes.append("warning: the video has no sound track")
        return {
            "success": True,
            "video": str(out),
            "seconds": round(probe_seconds(out), 1),
            "size": f"{size[0]}x{size[1]}",
            "shots": len(shots),
            "cost_usd": round(self.cost, 4),
            "notes": self.notes,
        }
