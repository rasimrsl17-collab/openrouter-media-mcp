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
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote

import requests
import uvicorn
from mcp.server.fastmcp import Context, FastMCP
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
MAX_PARALLEL = int(os.environ.get("STUDIO_MAX_PARALLEL", "2"))
MAX_PER_USER = int(os.environ.get("STUDIO_MAX_JOBS_PER_USER", "2"))
DAILY_USD = float(os.environ.get("STUDIO_MAX_USD_PER_DAY", "0") or 0)
LITELLM_URL = os.environ.get("LITELLM_URL", "").rstrip("/")
LITELLM_KEY = os.environ.get("LITELLM_CUSTOMER_KEY", "")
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
    with _ledger_lock:
        led = _ledger()
        day = time.strftime("%Y-%m-%d")
        led["total"][user_id] = round(led["total"].get(user_id, 0) + usd, 6)
        led["days"].setdefault(day, {})[user_id] = round(led["days"].get(day, {}).get(user_id, 0) + usd, 6)
        for d in list(led["days"]):
            if d < time.strftime("%Y-%m-%d", time.gmtime(time.time() - 40 * 86400)):
                del led["days"][d]
        LEDGER.write_text(json.dumps(led))


def spend_today(user_id: str) -> float:
    return _ledger()["days"].get(time.strftime("%Y-%m-%d"), {}).get(user_id, 0.0)


def check_credit(user_id: str, estimate: float) -> str | None:
    """None if the user may spend `estimate` USD; otherwise the reason."""
    if estimate <= 0:
        return None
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
            left = float(budget) - float(j.get("spend") or 0) - _ledger()["total"].get(user_id, 0)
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
_slots = threading.Semaphore(MAX_PARALLEL)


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


def _active(user_id: str) -> int:
    with _jobs_lock:
        return sum(1 for j in _jobs.values() if j["user"] == user_id and j["state"] in ("queued", "running"))


def start_job(user_id: str, kind: str, label: str, cmd: list[str], cwd: Path, env: dict, result_file: Path | None,
              estimate: float, finish=None) -> dict:
    if _active(user_id) >= MAX_PER_USER:
        raise ValueError(f"you already have {MAX_PER_USER} studio jobs running; wait for one (job_status) or cancel_job")
    ws = workspace(user_id)
    jid = uuid.uuid4().hex[:12]
    job = {"id": jid, "user": user_id, "ws": str(ws), "kind": kind, "label": label, "state": "queued",
           "created": time.time(), "estimate_usd": estimate, "result": None, "log": ""}
    with _jobs_lock:
        _jobs[jid] = job
    _save_job(job)

    def run():
        with _slots:
            if job["state"] == "cancelled":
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
                        code = proc.wait(timeout=MAX_JOB_SECONDS)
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
    if job["state"] in ("queued", "running"):
        v["elapsed_seconds"] = int(time.time() - job.get("started", job["created"]))
        v["next"] = f"Still working. Call job_status with job_id {job['id']} (it waits up to {WAIT_SECONDS}s)."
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
How to work:
1. read_doc("AGENT_GUIDE.md") once, then pick a pipeline: list_docs("pipeline_defs") and read_doc the one that fits.
   Each stage of a pipeline names skills: read_doc("skills/...") before doing that stage.
2. Generate media with run_tool: openrouter_image, openrouter_video, openrouter_tts, openrouter_music
   (these use the account's OpenRouter models; never name other providers). Free tools: video_compose, audio_mixer,
   subtitle_gen, color_grade, video_stitch, video_trimmer, frame_sampler, visual_qa, composition_validator, etc.
   list_tools shows everything; tool_info shows a tool's inputs.
3. Paths are relative to the user's studio folder (e.g. "scenes/s1.png"). Results come back with public links.
4. Final render: remotion_render (composition + props) or run_tool video_compose.
5. Long jobs return job_id: call job_status until state is done/failed. Show the final video link to the user.
"""

mcp = FastMCP("studio", instructions=INSTRUCTIONS, stateless_http=True, json_response=True,
              host="0.0.0.0", port=PORT, streamable_http_path="/mcp")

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

    job = start_job(uid, "tool", f"{name}", cmd, ws, tool_env(), result_file, estimate, finish)
    return wait_job(job, wait_seconds)


@mcp.tool()
def remotion_compositions() -> dict:
    """Remotion compositions in OpenMontage's composer (ids for remotion_render) and the scene-type doc to read."""
    root = (COMPOSER / "src" / "Root.tsx").read_text(encoding="utf-8", errors="ignore")
    ids = re.findall(r'<Composition\s+[^>]*?id="([^"]+)"', root, re.S) or re.findall(r'id="([^"]+)"', root)
    return {"compositions": ids, "docs": ["remotion-composer/SCENE_TYPES.md", "skills (search 'remotion')"],
            "props_example": "remotion-composer/titled_video_props.json"}


@mcp.tool()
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

    job = start_job(uid, "remotion", f"remotion {composition}", cmd, COMPOSER, tool_env(), None, 0.0, finish)
    return wait_job(job, wait_seconds)


@mcp.tool()
def job_status(job_id: str, ctx: Context, wait_seconds: int = 240) -> dict:
    """State of a studio job; waits up to wait_seconds for it to finish."""
    uid = current_user(ctx)
    job = _load_job(workspace(uid), job_id.strip())
    if job is None or job["user"] != uid:
        raise ValueError("no such job")
    return wait_job(job, wait_seconds) if job["state"] in ("queued", "running") else job_view(job)


@mcp.tool()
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
def write_file(path: str, text: str, ctx: Context) -> dict:
    """Write a text file (script, edit decisions JSON, subtitles, props) into the studio folder."""
    uid = current_user(ctx)
    ws = workspace(uid)
    p = safe_path(ws, path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")
    return {"path": p.relative_to(ws).as_posix(), "url": file_url(ws, p)}


@mcp.tool()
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
def studio_spend(ctx: Context) -> dict:
    """Money this user's studio jobs have spent (USD): today and in total."""
    uid = current_user(ctx)
    led = _ledger()
    return {"today_usd": round(spend_today(uid), 4), "total_usd": round(led["total"].get(uid, 0), 4),
            "daily_limit_usd": DAILY_USD or None}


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
    uvicorn.run(build_app(), host="0.0.0.0", port=PORT, log_level="warning")
