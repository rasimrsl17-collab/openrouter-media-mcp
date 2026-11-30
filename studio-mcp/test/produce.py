"""make_video end to end (mock OpenRouter): plan -> make_video -> job_status -> real mp4 with sound."""

import asyncio
import json
import os
import subprocess
import sys
import tempfile
import urllib.request

from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

URL = os.environ.get("STUDIO_URL", "http://127.0.0.1:3611/mcp")
HDR = {"X-API-Key": "testsecret", "X-User-ID": "user-1"}


async def call(s, name, args):
    r = await s.call_tool(name, args)
    return json.loads(r.content[0].text)


async def main():
    async with streamablehttp_client(URL, headers=HDR, timeout=60, sse_read_timeout=900) as (rd, wr, _):
        async with ClientSession(rd, wr) as s:
            await s.initialize()
            plan = await call(s, "plan_video", {"title": "Test story", "aspect_ratio": "9:16", "shots": [
                {"id": "t", "seconds": 2, "method": "text", "content": "Başlıq", "on_screen_text": "Qala"},
                {"id": "a", "seconds": 3, "method": "still", "content": "old fortress at dawn",
                 "narration": "STORYLINE one: the fortress wakes up."},
                {"id": "b", "seconds": 4, "method": "ai_video", "content": "flag waving", "motion": "flag waves",
                 "narration": "STORYLINE two: the flag rises."},
                {"id": "c", "seconds": 3, "method": "still", "content": "people cheering"}]})
            assert "make_video" in plan["next"], plan
            d = await call(s, "make_video", {"plan_file": plan["plan_file"], "style": "cinematic",
                                             "character": "a young soldier", "wait_seconds": 30})
            stages = set()
            while d.get("state") in ("queued", "running"):
                stages.add(d.get("stage"))
                assert "Do not answer" in d["next"]
                d = await call(s, "job_status", {"job_id": d["job_id"], "wait_seconds": 20})
            print("stages seen:", sorted(x for x in stages if x))
            print(json.dumps(d, ensure_ascii=False)[:1500])
            assert d["state"] == "done", d
            res = d["result"]
            f = tempfile.mktemp(suffix=".mp4")
            urllib.request.urlretrieve(res["video"], f)
            info = json.loads(subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", f],
                                             capture_output=True, text=True).stdout)
            kinds = {st["codec_type"] for st in info["streams"]}
            v = next(st for st in info["streams"] if st["codec_type"] == "video")
            print("duration", info["format"]["duration"], "streams", kinds, v["width"], "x", v["height"])
            assert "audio" in kinds and v["width"] == 1080 and v["height"] == 1920
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-ss", "4", "-i", f, "-frames:v", "1", "/tmp/prod_a.png"])
            subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-ss", "1", "-i", f, "-frames:v", "1", "/tmp/prod_t.png"])
            print("PRODUCE TEST PASSED")


asyncio.run(main())
