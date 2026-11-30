"""Shared OpenRouter HTTP client and model choice for the openrouter_* tools."""

from __future__ import annotations

import base64
import json
import mimetypes
import os
import time
from pathlib import Path
from typing import Any

import requests

BASE = os.environ.get("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1").rstrip("/")


def key() -> str:
    return os.environ.get("OPENROUTER_API_KEY", "").strip()


def headers(json_body: bool = True) -> dict[str, str]:
    h = {
        "Authorization": f"Bearer {key()}",
        "HTTP-Referer": os.environ.get("OPENROUTER_REFERER", "https://velorafy.com"),
        "X-Title": "Velorafy Studio",
    }
    if json_body:
        h["Content-Type"] = "application/json"
    return h


class OpenRouterError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(f"HTTP {status}: {message}")
        self.status = status


def _error(res: requests.Response) -> OpenRouterError:
    try:
        j = res.json()
        msg = (j.get("error") or {}).get("message") or json.dumps(j)[:400]
    except Exception:
        msg = res.text[:400]
    return OpenRouterError(res.status_code, msg)


def post(path: str, body: dict[str, Any], timeout: int = 240, stream: bool = False) -> requests.Response:
    res = requests.post(f"{BASE}{path}", headers=headers(), data=json.dumps(body), timeout=timeout, stream=stream)
    if res.status_code >= 400:
        raise _error(res)
    return res


def get(path: str, timeout: int = 60) -> requests.Response:
    res = requests.get(f"{BASE}{path}", headers=headers(False), timeout=timeout)
    if res.status_code >= 400:
        raise _error(res)
    return res


def allowed(kind: str, default: list[str]) -> list[str]:
    """Models enabled on this server (STUDIO_<KIND>_MODELS, comma separated)."""
    raw = os.environ.get(f"STUDIO_{kind.upper()}_MODELS", "") or os.environ.get(f"ALLOWED_{kind.upper()}_MODELS", "")
    models = [m.strip() for m in raw.split(",") if m.strip()]
    return models or default


def pick(kind: str, requested: str | None, default: list[str]) -> tuple[str, str]:
    """An enabled model: the requested one, the closest enabled one, or the default. Never an unknown model."""
    models = allowed(kind, default)
    if not requested:
        return models[0], ""
    if requested in models:
        return requested, ""
    words = [w for w in requested.lower().replace("/", " ").replace("-", " ").replace(".", " ").split() if len(w) >= 3]
    best = max(models, key=lambda m: sum(w in m.lower() for w in words))
    chosen = best if any(w in best.lower() for w in words) else models[0]
    return chosen, f'model "{requested}" is not enabled here, so {chosen} was used'


def data_url(path_or_url: str) -> str:
    """A local file as a data: URL (http(s) links pass through)."""
    if path_or_url.startswith(("http://", "https://", "data:")):
        return path_or_url
    p = Path(path_or_url)
    mime = mimetypes.guess_type(p.name)[0] or "image/png"
    if mime == "image/webp":
        # video models accept only PNG/JPEG frames
        from PIL import Image
        import io

        buf = io.BytesIO()
        Image.open(p).convert("RGB").save(buf, "PNG")
        return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()
    return f"data:{mime};base64," + base64.b64encode(p.read_bytes()).decode()


def write(path: str | None, data: bytes, default_name: str) -> str:
    out = Path(path or default_name)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)
    return str(out)


def cost_of(j: dict[str, Any] | None, fallback: float) -> float:
    try:
        c = (j or {}).get("usage", {}).get("cost")
        return float(c) if isinstance(c, (int, float)) and c > 0 else fallback
    except Exception:
        return fallback


def wait(seconds: float) -> None:
    time.sleep(seconds)
