"""End-to-end check of the studio MCP: docs, tools, OpenRouter image (mock), free tool, Remotion render."""

import asyncio
import json
import os
import sys
import urllib.request

from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

URL = os.environ.get("STUDIO_URL", "http://127.0.0.1:3611/mcp")
HDR = {"X-API-Key": "testsecret", "X-User-ID": "user-1"}
ok = 0


def check(cond, msg):
    global ok
    if not cond:
        print("FAIL:", msg)
        sys.exit(1)
    ok += 1
    print("ok -", msg)


async def call(s, name, args):
    r = await s.call_tool(name, args)
    txt = r.content[0].text if r.content else "{}"
    try:
        return json.loads(txt), r.isError
    except ValueError:
        return {"raw": txt}, r.isError


async def main():
    async with streamablehttp_client(URL, headers=HDR) as (rd, wr, _):
        async with ClientSession(rd, wr) as s:
            await s.initialize()
            names = [t.name for t in (await s.list_tools()).tools]
            check({"read_doc", "run_tool", "remotion_render", "job_status"} <= set(names), f"tools listed ({len(names)})")
            d, _ = await call(s, "read_doc", {"path": "AGENT_GUIDE.md", "limit": 2000})
            check(d.get("size", 0) > 1000, "AGENT_GUIDE readable")
            d, _ = await call(s, "list_docs", {"folder": "pipeline_defs"})
            check(len(d.get("items", [])) > 3, "pipelines listed")
            d, err = await call(s, "read_doc", {"path": "../etc/passwd"})
            check(err, "doc path escape refused")
            d, _ = await call(s, "list_tools", {"capability": "image_generation"})
            check(any(t["name"] == "openrouter_image" for t in d["tools"]), "openrouter_image available")
            d, _ = await call(s, "run_tool", {"name": "openrouter_image",
                                             "inputs": {"prompt": "a red fox in snow", "output_path": "scenes/fox.png"}})
            res = d.get("result", {})
            check(d["state"] == "done" and res.get("success"), f"image generated: {json.dumps(d)[:300]}")
            link = res["data"]["output"]
            check(link.startswith("http") and "/files/" in link, "image returned as link")
            body = urllib.request.urlopen(link).read()
            check(len(body) > 100, "image link serves the file")
            d, err = await call(s, "run_tool", {"name": "frame_sampler",
                                               "inputs": {"input_path": "/etc/passwd", "output_dir": "x"}})
            check(err or not d.get("result", {}).get("success", False), "outside path refused")
            d, _ = await call(s, "write_file", {"path": "notes/plan.md", "text": "hello"})
            check(d["path"] == "notes/plan.md", "write_file")
            d, _ = await call(s, "list_files", {})
            check(d["count"] >= 2, "list_files")
            d, _ = await call(s, "remotion_compositions", {})
            check("HeroTitle" in d["compositions"], "remotion compositions")
            if os.environ.get("SKIP_REMOTION") != "1":
                d, _ = await call(s, "remotion_render", {"composition": "HeroTitle",
                                                       "props": {"title": "Studio test", "subtitle": "OpenMontage"},
                                                       "output_path": "renders/hero.mp4", "wait_seconds": 240})
                while d.get("state") in ("queued", "running"):
                    d, _ = await call(s, "job_status", {"job_id": d["job_id"]})
                check(d["state"] == "done", f"remotion render: {json.dumps(d)[:1500]}")
                print("   video:", d["result"]["output"])
            d, _ = await call(s, "studio_spend", {})
            check(abs(d["total_usd"] - 0.06) < 1e-6, f"spend recorded with markup 1.5 {d}")
            info = {}
            for _ in range(30):
                info = json.loads(urllib.request.urlopen(urllib.request.Request(
                    "http://127.0.0.1:4778/customer/info?end_user_id=user-1",
                    headers={"Authorization": "Bearer cust-key"})).read())
                if abs(info["litellm_budget_table"]["max_budget"] - 9.94) < 1e-6:
                    break
                await asyncio.sleep(0.2)
            check(abs(info["litellm_budget_table"]["max_budget"] - 9.94) < 1e-6, f"LiteLLM max_budget lowered: {info}")
    async with streamablehttp_client(URL, headers={**HDR, "X-User-ID": "user-free"}) as (rd, wr, _):
        async with ClientSession(rd, wr) as s:
            await s.initialize()
            d, _ = await call(s, "run_tool", {"name": "openrouter_image", "inputs": {"prompt": "x"}})
            check(d.get("success") is False and "free plan" in d["error"], f"free plan refused: {d}")
    print(f"ALL {ok} CHECKS PASSED")


asyncio.run(main())
