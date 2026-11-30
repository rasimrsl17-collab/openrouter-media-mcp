"""openrouter-media tools served through studio: listed once, studio links imported automatically."""

import asyncio
import json
import os
import sys

from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

URL = "http://127.0.0.1:3611/mcp"
HDR = {"X-API-Key": "testsecret", "X-User-ID": "user-1"}


async def main():
    async with streamablehttp_client(URL, headers=HDR) as (rd, wr, _):
        async with ClientSession(rd, wr) as s:
            await s.initialize()
            names = [t.name for t in (await s.list_tools()).tools]
            print(sorted(names))
            for n in ("social_publish", "social_list_accounts", "make_thumbnail", "cut_clips", "transcribe_video", "make_video"):
                assert n in names, n
            for n in ("generate_image", "import_media", "list_media_models", "make_story_video"):
                assert n not in names, n
            assert len(names) == len(set(names)), "duplicate names"
            r = await s.call_tool("social_list_accounts", {})
            txt = r.content[0].text
            assert not r.isError and "spc_yt_1" in txt, txt
            print("ok - social_list_accounts through studio")
            r = await s.call_tool("run_tool", {"name": "openrouter_image", "inputs": {"prompt": "bg", "output_path": "bg.png"}})
            link = json.loads(r.content[0].text)["result"]["data"]["output"]
            r = await s.call_tool("make_thumbnail", {"image_url": link, "text": "Salam *dünya*"})
            txt = " ".join(c.text for c in r.content if c.type == "text")
            assert not r.isError, txt
            print("ok - make_thumbnail with a studio link (auto-imported):", txt[:160])
            pub = {"caption": "Salam #test", "targets": [{"account_id": "spc_yt_1", "title": "Test"}], "mode": "draft"}
            vid = "/tmp/proxy_test.mp4"
            os.system(f"ffmpeg -loglevel error -y -f lavfi -i testsrc=d=2:s=320x240 -f lavfi -i sine=d=2 -shortest {vid}")
            imp = json.loads((await s.call_tool("import_file", {"url": "http://127.0.0.1:3611/health"})).content[0].text)
            d = json.loads((await s.call_tool("write_file", {"path": "dummy.txt", "text": "x"})).content[0].text)
            ws_url = d["url"].rsplit("/", 1)[0]
            ws_dir = [p for p in __import__("glob").glob("/tmp/studio-data/users/*") if ws_url.endswith(p.rsplit("/", 1)[1])][0]
            os.makedirs(ws_dir + "/renders", exist_ok=True)
            __import__("shutil").copy(vid, ws_dir + "/renders/final.mp4")
            r = await s.call_tool("social_publish", {**pub, "media_urls": [ws_url + "/nope.mp4"]})
            assert r.isError and "Could not prepare" in r.content[0].text, r.content[0].text
            print("ok - missing studio file refused:", r.content[0].text[:120])
            r = await s.call_tool("social_publish", {**pub, "media_urls": [ws_url + "/renders/final.mp4"]})
            txt = " ".join(c.text for c in r.content if c.type == "text")
            assert not r.isError, txt
            print("ok - studio video published (draft) through studio:", txt[:160])
    print("PROXY TEST PASSED")


asyncio.run(main())
