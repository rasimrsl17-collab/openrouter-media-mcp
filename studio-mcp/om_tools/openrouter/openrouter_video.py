"""Video generation through OpenRouter (text-to-video or image-to-video)."""

from __future__ import annotations

import os
import time
from typing import Any

from tools.base_tool import ExecutionMode, ToolResult, ToolTier

from . import _client
from ._base import OpenRouterTool

DEFAULT = ["google/veo-3.1-lite"]


class OpenRouterVideo(OpenRouterTool):
    name = "openrouter_video"
    tier = ToolTier.GENERATE
    capability = "video_generation"
    execution_mode = ExecutionMode.ASYNC
    capabilities = ["text_to_video", "image_to_video"]
    supports = {"first_frame": True, "audio": True, "offline": False}
    best_for = ["short motion clips 4-8 s", "animating a still picture (first_frame)"]
    not_good_for = ["clips longer than 8 s in one call"]
    input_schema = {
        "type": "object",
        "required": ["prompt"],
        "properties": {
            "prompt": {"type": "string"},
            "output_path": {"type": "string"},
            "duration": {"type": "integer", "default": 6, "description": "seconds (model limits apply, usually 4-8)"},
            "aspect_ratio": {"type": "string", "default": "9:16"},
            "resolution": {"type": "string", "default": "720p"},
            "first_frame": {"type": "string", "description": "Path or URL of a picture to start from"},
            "generate_audio": {"type": "boolean", "default": False},
            "model": {"type": "string", "description": "Leave out: the server picks an enabled model"},
        },
    }
    side_effects = ["writes video file to output_path", "calls OpenRouter API"]

    def estimate_cost(self, inputs: dict[str, Any]) -> float:
        return float(os.environ.get("ESTIMATE_VIDEO_USD_PER_SECOND", "0.05")) * int(inputs.get("duration") or 6)

    def estimate_runtime(self, inputs: dict[str, Any]) -> float:
        return 180.0

    def execute(self, inputs: dict[str, Any]) -> ToolResult:
        start = time.time()
        model, note = _client.pick("video", inputs.get("model"), DEFAULT)
        body: dict[str, Any] = {
            "model": model,
            "prompt": inputs["prompt"],
            "duration": int(inputs.get("duration") or 6),
            "aspect_ratio": inputs.get("aspect_ratio") or "9:16",
            "resolution": inputs.get("resolution") or "720p",
            "generate_audio": bool(inputs.get("generate_audio", False)),
        }
        if inputs.get("first_frame"):
            body["frame_images"] = [
                {"type": "image_url", "image_url": {"url": _client.data_url(inputs["first_frame"])}, "frame_type": "first_frame"}
            ]
        try:
            job = _client.post("/videos", body).json()
        except _client.OpenRouterError as err:
            return ToolResult(success=False, error=f"OpenRouter video failed: {err}")
        jid = job.get("id")
        deadline = time.time() + float(os.environ.get("VIDEO_MAX_WAIT_SECONDS", "900"))
        status = job
        while time.time() < deadline:
            _client.wait(5)
            try:
                status = _client.get(f"/videos/{jid}").json()
            except _client.OpenRouterError:
                continue
            if status.get("status") in ("completed", "failed", "cancelled", "error"):
                break
        if status.get("status") != "completed":
            return ToolResult(success=False, error=f"Video job {jid} ended as {status.get('status')}: {status.get('error')}")
        data = _client.get(f"/videos/{jid}/content?index=0", timeout=300).content
        out = inputs.get("output_path") or f"video_{int(time.time())}.mp4"
        path = _client.write(out, data, out)
        return ToolResult(
            success=True,
            data={"output": path, "model": model, "job_id": jid, "note": note},
            artifacts=[path],
            cost_usd=_client.cost_of(status, self.estimate_cost(inputs)),
            duration_seconds=round(time.time() - start, 2),
            model=model,
        )
