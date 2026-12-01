#!/usr/bin/env bash
# Local test: asset server on :8766, MCP on :3711, then test/e2e.mjs
set -e
cd "$(dirname "$0")/.."
pkill -f "http.server 8766" 2>/dev/null || true; pkill -f "node server.js" 2>/dev/null || true
mkdir -p /tmp/rm-assets
[ -f /tmp/rm-assets/photo.png ] || ffmpeg -loglevel error -y -f lavfi -i "gradients=s=1080x1920:c0=0x6b3f1d:c1=0xe8c48a:duration=1" -frames:v 1 /tmp/rm-assets/photo.png
[ -f /tmp/rm-assets/music.mp3 ] || ffmpeg -loglevel error -y -f lavfi -i "sine=f=220:d=8" -ac 2 /tmp/rm-assets/music.mp3
(cd /tmp/rm-assets && python3 -m http.server 8766 >/dev/null 2>&1 &)
rm -rf /tmp/rm-data
env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy PORT=3711 MCP_SHARED_SECRET=testsecret DATA_DIR=/tmp/rm-data \
  PUBLIC_BASE_URL=http://127.0.0.1:3711 MEDIA_INFO_ALLOW_HOSTS=127.0.0.1:8766 REMOTION_BROWSER_EXECUTABLE="${REMOTION_BROWSER_EXECUTABLE:-}" node server.js > /tmp/rm-server.log 2>&1 &
sleep 2
env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy node test/e2e.mjs
