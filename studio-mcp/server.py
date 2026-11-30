"""studio — MCP server that exposes OpenMontage (tools, pipelines, skills) and Remotion to LibreChat agents.

Transport: streamable HTTP at /mcp. Auth: X-API-Key (shared secret) + X-User-ID (LibreChat user).
Each user gets a private workspace; files in it are served at /files/<user-hash>/<path>.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import functools
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote

import anyio
import requests
import uvicorn
from mcp.server.fastmcp import Context

from media_proxy import MediaProxy, StudioMCP
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, PlainTextResponse, Response
from starlette.routing import Route

OM_DIR = Path(os.environ.get("OM_DIR", "/opt/openmontage")).resolve()
DATA_DIR = Path(os.environ.get("DATA_DIR", "/data/studio")).resolve()
PORT = int(os.environ.get("PORT", "3600"))
SECRET = os.environ.get("MCP_SHARED_SECRET", "")
PUBLIC_BASE = os.environ.get("PUBLIC_BASE_URL", f"http://localhost:{PORT}").rstrip("/")
INTERNAL_BASE = f"http://127.0.0.1:{PORT}"
WAIT_SECONDS = int(os.environ.get("STUDIO_WAIT_SECONDS", "240"))
MAX_JOB_SECONDS = int(os.environ.get("STUDIO_MAX_JOB_SECONDS", "3600"))
# two queues: "api" jobs mostly wait on OpenRouter (light), "heavy" jobs use CPU/RAM (Remotion, ffmpeg, analysis)
API_PARALLEL = int(os.environ.get("STUDIO_API_PARALLEL", "6"))
HEAVY_PARALLEL = int(os.environ.get("STUDIO_HEAVY_PARALLEL", os.environ.get("STUDIO_MAX_PARALLEL", "2")))
MIN_FREE_MB = int(os.environ.get("STUDIO_MIN_FREE_MB", "1200"))
MAX_PER_USER = int(os.environ.get("STUDIO_MAX_JOBS_PER_USER", "4"))
MAX_HEAVY_PER_USER = int(os.environ.get("STUDIO_MAX_HEAVY_PER_USER", "1"))
MAX_RENDER_SECONDS = int(os.environ.get("STUDIO_MAX_RENDER_SECONDS", "900"))
MAX_VIDEO_SECONDS = int(os.environ.get("STUDIO_MAX_VIDEO_SECONDS", "180"))
MAX_AI_CLIPS_PER_VIDEO = int(os.environ.get("STUDIO_MAX_AI_CLIPS_PER_VIDEO", "3"))
DAILY_LIMITS = {
    "ai_video": int(os.environ.get("STUDIO_MAX_AI_VIDEOS_PER_DAY", "10")),
    "ai_image": int(os.environ.get("STUDIO_MAX_AI_IMAGES_PER_DAY", "80")),
    "tts": int(os.environ.get("STUDIO_MAX_TTS_PER_DAY", "80")),
    "music": int(os.environ.get("STUDIO_MAX_MUSIC_PER_DAY", "10")),
    "render": int(os.environ.get("STUDIO_MAX_RENDERS_PER_DAY", "15")),
}
KIND_OF_TOOL = {"openrouter_video": "ai_video", "openrouter_image": "ai_image", "openrouter_tts": "tts",
                "openrouter_music": "music", "video_compose": "render"}
DAILY_USD = float(os.environ.get("STUDIO_MAX_USD_PER_DAY", "0") or 0)
LITELLM_URL = os.environ.get("LITELLM_URL", "").rstrip("/")
LITELLM_KEY = os.environ.get("LITELLM_CUSTOMER_KEY", "")
COST_MARKUP = float(os.environ.get("COST_MARKUP", "1") or 1)
# lower the customer's LiteLLM max_budget by studio spend, so chat, media and studio share one balance
SYNC_SPEND = os.environ.get("LITELLM_SYNC_MEDIA_SPEND", "true") != "false" and \
    os.environ.get("BUDGET_DISABLED", "") != "true"
MAX_IMPORT_MB = int(os.environ.get("STUDIO_MAX_IMPORT_MB", "300"))
COMPOSER = OM_DIR / "remotion-composer"

sys.path.insert(0, str(OM_DIR))
os.chdir(OM_DIR)
DATA_DIR.mkdir(parents=True, exist_ok=True)

# ---------------------------------------------------------------- users & paths


def user_hash(user_id: str) -> str:
    return hmac.new(SECRET.encode() or b"studio", user_id.encode(), hashlib.sha256).hexdigest()[:24]


def workspace(user_id: str) -> Path:
    ws = DATA_DIR / "users" / user_hash(user_id)
    ws.mkdir(parents=True, exist_ok=True)
    return ws


def current_user(ctx: Context) -> str:
    req = ctx.request_context.request
    uid = (req.headers.get("x-user-id") if req is not None else "") or ""
    uid = uid.strip()
    if not uid or "{{" in uid:
        raise ValueError("No user id: this tool works only inside a LibreChat chat.")
    return uid


def safe_path(ws: Path, p: str, must_exist: bool = False) -> Path:
    """A path inside the workspace (relative paths are relative to it)."""
    raw = str(p).strip()
    pub = f"{PUBLIC_BASE}/files/{ws.name}/"
    for prefix in (pub, f"{INTERNAL_BASE}/files/{ws.name}/"):
        if raw.startswith(prefix):
            raw = unquote(raw[len(prefix):].split("?")[0])
    path = (ws / raw).resolve() if not raw.startswith("/") else Path(raw).resolve()
    if path != ws and ws not in path.parents:
        raise ValueError(f"path {p} is outside your studio folder")
    if must_exist and not path.exists():
        raise ValueError(f"file not found: {p} (use list_files)")
    return path


def file_url(ws: Path, path: Path, internal: bool = False) -> str:
    rel = path.resolve().relative_to(ws).as_posix()
    return f"{INTERNAL_BASE if internal else PUBLIC_BASE}/files/{ws.name}/{quote(rel)}"


PATHISH = re.compile(r"\.(mp4|mov|webm|mkv|mp3|wav|m4a|aac|ogg|flac|png|jpe?g|webp|gif|svg|srt|vtt|ass|json|html|txt|md|zip)$", re.I)


def map_inputs(ws: Path, value: Any) -> Any:
    """Workspace links/paths → absolute local paths; absolute paths outside the workspace are refused
    (OpenMontage's own read-only files under OM_DIR are allowed)."""
    if isinstance(value, dict):
        return {k: map_inputs(ws, v) for k, v in value.items()}
    if isinstance(value, list):
        return [map_inputs(ws, v) for v in value]
    if isinstance(value, str):
        s = value.strip()
        if s.startswith((f"{PUBLIC_BASE}/files/{ws.name}/", f"{INTERNAL_BASE}/files/{ws.name}/")):
            return str(safe_path(ws, s))
        if s.startswith("/") and "\n" not in s and len(s) < 1024:
            p = Path(s).resolve()
            if p == ws or ws in p.parents or p == OM_DIR or OM_DIR in p.parents:
                return str(p)
            if PATHISH.search(s) or s.count("/") > 1:
                raise ValueError(f"path {s} is outside your studio folder; use a path relative to it")
        if not s.startswith(("http://", "https://", "/")) and PATHISH.search(s) and "\n" not in s and len(s) < 512:
            return str(safe_path(ws, s))
    return value


def link_outputs(ws: Path, value: Any) -> Any:
    """Local workspace paths in a result → public links."""
    if isinstance(value, dict):
        return {k: link_outputs(ws, v) for k, v in value.items()}
    if isinstance(value, list):
        return [link_outputs(ws, v) for v in value]
    if isinstance(value, str) and value.startswith(str(ws)):
        try:
            p = Path(value).resolve()
            if p.exists() and ws in p.parents:
                return file_url(ws, p)
        except Exception:
            pass
    return value


# ---------------------------------------------------------------- spend ledger & credit

LEDGER = DATA_DIR / "ledger.json"
_ledger_lock = threading.Lock()


def _ledger() -> dict:
    try:
        return json.loads(LEDGER.read_text())
    except Exception:
        return {"total": {}, "days": {}}


def add_spend(user_id: str, usd: float) -> None:
    if not usd or usd <= 0:
        return
    usd = usd * COST_MARKUP
    with _ledger_lock:
        led = _ledger()
        day = time.strftime("%Y-%m-%d")
        led["total"][user_id] = round(led["total"].get(user_id, 0) + usd, 6)
        led["days"].setdefault(day, {})[user_id] = round(led["days"].get(day, {}).get(user_id, 0) + usd, 6)
        for d in list(led["days"]):
            if d < time.strftime("%Y-%m-%d", time.gmtime(time.time() - 40 * 86400)):
                del led["days"][d]
        LEDGER.write_text(json.dumps(led))
    sync_spend_later(user_id)


def unsynced(user_id: str) -> float:
    led = _ledger()
    return max(0.0, led["total"].get(user_id, 0) - led.get("synced", {}).get(user_id, 0))


_sync_off = ""
_sync_locks: dict[str, threading.Lock] = {}


def _customer(user_id: str) -> dict | None:
    r = requests.get(f"{LITELLM_URL}/customer/info", params={"end_user_id": user_id},
                     headers={"Authorization": f"Bearer {LITELLM_KEY}"}, timeout=8)
    if r.status_code in (400, 404):
        return None
    r.raise_for_status()
    return r.json()


def sync_spend(user_id: str) -> None:
    """Move studio spend not yet in LiteLLM into it by lowering the customer's max_budget."""
    global _sync_off
    if not (SYNC_SPEND and LITELLM_URL and LITELLM_KEY) or _sync_off:
        return
    lock = _sync_locks.setdefault(user_id, threading.Lock())
    with lock:
        delta = round(unsynced(user_id), 6)
        if delta < 0.0001:
            return
        try:
            j = _customer(user_id)
            if j is None:
                return
            budget = float((j.get("litellm_budget_table") or {}).get("max_budget", j.get("max_budget")) or 0)
            new = round(max(0.0, budget - delta), 6)
            r = requests.post(f"{LITELLM_URL}/customer/update", json={"user_id": user_id, "max_budget": new},
                              headers={"Authorization": f"Bearer {LITELLM_KEY}"}, timeout=8)
            if r.status_code in (401, 403):
                _sync_off = f"LiteLLM refused /customer/update (HTTP {r.status_code})"
                print("[studio] " + _sync_off, flush=True)
                return
            r.raise_for_status()
            with _ledger_lock:
                led = _ledger()
                led.setdefault("synced", {})[user_id] = round(led.get("synced", {}).get(user_id, 0) + delta, 6)
                LEDGER.write_text(json.dumps(led))
            print(f"[studio] {user_id}: ${delta:.4f} moved to LiteLLM (max_budget {budget:.4f} -> {new:.4f})", flush=True)
        except Exception as err:  # noqa: BLE001  retried by the loop
            print(f"[studio] spend sync failed for {user_id}: {err}", flush=True)


def sync_spend_later(user_id: str) -> None:
    threading.Thread(target=sync_spend, args=(user_id,), daemon=True).start()


def sync_loop() -> None:
    while True:
        time.sleep(60)
        led = _ledger()
        for uid in list(led["total"]):
            if unsynced(uid) >= 0.0001:
                sync_spend(uid)


def count_today(user_id: str, kind: str) -> int:
    return _ledger().get("counts", {}).get(time.strftime("%Y-%m-%d"), {}).get(user_id, {}).get(kind, 0)


def take_quota(user_id: str, kind: str) -> str | None:
    """Count one use of `kind` today; the reason if the daily limit is reached."""
    limit = DAILY_LIMITS.get(kind, 0)
    if not limit:
        return None
    with _ledger_lock:
        led = _ledger()
        day = time.strftime("%Y-%m-%d")
        counts = led.setdefault("counts", {})
        for d in list(counts):
            if d != day:
                del counts[d]
        mine = counts.setdefault(day, {}).setdefault(user_id, {})
        if mine.get(kind, 0) >= limit:
            return f"daily limit reached for {kind} ({limit}/day); it resets at midnight UTC"
        mine[kind] = mine.get(kind, 0) + 1
        LEDGER.write_text(json.dumps(led))
    return None


def give_back_quota(user_id: str, kind: str) -> None:
    with _ledger_lock:
        led = _ledger()
        mine = led.get("counts", {}).get(time.strftime("%Y-%m-%d"), {}).get(user_id, {})
        if mine.get(kind, 0) > 0:
            mine[kind] -= 1
            LEDGER.write_text(json.dumps(led))


def spend_today(user_id: str) -> float:
    return _ledger()["days"].get(time.strftime("%Y-%m-%d"), {}).get(user_id, 0.0)


def check_credit(user_id: str, estimate: float) -> str | None:
    """None if the user may spend `estimate` USD; otherwise the reason."""
    if estimate <= 0:
        return None
    estimate = estimate * COST_MARKUP
    with _jobs_lock:
        inflight = sum(float(j.get("estimate_usd") or 0) * COST_MARKUP for j in _jobs.values()
                       if j["user"] == user_id and j["state"] in ("queued", "running"))
    if DAILY_USD and spend_today(user_id) + estimate > DAILY_USD:
        return f"daily studio limit reached (${DAILY_USD:.2f}/day)"
    if LITELLM_URL and LITELLM_KEY:
        try:
            r = requests.get(
                f"{LITELLM_URL}/customer/info",
                params={"end_user_id": user_id},
                headers={"Authorization": f"Bearer {LITELLM_KEY}"},
                timeout=8,
            )
            if r.status_code in (400, 404):
                return "no credit on this account"
            j = r.json()
            budget = (j.get("litellm_budget_table") or {}).get("max_budget", j.get("max_budget")) or 0
            if j.get("blocked"):
                return "account is blocked"
            if isinstance(j.get("models"), list) and j["models"]:
                return "free plan: studio media needs paid credit"
            left = float(budget) - float(j.get("spend") or 0) - unsynced(user_id) - inflight
            if left < estimate:
                return f"not enough credit (${max(left, 0):.2f} left, about ${estimate:.2f} needed)"
        except Exception as err:  # noqa: BLE001
            return f"credit check failed: {err}"
    return None


# ---------------------------------------------------------------- OpenMontage registry (metadata only)

_registry = None


def registry():
    global _registry
    if _registry is None:
        from tools.tool_registry import registry as reg

        reg.discover()
        _registry = reg
    return _registry


def tool_summary(t) -> dict:
    st = t.get_status()
    return {
        "name": t.name,
        "capability": t.capability,
        "provider": t.provider,
        "available": getattr(st, "value", str(st)) == "available",
        "best_for": list(getattr(t, "best_for", []) or [])[:3],
    }


# ---------------------------------------------------------------- jobs

_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()
_slots = {"api": threading.Semaphore(API_PARALLEL), "heavy": threading.Semaphore(HEAVY_PARALLEL)}


def free_mb() -> int:
    try:
        for line in open("/proc/meminfo"):
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except Exception:
        pass
    return 1 << 20


def queue_position(job: dict) -> int:
    with _jobs_lock:
        return 1 + sum(1 for j in _jobs.values() if j["state"] == "queued" and j["lane"] == job["lane"]
                       and j["created"] < job["created"])


def _job_file(ws: Path, jid: str) -> Path:
    d = ws / ".jobs"
    d.mkdir(exist_ok=True)
    return d / f"{jid}.json"


def _save_job(job: dict) -> None:
    ws = Path(job["ws"])
    _job_file(ws, job["id"]).write_text(json.dumps({k: v for k, v in job.items() if k != "proc"}, default=str))


def _load_job(ws: Path, jid: str) -> dict | None:
    with _jobs_lock:
        if jid in _jobs:
            return _jobs[jid]
    f = ws / ".jobs" / f"{re.sub(r'[^a-z0-9]', '', jid)}.json"
    if f.exists():
        j = json.loads(f.read_text())
        if j.get("state") in ("queued", "running"):
            j["state"] = "failed"
            j["result"] = {"success": False, "error": "server restarted while this job was running; run it again"}
        return j
    return None


def _active(user_id: str, lane: str | None = None) -> int:
    with _jobs_lock:
        return sum(1 for j in _jobs.values() if j["user"] == user_id and j["state"] in ("queued", "running")
                   and (lane is None or j["lane"] == lane))


def start_job(user_id: str, kind: str, label: str, cmd: list[str], cwd: Path, env: dict, result_file: Path | None,
              estimate: float, finish=None, lane: str = "heavy", quota: str | None = None,
              max_seconds: int | None = None) -> dict:
    if _active(user_id) >= MAX_PER_USER:
        raise ValueError(f"you already have {MAX_PER_USER} studio jobs running; wait for one (job_status) or cancel_job")
    if lane == "heavy" and _active(user_id, "heavy") >= MAX_HEAVY_PER_USER:
        raise ValueError("you already have a render/processing job running; wait for it with job_status, then continue")
    if quota:
        reason = take_quota(user_id, quota)
        if reason:
            raise ValueError(reason)
    ws = workspace(user_id)
    jid = uuid.uuid4().hex[:12]
    job = {"id": jid, "user": user_id, "ws": str(ws), "kind": kind, "label": label, "state": "queued",
           "created": time.time(), "estimate_usd": estimate, "result": None, "log": "", "lane": lane, "quota": quota}
    with _jobs_lock:
        _jobs[jid] = job
    _save_job(job)

    def run():
        with _slots[lane]:
            # heavy work waits until the machine has free memory (protects LibreChat when many users render)
            while lane == "heavy" and free_mb() < MIN_FREE_MB and job["state"] != "cancelled":
                time.sleep(3)
            if job["state"] == "cancelled":
                if quota:
                    give_back_quota(user_id, quota)
                return
            job["state"] = "running"
            job["started"] = time.time()
            _save_job(job)
            log_path = ws / ".jobs" / f"{jid}.log"
            try:
                with open(log_path, "w") as log:
                    proc = subprocess.Popen(cmd, cwd=str(cwd), env=env, stdout=log, stderr=subprocess.STDOUT,
                                            start_new_session=True)
                    job["proc"] = proc
                    try:
                        code = proc.wait(timeout=max_seconds or MAX_JOB_SECONDS)
                    except subprocess.TimeoutExpired:
                        os.killpg(proc.pid, 9)
                        code = -9
                tail = log_path.read_text(errors="ignore")[-3000:] if log_path.exists() else ""
                if job["state"] == "cancelled":
                    res = {"success": False, "error": "cancelled"}
                elif result_file is not None and result_file.exists():
                    res = json.loads(result_file.read_text())
                else:
                    res = {"success": code == 0, "error": None if code == 0 else f"exit code {code}"}
                if finish is not None and job["state"] != "cancelled":
                    res = finish(res, code, tail)
                if not res.get("success"):
                    res.setdefault("log_tail", tail[-1500:])
                    if quota:
                        give_back_quota(user_id, quota)
                add_spend(user_id, float(res.get("cost_usd") or 0))
                job["result"] = link_outputs(ws, res)
                if job["state"] != "cancelled":
                    job["state"] = "done" if res.get("success") else "failed"
            except Exception as err:  # noqa: BLE001
                job["result"] = {"success": False, "error": f"{type(err).__name__}: {err}"}
                job["state"] = "failed"
            finally:
                job.pop("proc", None)
                job["finished"] = time.time()
                _save_job(job)
                if result_file is not None:
                    result_file.unlink(missing_ok=True)

    threading.Thread(target=run, daemon=True).start()
    return job


def wait_job(job: dict, seconds: int) -> dict:
    end = time.time() + max(0, min(seconds, WAIT_SECONDS))
    while time.time() < end and job["state"] in ("queued", "running"):
        time.sleep(1)
    return job_view(job)


def job_view(job: dict) -> dict:
    v = {"job_id": job["id"], "state": job["state"], "what": job["label"]}
    if job["state"] == "queued":
        v["queue_position"] = queue_position(job)
    if job["state"] in ("queued", "running"):
        v["elapsed_seconds"] = int(time.time() - job.get("started", job["created"]))
        if job.get("stage"):
            v["stage"] = job["stage"]
        v["next"] = (f"Not finished. Call job_status with job_id {job['id']} now (it waits up to {WAIT_SECONDS}s). "
                     "Do not answer the user until the state is done or failed.")
    else:
        v["result"] = job["result"]
    return v


def tool_env() -> dict:
    env = dict(os.environ)
    env["PYTHONPATH"] = str(OM_DIR) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env.setdefault("PYTHONUNBUFFERED", "1")
    return env


# ---------------------------------------------------------------- MCP

INSTRUCTIONS = """studio = OpenMontage production system + Remotion renderer.

ROUTING — what is made by code (Remotion, free, fast) and what by AI models (paid, slow):
- Remotion (code): titles, text, lists, numbers, prices, charts, logos, end cards, captions/subtitles, transitions,
  slideshows, kinetic typography, UI/app mockups, and MOVEMENT OF STILL PICTURES (zoom, pan, parallax, reveal).
- AI image (openrouter_image): any picture that does not exist yet: people, places, products in a scene,
  characters, backgrounds. One picture per shot; reuse it with reference_images to keep a character the same.
- AI video (openrouter_video): ONLY where real motion is the point (a person walking/talking, liquid pouring,
  hair/cloth moving, a real camera fly-through) and a moving still picture would look wrong. 4-8 s per clip,
  at most 3 clips per video; start each clip from its AI image (first_frame).
- Voice: openrouter_tts, one file for the whole narration when possible. Music: openrouter_music or a library tool.
- Everything is put together in ONE final render (remotion_render or run_tool video_compose).

ORDER (always):
1. plan_video with the shot list -> the server checks limits, may change ai_video shots to stills, and returns
   the approved plan with cost/time. Follow the approved plan, not your first idea.
2. make_video with the plan_file: the server makes pictures, clips, voice, music, captions and the final render.
3. Call job_status until state is done or failed. Only then answer the user, with the final video link.
   Never stop after plan_video: a plan is not a result. (run_tool / remotion_render are for special edits.)

PUBLISHING / AFTER THE VIDEO: social_list_accounts, social_connect_account, social_publish, social_post_status,
social_list_scheduled, social_cancel_post, make_thumbnail, transcribe_video, get_video_transcript, cut_clips.
Give them studio links directly (they are imported automatically).

Docs: read_doc("AGENT_GUIDE.md"), list_docs("pipeline_defs"), skills via read_doc. list_tools / tool_info for tools.
Paths are relative to the user's studio folder. Busy server: jobs wait in a queue (queue_position); just call
job_status again. Never start the same job twice.
"""

mcp = StudioMCP("studio", instructions=INSTRUCTIONS, stateless_http=True, json_response=True,
                host="0.0.0.0", port=PORT, streamable_http_path="/mcp")
# publishing, transcripts, clips and thumbnails come from openrouter-media, served under studio
MEDIA_MCP_URL = os.environ.get("MEDIA_MCP_URL", "http://openrouter-media:3400/mcp").strip()
if MEDIA_MCP_URL.lower() not in ("", "none", "off"):
    mcp.proxy = MediaProxy(MEDIA_MCP_URL, SECRET, [f"{PUBLIC_BASE}/files/"], {"import_media", "list_media_models"})
mcp.user_of = current_user

def threaded(fn):
    """Run a blocking tool in a worker thread. FastMCP runs sync tools on the event loop, which would freeze
    the whole server (including /files, which Remotion reads while rendering) during job waits."""

    @functools.wraps(fn)
    async def wrapper(*args, **kwargs):
        return await anyio.to_thread.run_sync(functools.partial(fn, *args, **kwargs))

    return wrapper


DOC_ROOTS = ["AGENT_GUIDE.md", "PROJECT_CONTEXT.md", "README.md", "pipeline_defs", "skills", "styles", "schemas",
             "remotion-composer/SCENE_TYPES.md", "docs"]


def _doc_path(p: str) -> Path:
    path = (OM_DIR / p.strip().lstrip("/")).resolve()
    if OM_DIR not in path.parents and path != OM_DIR:
        raise ValueError("outside OpenMontage")
    rel = path.relative_to(OM_DIR).as_posix()
    if not any(rel == r or rel.startswith(r.rstrip("/") + "/") for r in DOC_ROOTS):
        raise ValueError(f"not a doc. Doc folders: {', '.join(DOC_ROOTS)}")
    return path


@mcp.tool()
@threaded
def list_docs(folder: str = "") -> dict:
    """List OpenMontage docs: AGENT_GUIDE.md, pipeline_defs/, skills/, styles/, schemas/. folder e.g. "skills/core"."""
    if not folder:
        return {"docs": [r + ("/" if (OM_DIR / r).is_dir() else "") for r in DOC_ROOTS if (OM_DIR / r).exists()]}
    d = _doc_path(folder)
    if not d.is_dir():
        raise ValueError("not a folder")
    items = sorted(x.relative_to(OM_DIR).as_posix() + ("/" if x.is_dir() else "") for x in d.iterdir()
                   if not x.name.startswith((".", "__")))
    return {"folder": folder, "items": items}


@mcp.tool()
@threaded
def read_doc(path: str, offset: int = 0, limit: int = 20000) -> dict:
    """Read an OpenMontage doc (markdown/yaml/json) by path, e.g. "AGENT_GUIDE.md", "pipeline_defs/animated-explainer.yaml".
    Long files: pass offset (characters) to continue."""
    p = _doc_path(path)
    if p.is_dir():
        return list_docs(path)
    text = p.read_text(encoding="utf-8", errors="ignore")
    limit = max(1000, min(limit, 40000))
    part = text[offset: offset + limit]
    out = {"path": path, "size": len(text), "text": part}
    if offset + limit < len(text):
        out["next_offset"] = offset + limit
    return out


@mcp.tool()
@threaded
def list_tools(capability: str = "", available_only: bool = True) -> dict:
    """OpenMontage tools on this server. capability filter e.g. image_generation, video_generation, tts,
    music_generation, video_post, analysis, subtitle, audio_processing."""
    reg = registry()
    tools = [tool_summary(t) for t in reg._tools.values()] if hasattr(reg, "_tools") else [
        tool_summary(reg.get(n)) for n in reg.list_tools()]
    if capability:
        tools = [t for t in tools if t["capability"] == capability]
    if available_only:
        tools = [t for t in tools if t["available"]]
    tools.sort(key=lambda t: (t["capability"], t["name"]))
    return {"count": len(tools), "tools": tools}


@mcp.tool()
@threaded
def tool_info(name: str) -> dict:
    """Full info about one OpenMontage tool: inputs (JSON schema), what it is good for, cost, availability."""
    t = registry().get(name)
    if t is None:
        raise ValueError(f"no tool {name}; use list_tools")
    info = t.get_info()
    keep = ["name", "capability", "provider", "status", "best_for", "not_good_for", "supports", "input_schema",
            "dependencies", "fallback_tools", "execution_mode"]
    return {k: info.get(k) for k in keep if k in info}


@mcp.tool()
@threaded
def run_tool(name: str, inputs: dict, ctx: Context, wait_seconds: int = 240) -> dict:
    """Run an OpenMontage tool with its inputs (see tool_info). File paths are relative to the user's studio folder;
    set output_path (e.g. "renders/final.mp4"). Waits up to wait_seconds, else returns job_id for job_status."""
    uid = current_user(ctx)
    ws = workspace(uid)
    t = registry().get(name)
    if t is None:
        raise ValueError(f"no tool {name}; use list_tools")
    mapped = map_inputs(ws, inputs or {})
    try:
        estimate = float(t.estimate_cost(mapped) or 0)
    except Exception:
        estimate = 0.0
    reason = check_credit(uid, estimate)
    if reason:
        return {"success": False, "error": reason}
    tmp = ws / ".jobs"
    tmp.mkdir(exist_ok=True)
    stamp = uuid.uuid4().hex[:8]
    inputs_file, result_file = tmp / f"in_{stamp}.json", tmp / f"out_{stamp}.json"
    inputs_file.write_text(json.dumps(mapped))
    cmd = [sys.executable, str(Path(__file__).with_name("runner.py")), name, str(inputs_file), str(result_file)]

    def finish(res, code, tail):
        inputs_file.unlink(missing_ok=True)
        return res

    lane = "api" if getattr(t, "provider", "") == "openrouter" else "heavy"
    quota = KIND_OF_TOOL.get(name)
    if name == "video_compose" and (mapped.get("operation") not in (None, "render", "compose", "remotion_render")):
        quota = None
    try:
        job = start_job(uid, "tool", f"{name}", cmd, ws, tool_env(), result_file, estimate, finish, lane=lane,
                        quota=quota, max_seconds=MAX_RENDER_SECONDS if lane == "heavy" else None)
    except ValueError as err:
        inputs_file.unlink(missing_ok=True)
        return {"success": False, "error": str(err)}
    return wait_job(job, wait_seconds)


@mcp.tool()
@threaded
def remotion_compositions() -> dict:
    """Remotion compositions in OpenMontage's composer (ids for remotion_render) and the scene-type doc to read."""
    root = (COMPOSER / "src" / "Root.tsx").read_text(encoding="utf-8", errors="ignore")
    ids = re.findall(r'<Composition\s+[^>]*?id="([^"]+)"', root, re.S) or re.findall(r'id="([^"]+)"', root)
    return {"compositions": ids, "docs": ["remotion-composer/SCENE_TYPES.md", "skills (search 'remotion')"],
            "props_example": "remotion-composer/titled_video_props.json"}


@mcp.tool()
@threaded
def remotion_render(composition: str, props: dict, ctx: Context, output_path: str = "renders/video.mp4",
                    wait_seconds: int = 240) -> dict:
    """Render a Remotion composition (see remotion_compositions) with props. Media in props may be studio paths
    or links; they are passed to Remotion as URLs. Returns the mp4 link (or job_id)."""
    uid = current_user(ctx)
    ws = workspace(uid)
    if not re.fullmatch(r"[A-Za-z0-9_-]+", composition):
        raise ValueError("bad composition id")
    out = safe_path(ws, output_path)
    out.parent.mkdir(parents=True, exist_ok=True)

    def to_urls(v):
        if isinstance(v, dict):
            return {k: to_urls(x) for k, x in v.items()}
        if isinstance(v, list):
            return [to_urls(x) for x in v]
        if isinstance(v, str) and not v.startswith(("http://", "https://", "data:")) and PATHISH.search(v) \
                and "\n" not in v and len(v) < 512:
            p = safe_path(ws, v)
            if p.exists():
                return file_url(ws, p, internal=True)
        if isinstance(v, str) and v.startswith(f"{PUBLIC_BASE}/files/{ws.name}/"):
            return file_url(ws, safe_path(ws, v), internal=True)
        return v

    props_file = ws / ".jobs" / f"props_{uuid.uuid4().hex[:8]}.json"
    props_file.parent.mkdir(exist_ok=True)
    props_file.write_text(json.dumps(to_urls(props or {})))
    entry = "src/index.tsx"
    cmd = ["npx", "remotion", "render", entry, composition, str(out), f"--props={props_file}",
           "--concurrency=" + os.environ.get("REMOTION_CONCURRENCY", "2"), "--log=warn"]
    browser = os.environ.get("REMOTION_BROWSER_EXECUTABLE")
    if browser:
        cmd.append(f"--browser-executable={browser}")

    def finish(res, code, tail):
        props_file.unlink(missing_ok=True)
        if code == 0 and out.exists() and out.stat().st_size > 0:
            return {"success": True, "output": str(out), "bytes": out.stat().st_size}
        return {"success": False, "error": f"remotion render failed (exit {code})", "log_tail": tail[-2000:]}

    try:
        job = start_job(uid, "remotion", f"remotion {composition}", cmd, COMPOSER, tool_env(), None, 0.0, finish,
                        lane="heavy", quota="render", max_seconds=MAX_RENDER_SECONDS)
    except ValueError as err:
        props_file.unlink(missing_ok=True)
        return {"success": False, "error": str(err)}
    return wait_job(job, wait_seconds)


SHOT_METHODS = ("text", "still", "ai_video", "provided_video")


@mcp.tool()
@threaded
def plan_video(shots: list[dict], ctx: Context, title: str = "", aspect_ratio: str = "9:16") -> dict:
    """Check a shot list before making anything. Each shot: {"id": "s1", "seconds": 4, "content": "what is seen",
    "method": "text" | "still" | "ai_video" | "provided_video", "picture": "ai" | "provided",
    "narration": "what the voice says in this shot (user's language)", "on_screen_text": "optional big text",
    "motion": "for ai_video: what moves", "source": "studio path of a provided picture/clip"}.
    text = Remotion only (titles, lists, numbers, logo, end card). still = one picture moved by code (zoom/pan/
    parallax). ai_video = AI clip, only for real motion. Returns the approved plan (limits applied), cost and time."""
    uid = current_user(ctx)
    ws = workspace(uid)
    if not shots:
        raise ValueError("shots is empty")
    notes: list[str] = []
    approved: list[dict] = []
    left_video = max(0, DAILY_LIMITS["ai_video"] - count_today(uid, "ai_video"))
    allow_video = min(MAX_AI_CLIPS_PER_VIDEO, left_video)
    used_video = 0
    total = 0.0
    for i, raw in enumerate(shots[:40]):
        s = {
            "id": re.sub(r"[^A-Za-z0-9_-]", "", str(raw.get("id") or f"s{i + 1}"))[:20] or f"s{i + 1}",
            "seconds": float(raw.get("seconds") or 4),
            "content": str(raw.get("content") or "")[:600],
            "method": str(raw.get("method") or "still"),
            "picture": str(raw.get("picture") or "ai"),
        }
        for k in ("narration", "on_screen_text", "subtitle", "motion", "animation"):
            if raw.get(k):
                s[k] = str(raw[k])[:1200 if k == "narration" else 300]
        if raw.get("source"):
            s["source"] = str(safe_path(ws, str(raw["source"]), must_exist=True))
            if s["method"] == "still":
                s["picture"] = "provided"
        if s["method"] not in SHOT_METHODS:
            notes.append(f'{s["id"]}: unknown method "{s["method"]}" -> still')
            s["method"] = "still"
        s["seconds"] = max(1.0, min(s["seconds"], 15.0))
        if s["method"] == "ai_video":
            if used_video >= allow_video:
                why = "daily AI video limit" if used_video >= left_video else f"max {MAX_AI_CLIPS_PER_VIDEO} AI clips per video"
                notes.append(f'{s["id"]}: {why} -> still picture moved by code')
                s["method"] = "still"
            else:
                used_video += 1
                if s["seconds"] > 8:
                    notes.append(f'{s["id"]}: AI clip limited to 8 s (rest holds the last frame)')
                s["clip_seconds"] = int(min(8, max(4, round(s["seconds"]))))
        if total + s["seconds"] > MAX_VIDEO_SECONDS:
            notes.append(f'{s["id"]} and later shots dropped: video limit is {MAX_VIDEO_SECONDS} s')
            break
        total += s["seconds"]
        s["makes"] = {
            "text": "Remotion only",
            "still": "AI picture + Remotion motion" if s["picture"] == "ai" else "provided picture + Remotion motion",
            "ai_video": "AI picture (first frame) + AI clip",
            "provided_video": "provided clip, trimmed in the render",
        }[s["method"]]
        approved.append(s)
    n_img = sum(1 for s in approved if s["method"] in ("still", "ai_video") and s["picture"] == "ai")
    left_img = max(0, DAILY_LIMITS["ai_image"] - count_today(uid, "ai_image"))
    if n_img > left_img:
        notes.append(f"only {left_img} AI pictures left today: reuse pictures across shots")
    if count_today(uid, "render") >= DAILY_LIMITS["render"]:
        notes.append("daily render limit reached: the final render will be refused today")
    img_usd = float(os.environ.get("ESTIMATE_IMAGE_USD", "0.08"))
    vid_usd = float(os.environ.get("ESTIMATE_VIDEO_USD_PER_SECOND", "0.05"))
    cost = n_img * img_usd + sum(s.get("clip_seconds", 0) for s in approved) * vid_usd + 0.15
    minutes = 1 + n_img * 0.3 + used_video * 3 + total / 20
    plan = {
        "title": title, "aspect_ratio": aspect_ratio, "total_seconds": round(total, 1), "shots": approved,
        "ai_pictures": n_img, "ai_clips": used_video, "estimated_cost_usd": round(cost, 2),
        "estimated_minutes": round(minutes, 1), "notes": notes,
        "steps": [
            f"1. openrouter_image for the {n_img} AI pictures (aspect_ratio {aspect_ratio}); same character -> reference_images",
            f"2. openrouter_video for the {used_video} ai_video shots, first_frame = that shot's picture",
            "3. openrouter_tts for the narration, openrouter_music (or library) for the score",
            "4. ONE remotion_render (or video_compose) with all shots, voice, music and captions",
        ],
    }
    pid = uuid.uuid4().hex[:8]
    p = ws / "plans" / f"plan_{pid}.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(plan, ensure_ascii=False, indent=1))
    plan["plan_file"] = p.relative_to(ws).as_posix()
    plan["next"] = (f'Now call make_video with plan_file "{plan["plan_file"]}". A plan is not a result: do not answer '
                    "the user until make_video/job_status returns the finished video link.")
    return plan


def _heavy_slot():
    return _slots["heavy"]


def _wait_memory(job: dict) -> None:
    while free_mb() < MIN_FREE_MB and job.get("state") != "cancelled":
        job["stage"] = "waiting for free memory"
        time.sleep(3)


@mcp.tool()
@threaded
def make_video(plan_file: str, ctx: Context, style: str = "", character: str = "", voice: str = "",
               voice_style: str = "", music: str = "", captions: bool = True, theme: str = "",
               wait_seconds: int = 240) -> dict:
    """Make the whole video from an approved plan (plan_video) on the server: pictures, AI clips, narration,
    music, captions and the final render, with retries. style = visual style for every picture; character = how
    the main character looks (kept the same in every picture); voice = voice id (optional); music = music prompt
    or "none". Returns the video link, or job_id: then call job_status until done. Do not reply before that."""
    uid = current_user(ctx)
    ws = workspace(uid)
    pf = safe_path(ws, plan_file, must_exist=True)
    plan = json.loads(pf.read_text())
    if not plan.get("shots"):
        raise ValueError("the plan has no shots")
    with _jobs_lock:
        busy = [j for j in _jobs.values() if j["user"] == uid and j["kind"] == "produce"
                and j["state"] in ("queued", "running")]
    if busy:
        return {"success": False, "error": f"a video is already being made (job_id {busy[0]['id']}); "
                                          "call job_status with that job_id"}
    estimate = float(plan.get("estimated_cost_usd") or 0)
    reason = check_credit(uid, estimate)
    if reason:
        return {"success": False, "error": reason}
    jid = uuid.uuid4().hex[:12]
    job = {"id": jid, "user": uid, "ws": str(ws), "kind": "produce", "label": f"video: {plan.get('title') or 'untitled'}",
           "state": "running", "created": time.time(), "started": time.time(), "estimate_usd": estimate,
           "result": None, "log": "", "lane": "produce", "quota": None, "stage": "starting"}
    with _jobs_lock:
        _jobs[jid] = job
    _save_job(job)
    opts = {"style": style, "character": character, "voice": voice, "voice_style": voice_style,
            "music": "none" if music.strip().lower() == "none" else music, "captions": captions, "theme": theme}
    helpers = {
        "registry": registry, "take_quota": take_quota, "give_back_quota": give_back_quota, "add_spend": add_spend,
        "file_url": file_url, "heavy_slot": _heavy_slot, "wait_memory": _wait_memory, "composer": COMPOSER,
        "max_render_seconds": int(os.environ.get("STUDIO_MAX_VIDEO_RENDER_SECONDS", "1800")),
        "concurrency": os.environ.get("REMOTION_CONCURRENCY", "2"), "env": tool_env(),
        "browser": os.environ.get("REMOTION_BROWSER_EXECUTABLE"),
    }

    def run():
        from producer import Producer

        try:
            res = Producer(job, uid, ws, plan, opts, helpers).run()
        except InterruptedError:
            res = {"success": False, "error": "cancelled"}
        except Exception as err:  # noqa: BLE001
            res = {"success": False, "error": f"{type(err).__name__}: {err}"}
        job["result"] = link_outputs(ws, res)
        if job["state"] != "cancelled":
            job["state"] = "done" if res.get("success") else "failed"
        job["finished"] = time.time()
        job.pop("stage", None)
        _save_job(job)

    threading.Thread(target=run, daemon=True).start()
    return wait_job(job, wait_seconds)


@mcp.tool()
@threaded
def studio_load() -> dict:
    """How busy the studio server is (queues and free memory)."""
    with _jobs_lock:
        q = {lane: {"running": sum(1 for j in _jobs.values() if j["lane"] == lane and j["state"] == "running"),
                    "waiting": sum(1 for j in _jobs.values() if j["lane"] == lane and j["state"] == "queued")}
             for lane in ("api", "heavy")}
    return {"queues": q, "free_memory_mb": free_mb(), "limits": {"api_parallel": API_PARALLEL,
            "heavy_parallel": HEAVY_PARALLEL}}


@mcp.tool()
@threaded
def job_status(job_id: str, ctx: Context, wait_seconds: int = 240) -> dict:
    """State of a studio job; waits up to wait_seconds for it to finish."""
    uid = current_user(ctx)
    job = _load_job(workspace(uid), job_id.strip())
    if job is None or job["user"] != uid:
        raise ValueError("no such job")
    return wait_job(job, wait_seconds) if job["state"] in ("queued", "running") else job_view(job)


@mcp.tool()
@threaded
def cancel_job(job_id: str, ctx: Context) -> dict:
    """Stop a running studio job."""
    uid = current_user(ctx)
    with _jobs_lock:
        job = _jobs.get(job_id.strip())
    if job is None or job["user"] != uid:
        raise ValueError("no such running job")
    job["state"] = "cancelled"
    proc = job.get("proc")
    if proc is not None:
        try:
            os.killpg(proc.pid, 9)
        except Exception:
            pass
    return {"job_id": job_id, "state": "cancelled"}


@mcp.tool()
@threaded
def list_files(ctx: Context, folder: str = "") -> dict:
    """Files in the user's studio folder (with links)."""
    uid = current_user(ctx)
    ws = workspace(uid)
    base = safe_path(ws, folder or ".")
    files = []
    for p in sorted(base.rglob("*")):
        if p.is_file() and ".jobs" not in p.relative_to(ws).parts and len(files) < 500:
            files.append({"path": p.relative_to(ws).as_posix(), "bytes": p.stat().st_size, "url": file_url(ws, p)})
    return {"count": len(files), "files": files}


@mcp.tool()
@threaded
def import_file(url: str, ctx: Context, save_as: str = "") -> dict:
    """Download a file from a link (e.g. an image/video/audio made earlier) into the studio folder."""
    uid = current_user(ctx)
    ws = workspace(uid)
    if not url.startswith(("http://", "https://")):
        raise ValueError("url must be http(s)")
    name = save_as or ("imports/" + (unquote(url.split("?")[0].rstrip("/").split("/")[-1]) or "file"))
    dest = safe_path(ws, name)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with requests.get(url, stream=True, timeout=120) as r:
        r.raise_for_status()
        size = 0
        with open(dest, "wb") as f:
            for chunk in r.iter_content(1 << 16):
                size += len(chunk)
                if size > MAX_IMPORT_MB << 20:
                    f.close()
                    dest.unlink(missing_ok=True)
                    raise ValueError(f"file is larger than {MAX_IMPORT_MB} MB")
                f.write(chunk)
    return {"path": dest.relative_to(ws).as_posix(), "bytes": size, "url": file_url(ws, dest)}


@mcp.tool()
@threaded
def write_file(path: str, text: str, ctx: Context) -> dict:
    """Write a text file (script, edit decisions JSON, subtitles, props) into the studio folder."""
    uid = current_user(ctx)
    ws = workspace(uid)
    p = safe_path(ws, path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")
    return {"path": p.relative_to(ws).as_posix(), "url": file_url(ws, p)}


@mcp.tool()
@threaded
def read_file(path: str, ctx: Context, offset: int = 0, limit: int = 20000) -> dict:
    """Read a text file from the studio folder."""
    uid = current_user(ctx)
    ws = workspace(uid)
    p = safe_path(ws, path, must_exist=True)
    text = p.read_text(encoding="utf-8", errors="ignore")
    out = {"path": path, "size": len(text), "text": text[offset: offset + min(limit, 40000)]}
    if offset + limit < len(text):
        out["next_offset"] = offset + limit
    return out


@mcp.tool()
@threaded
def studio_spend(ctx: Context) -> dict:
    """Money this user's studio jobs have spent (USD): today and in total."""
    uid = current_user(ctx)
    led = _ledger()
    return {"today_usd": round(spend_today(uid), 4), "total_usd": round(led["total"].get(uid, 0), 4),
            "daily_limit_usd": DAILY_USD or None,
            "used_today": {k: f"{count_today(uid, k)}/{v}" for k, v in DAILY_LIMITS.items() if v}}


# ---------------------------------------------------------------- HTTP app


async def serve_file(request: Request) -> Response:
    uh = request.path_params["user"]
    rel = request.path_params["path"]
    if not re.fullmatch(r"[0-9a-f]{24}", uh):
        return PlainTextResponse("not found", 404)
    ws = (DATA_DIR / "users" / uh).resolve()
    p = (ws / unquote(rel)).resolve()
    if ws not in p.parents or not p.is_file() or ".jobs" in p.relative_to(ws).parts:
        return PlainTextResponse("not found", 404)
    return FileResponse(p, media_type=mimetypes.guess_type(p.name)[0] or "application/octet-stream")


async def health(request: Request) -> Response:
    remotion = (COMPOSER / "node_modules" / "remotion").exists() and shutil.which("npx") is not None
    return JSONResponse({"ok": True, "openmontage": OM_DIR.exists(), "remotion": remotion})


class ApiKey(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        if request.url.path.startswith("/mcp"):
            # only POST is used (stateless). Other methods get 405 without an auth challenge, so clients
            # probing the URL do not mistake this server for an OAuth-protected one.
            if request.method != "POST":
                return PlainTextResponse("Method Not Allowed", 405, headers={"Allow": "POST"})
            got = request.headers.get("x-api-key", "")
            if not SECRET or not hmac.compare_digest(got.encode(), SECRET.encode()):
                return JSONResponse({"error": "unauthorized"}, 401)
        return await call_next(request)


def build_app():
    app = mcp.streamable_http_app()
    app.router.routes.append(Route("/files/{user}/{path:path}", serve_file, methods=["GET", "HEAD"]))
    app.router.routes.append(Route("/health", health))
    app.add_middleware(ApiKey)
    return app


if __name__ == "__main__":
    if not SECRET:
        sys.exit("MCP_SHARED_SECRET is required")
    threading.Thread(target=registry, daemon=True).start()  # warm the tool list
    threading.Thread(target=sync_loop, daemon=True).start()
    uvicorn.run(build_app(), host="0.0.0.0", port=PORT, log_level="warning")
