"""Serves the openrouter-media tools (publishing, transcripts, clips, thumbnails, ...) through studio,
so LibreChat agents talk to ONE MCP server. openrouter-media keeps running as an internal backend.

Studio file links given to those tools are imported into openrouter-media automatically first.
"""

from __future__ import annotations

import re
import time
from typing import Any

from mcp import ClientSession
from mcp import types
from mcp.client.streamable_http import streamablehttp_client
from mcp.server.fastmcp import FastMCP

IMPORT_RE = re.compile(r"Use this exact link in other tools: (\S+)")


class MediaProxy:
    def __init__(self, url: str, secret: str, studio_prefixes: list[str], exclude: set[str]):
        self.url, self.secret = url, secret
        self.prefixes = [p for p in studio_prefixes if p]
        self.exclude = exclude
        self._tools: list[types.Tool] = []
        self._at = 0.0

    def _headers(self, user_id: str | None) -> dict[str, str]:
        h = {"X-API-Key": self.secret}
        if user_id:
            h["X-User-ID"] = user_id
        return h

    async def tools(self) -> list[types.Tool]:
        if not self.url:
            return []
        if self._tools and time.time() - self._at < 300:
            return self._tools
        try:
            async with streamablehttp_client(self.url, headers=self._headers(None), timeout=15) as (rd, wr, _):
                async with ClientSession(rd, wr) as s:
                    await s.initialize()
                    listed = (await s.list_tools()).tools
            self._tools = [t for t in listed if t.name not in self.exclude]
            self._at = time.time()
        except Exception as err:  # noqa: BLE001  keep the last good list
            print(f"[studio] media tools unavailable: {err}", flush=True)
        return self._tools

    def names(self) -> set[str]:
        return {t.name for t in self._tools}

    def _studio_links(self, value: Any, found: list[str]) -> None:
        if isinstance(value, dict):
            for v in value.values():
                self._studio_links(v, found)
        elif isinstance(value, list):
            for v in value:
                self._studio_links(v, found)
        elif isinstance(value, str) and any(value.startswith(p) for p in self.prefixes):
            found.append(value)

    @staticmethod
    def _replace(value: Any, mapping: dict[str, str]) -> Any:
        if isinstance(value, dict):
            return {k: MediaProxy._replace(v, mapping) for k, v in value.items()}
        if isinstance(value, list):
            return [MediaProxy._replace(v, mapping) for v in value]
        if isinstance(value, str) and value in mapping:
            return mapping[value]
        return value

    async def call(self, name: str, arguments: dict, user_id: str) -> types.CallToolResult:
        try:
            async with streamablehttp_client(self.url, headers=self._headers(user_id), timeout=30,
                                             sse_read_timeout=600) as (rd, wr, _):
                async with ClientSession(rd, wr) as s:
                    await s.initialize()
                    links: list[str] = []
                    if name != "import_media":
                        self._studio_links(arguments, links)
                    mapping: dict[str, str] = {}
                    for link in dict.fromkeys(links):
                        r = await s.call_tool("import_media", {"url": link})
                        txt = " ".join(c.text for c in r.content if getattr(c, "type", "") == "text")
                        m = IMPORT_RE.search(txt)
                        if r.isError or not m:
                            return types.CallToolResult(isError=True, content=[types.TextContent(
                                type="text", text=f"Could not prepare {link} for {name}: {txt[:300]}")])
                        mapping[link] = m.group(1)
                    return await s.call_tool(name, self._replace(arguments, mapping))
        except Exception as err:  # noqa: BLE001
            return types.CallToolResult(isError=True, content=[types.TextContent(
                type="text", text=f"{name} is temporarily unavailable ({type(err).__name__}). Try again in a minute.")])


class StudioMCP(FastMCP):
    """FastMCP whose tool list also contains the proxied openrouter-media tools."""

    proxy: MediaProxy | None = None
    user_of = None  # function(ctx) -> user id

    async def list_tools(self) -> list[types.Tool]:
        own = await super().list_tools()
        if self.proxy is None:
            return own
        mine = {t.name for t in own}
        return own + [t for t in await self.proxy.tools() if t.name not in mine]

    async def call_tool(self, name: str, arguments: dict[str, Any]):
        if self.proxy is not None and self._tool_manager.get_tool(name) is None:
            if name not in self.proxy.names():
                await self.proxy.tools()
            if name in self.proxy.names():
                try:
                    uid = self.user_of(self.get_context())
                except ValueError as err:
                    return types.CallToolResult(isError=True, content=[types.TextContent(type="text", text=str(err))])
                return await self.proxy.call(name, arguments or {}, uid)
        return await super().call_tool(name, arguments)
