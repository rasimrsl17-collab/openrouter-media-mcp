"""Music generation through OpenRouter (Lyria and other audio-output models)."""

from __future__ import annotations

import base64
import json
import os
import time
from typing import Any

from tools.base_tool import ToolResult, ToolTier

from . import _client
from ._base import OpenRouterTool

DEFAULT = ["google/lyria-3-clip-preview"]


class OpenRouterMusic(OpenRouterTool):
    name = "openrouter_music"
    tier = ToolTier.GENERATE
    capability = "music_generation"
    capabilities = ["text_to_music", "instrumental"]
    supports = {"vocals": True, "offline": False}
    best_for = ["background score for a video (about 30 s clips)"]
    input_schema = {
        "type": "object",
        "required": ["prompt"],
        "properties": {
            "prompt": {"type": "string", "description": "Genre, mood, instruments, tempo; say 'instrumental, no vocals' for a score"},
            "output_path": {"type": "string"},
            "model": {"type": "string", "description": "Leave out: the server picks an enabled model"},
        },
    }
    side_effects = ["writes audio file to output_path", "calls OpenRouter API"]

    def estimate_cost(self, inputs: dict[str, Any]) -> float:
        return float(os.environ.get("ESTIMATE_MUSIC_USD", "0.08"))

    def execute(self, inputs: dict[str, Any]) -> ToolResult:
        start = time.time()
        model, note = _client.pick("music", inputs.get("model"), DEFAULT)
        body = {
            "model": model,
            "messages": [{"role": "user", "content": inputs["prompt"]}],
            "modalities": ["text", "audio"],
            "audio": {"format": "mp3"},
            "stream": True,
            "usage": {"include": True},
        }
        try:
            res = _client.post("/chat/completions", body, timeout=300, stream=True)
        except _client.OpenRouterError as err:
            return ToolResult(success=False, error=f"OpenRouter music failed: {err}")
        parts: list[str] = []
        cost = None
        for raw in res.iter_lines():
            line = raw.decode("utf-8", "ignore").strip() if raw else ""
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if not data or data == "[DONE]":
                continue
            try:
                obj = json.loads(data)
            except ValueError:
                continue
            ch = (obj.get("choices") or [{}])[0]
            a = (ch.get("delta") or {}).get("audio") or (ch.get("message") or {}).get("audio") or {}
            if a.get("data"):
                parts.append(a["data"])
            c = (obj.get("usage") or {}).get("cost")
            if isinstance(c, (int, float)):
                cost = c
        b64 = "".join(p.strip() for p in parts)
        if not b64:
            return ToolResult(success=False, error="OpenRouter returned no audio")
        audio = base64.b64decode(b64 + "=" * (-len(b64) % 4))
        out = inputs.get("output_path") or f"music_{int(time.time())}.mp3"
        path = _client.write(out, audio, out)
        return ToolResult(
            success=True,
            data={"output": path, "model": model, "note": note},
            artifacts=[path],
            cost_usd=float(cost) if cost else self.estimate_cost(inputs),
            duration_seconds=round(time.time() - start, 2),
            model=model,
        )
