"""Text to speech through OpenRouter (ElevenLabs and other speech models). Any voice speaks any language."""

from __future__ import annotations

import os
import time
from typing import Any

from tools.base_tool import ToolResult, ToolTier

from . import _client
from ._base import OpenRouterTool

DEFAULT = ["elevenlabs/eleven-v4-turbo"]


def _voices(model: str) -> list[str]:
    try:
        for m in _client.get("/models?output_modalities=speech").json().get("data", []):
            if m.get("id") == model:
                return [str(v) for v in (m.get("supported_voices") or [])]
    except Exception:
        pass
    return []


class OpenRouterTTS(OpenRouterTool):
    name = "openrouter_tts"
    tier = ToolTier.VOICE
    capability = "tts"
    capabilities = ["text_to_speech", "voice_selection", "multilingual"]
    supports = {"multilingual": True, "voice_cloning": False, "offline": False, "native_audio": True}
    best_for = ["narration in any language (Azerbaijani, Turkish, English...)", "character lines"]
    input_schema = {
        "type": "object",
        "required": ["text"],
        "properties": {
            "text": {"type": "string"},
            "output_path": {"type": "string"},
            "voice": {"type": "string", "description": "Voice id/name; leave out for the default voice"},
            "instructions": {"type": "string", "description": "Tone guidance (only some models)"},
            "model": {"type": "string", "description": "Leave out: the server picks an enabled model"},
        },
    }
    side_effects = ["writes audio file to output_path", "calls OpenRouter API"]

    def estimate_cost(self, inputs: dict[str, Any]) -> float:
        return round(len(inputs.get("text", "")) / 1000 * float(os.environ.get("ESTIMATE_TTS_USD_PER_1K_CHARS", "0.03")), 4)

    def execute(self, inputs: dict[str, Any]) -> ToolResult:
        start = time.time()
        model, note = _client.pick("tts", inputs.get("model"), DEFAULT)
        body: dict[str, Any] = {"model": model, "input": inputs["text"], "response_format": "mp3"}
        voice = inputs.get("voice") or os.environ.get("DEFAULT_TTS_VOICE") or None
        if voice:
            body["voice"] = voice
        if inputs.get("instructions"):
            body["instructions"] = inputs["instructions"]
        res = None
        for _ in range(3):
            try:
                res = _client.post("/audio/speech", body)
                break
            except _client.OpenRouterError as err:
                msg = str(err).lower()
                if err.status != 400:
                    return ToolResult(success=False, error=f"OpenRouter speech failed: {err}")
                if "instructions" in body and "instructions" in msg:
                    body.pop("instructions")
                    continue
                if "voice" in msg:
                    vs = [v for v in _voices(model) if v != body.get("voice")]
                    if not vs:
                        return ToolResult(success=False, error=f"OpenRouter speech failed: {err}")
                    want = [x.lower() for x in ("george", "rachel", "adam")]
                    body["voice"] = next((v for v in vs if v.lower() in want), vs[0])
                    note = f"voice {body['voice']} was used"
                    continue
                return ToolResult(success=False, error=f"OpenRouter speech failed: {err}")
        if res is None:
            return ToolResult(success=False, error="OpenRouter speech failed")
        out = inputs.get("output_path") or f"speech_{int(time.time())}.mp3"
        path = _client.write(out, res.content, out)
        return ToolResult(
            success=True,
            data={"output": path, "model": model, "voice": body.get("voice"), "note": note},
            artifacts=[path],
            cost_usd=self.estimate_cost(inputs),
            duration_seconds=round(time.time() - start, 2),
            model=model,
        )
