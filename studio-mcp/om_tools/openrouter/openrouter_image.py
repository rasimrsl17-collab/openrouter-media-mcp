"""Image generation through OpenRouter (any image model enabled on the server)."""

from __future__ import annotations

import base64
import os
import time
from typing import Any

import requests

from tools.base_tool import ToolResult, ToolTier

from . import _client
from ._base import OpenRouterTool

DEFAULT = ["bytedance-seed/seedream-5-0-flash"]


class OpenRouterImage(OpenRouterTool):
    name = "openrouter_image"
    tier = ToolTier.GENERATE
    capability = "image_generation"
    capabilities = ["text_to_image", "image_to_image", "reference_images", "character_consistency"]
    supports = {"reference_images": True, "aspect_ratio": True, "offline": False}
    best_for = ["scene stills, backgrounds, characters (with reference_images for consistency)", "thumbnails"]
    not_good_for = ["readable long text inside images"]
    input_schema = {
        "type": "object",
        "required": ["prompt"],
        "properties": {
            "prompt": {"type": "string"},
            "output_path": {"type": "string", "description": "Where to save the image (png/jpg/webp)"},
            "aspect_ratio": {"type": "string", "default": "9:16", "description": "e.g. 9:16, 16:9, 1:1, 4:5"},
            "resolution": {"type": "string", "description": "e.g. 1K or 2K (only some models)"},
            "reference_images": {
                "type": "array",
                "items": {"type": "string"},
                "description": "Paths or URLs of pictures to keep the same character/style",
            },
            "model": {"type": "string", "description": "Leave out: the server picks an enabled model"},
        },
    }
    side_effects = ["writes image file to output_path", "calls OpenRouter API"]

    def estimate_cost(self, inputs: dict[str, Any]) -> float:
        return float(os.environ.get("ESTIMATE_IMAGE_USD", "0.08"))

    def execute(self, inputs: dict[str, Any]) -> ToolResult:
        start = time.time()
        model, note = _client.pick("image", inputs.get("model"), DEFAULT)
        body: dict[str, Any] = {"prompt": inputs["prompt"], "n": 1, "response_format": "b64_json"}
        if inputs.get("aspect_ratio"):
            body["aspect_ratio"] = inputs["aspect_ratio"]
        if inputs.get("resolution"):
            body["resolution"] = inputs["resolution"]
        refs = inputs.get("reference_images") or []
        if refs:
            body["input_references"] = [{"type": "image_url", "image_url": {"url": _client.data_url(r)}} for r in refs[:4]]
        # with references: if a model refuses them, try the other enabled models, then text only
        order = [model] + [m for m in _client.allowed("image", DEFAULT) if m != model] if refs else [model]
        j = None
        last = None
        for m in order:
            try:
                j = _client.post("/images", {**body, "model": m}).json()
                if m != model:
                    note = (note + "; " if note else "") + f"{m} was used because it accepts reference pictures"
                model = m
                break
            except _client.OpenRouterError as err:
                last = err
                if err.status != 400:
                    break
        if j is None and refs and isinstance(last, _client.OpenRouterError) and last.status == 400:
            plain = {k: v for k, v in body.items() if k != "input_references"}
            try:
                j = _client.post("/images", {**plain, "model": model}).json()
                note = (note + "; " if note else "") + "no enabled model accepted the reference pictures: drawn from the prompt only"
            except _client.OpenRouterError as err:
                last = err
        if j is None:
            return ToolResult(success=False, error=f"OpenRouter image failed: {last}")
        item = (j.get("data") or [{}])[0]
        if item.get("b64_json"):
            data = base64.b64decode(item["b64_json"])
        elif item.get("url"):
            data = requests.get(item["url"], timeout=120).content
        else:
            return ToolResult(success=False, error="OpenRouter returned no image")
        mt = item.get("media_type") or "image/png"
        ext = {"image/jpeg": "jpg", "image/webp": "webp"}.get(mt, "png")
        out = inputs.get("output_path") or f"image_{int(time.time())}.{ext}"
        path = _client.write(out, data, out)
        return ToolResult(
            success=True,
            data={"output": path, "model": model, "note": note},
            artifacts=[path],
            cost_usd=_client.cost_of(j, self.estimate_cost(inputs)),
            duration_seconds=round(time.time() - start, 2),
            model=model,
        )
