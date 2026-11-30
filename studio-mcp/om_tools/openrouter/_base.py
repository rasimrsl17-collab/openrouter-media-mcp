"""Common BaseTool settings for the OpenRouter providers."""

from __future__ import annotations

from tools.base_tool import BaseTool, Determinism, ExecutionMode, ResourceProfile, RetryPolicy, ToolRuntime, ToolStability, ToolStatus

from . import _client


class OpenRouterTool(BaseTool):
    provider = "openrouter"
    stability = ToolStability.BETA
    execution_mode = ExecutionMode.SYNC
    determinism = Determinism.STOCHASTIC
    runtime = ToolRuntime.API
    dependencies = ["env:OPENROUTER_API_KEY"]
    install_instructions = "Set OPENROUTER_API_KEY (the studio MCP server does this)."
    resource_profile = ResourceProfile(cpu_cores=1, ram_mb=256, vram_mb=0, disk_mb=200, network_required=True)
    retry_policy = RetryPolicy(max_retries=1, retryable_errors=["rate_limit", "timeout"])

    def get_status(self) -> ToolStatus:
        return ToolStatus.AVAILABLE if _client.key() else ToolStatus.UNAVAILABLE
