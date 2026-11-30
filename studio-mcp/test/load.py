"""5 users at once: plan, AI pictures (api lane), one Remotion render each (heavy lane, max 2 at a time)."""

import asyncio
import json
import os
import sys
import time

from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

URL = os.environ.get("STUDIO_URL", "http://127.0.0.1:3611/mcp")
max_heavy_seen = 0


async def call(s, name, args):
    r = await s.call_tool(name, args)
    return json.loads(r.content[0].text)


async def user(n):
    hdr = {"X-API-Key": "testsecret", "X-User-ID": f"load-user-{n}"}
    async with streamablehttp_client(URL, headers=hdr, timeout=60, sse_read_timeout=600) as (rd, wr, _):
        async with ClientSession(rd, wr) as s:
            await s.initialize()
            plan = await call(s, "plan_video", {"shots": [
                {"id": "a", "seconds": 3, "method": "text", "content": "title"},
                {"id": "b", "seconds": 5, "method": "ai_video", "content": "girl walks"},
                {"id": "c", "seconds": 5, "method": "ai_video", "content": "rain"},
                {"id": "d", "seconds": 5, "method": "ai_video", "content": "car"},
                {"id": "e", "seconds": 5, "method": "ai_video", "content": "bird"},
                {"id": "f", "seconds": 4, "method": "still", "content": "shop"}]})
            assert plan["ai_clips"] == 3 and any("e:" in x for x in plan["notes"]), plan
            jobs = []
            for k in range(2):
                d = await call(s, "run_tool", {"name": "openrouter_image", "wait_seconds": 1,
                                              "inputs": {"prompt": f"pic {k}", "output_path": f"p{k}.png"}})
                jobs.append(d)
            r = await call(s, "remotion_render", {"composition": "HeroTitle", "props": {"title": f"User {n}"},
                                                 "output_path": f"r{n}.mp4", "wait_seconds": 1})
            second = await call(s, "remotion_render", {"composition": "HeroTitle", "props": {"title": "x"},
                                                      "output_path": "x.mp4", "wait_seconds": 1})
            assert second.get("success") is False and "render" in second["error"], second
            saw_queue = r.get("state") == "queued"
            while r.get("state") in ("queued", "running"):
                saw_queue |= r.get("state") == "queued"
                r = await call(s, "job_status", {"job_id": r["job_id"], "wait_seconds": 5})
            for j in jobs:
                while j.get("state") in ("queued", "running"):
                    j = await call(s, "job_status", {"job_id": j["job_id"], "wait_seconds": 5})
                assert j["state"] == "done", j
            assert r["state"] == "done", r
            sp = await call(s, "studio_spend", {})
            return n, saw_queue, sp["used_today"]


async def watch(stop):
    global max_heavy_seen
    hdr = {"X-API-Key": "testsecret", "X-User-ID": "watcher"}
    async with streamablehttp_client(URL, headers=hdr) as (rd, wr, _):
        async with ClientSession(rd, wr) as s:
            await s.initialize()
            while not stop.is_set():
                d = await call(s, "studio_load", {})
                max_heavy_seen = max(max_heavy_seen, d["queues"]["heavy"]["running"])
                await asyncio.sleep(1)


async def main():
    t0 = time.time()
    stop = asyncio.Event()
    w = asyncio.create_task(watch(stop))
    res = await asyncio.gather(*(user(n) for n in range(5)))
    stop.set()
    await w
    for r in res:
        print("user", r)
    print("max heavy running at once:", max_heavy_seen, "| queued seen:", sum(1 for r in res if r[1]))
    assert max_heavy_seen <= 2
    assert any(r[1] for r in res), "nobody waited in the queue"
    print(f"LOAD TEST PASSED in {time.time() - t0:.0f}s")


asyncio.run(main())
