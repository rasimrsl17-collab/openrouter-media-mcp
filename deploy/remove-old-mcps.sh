#!/usr/bin/env bash
# Run on the LibreChat server. Removes the old openrouter-media and studio MCPs:
# containers, their librechat.yaml entries and their nginx locations. Data volumes and
# openrouter-media-mcp/.env stay (the new install reads settings from .env).
#
# Usage:  bash /root/LibreChat/openrouter-media-mcp/deploy/remove-old-mcps.sh   (safe to run again)

set -euo pipefail
LC_DIR="${LC_DIR:-/root/LibreChat}"
API_CONTAINER="${API_CONTAINER:-LibreChat-API}"
NGINX_CONTAINER="${NGINX_CONTAINER:-LibreChat-NGINX}"
YAML="${YAML:-$LC_DIR/librechat.yaml}"
NGINX_CONF="${NGINX_CONF:-$LC_DIR/nginx-ssl/default.conf}"
red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

for f in "$YAML" "$NGINX_CONF"; do [ -f "$f" ] || { red "Fayl tapılmadı: $f"; exit 1; }; done
TS="$(date +%Y%m%d-%H%M%S)"
cp -p "$YAML" "$YAML.bak-remove-$TS"
cp -p "$NGINX_CONF" "$NGINX_CONF.bak-remove-$TS"
restore() { cat "$YAML.bak-remove-$TS" > "$YAML"; cat "$NGINX_CONF.bak-remove-$TS" > "$NGINX_CONF"; red "Fayllar geri qaytarıldı"; }

step "1/4 Konteynerlər"
for c in openrouter-media revideo-render studio-mcp rig-service; do
  if docker inspect "$c" >/dev/null 2>&1; then docker rm -f "$c" >/dev/null && echo "silindi: $c"; else echo "yoxdur: $c"; fi
done
green "OK"

step "2/4 librechat.yaml"
python3 - "$YAML" <<'PY'
import re, sys
path = sys.argv[1]
lines = open(path, encoding="utf-8").read().split("\n")
for name in ("openrouter-media", "studio"):
    s = next((i for i, l in enumerate(lines) if re.match(rf"^  {re.escape(name)}:\s*$", l)), None)
    if s is None:
        print(f"yoxdur: mcpServers.{name}"); continue
    e = s + 1
    while e < len(lines) and (lines[e].startswith("    ") or not lines[e].strip()):
        e += 1
    if name == "studio" and not any("studio-mcp:3600" in l for l in lines[s:e]):
        print("saxlanıldı: mcpServers.studio (yeni studio MCP-dir)"); continue
    del lines[s:e]
    print(f"silindi: mcpServers.{name}")
n = len(lines)
lines = [l for l in lines if not re.match(r'^\s+- "?(openrouter-media:3400|studio-mcp:3600|revideo-render:\d+)"?\s*$', l)]
print(f"allowedAddresses-dən silindi: {n - len(lines)}")
open(path, "w", encoding="utf-8").write("\n".join(lines))
PY
python3 -c "import yaml" 2>/dev/null && { python3 -c "import yaml,sys; yaml.safe_load(open(sys.argv[1]))" "$YAML" || { restore; exit 1; }; }
green "OK"

step "3/4 nginx"
python3 - "$NGINX_CONF" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
for prefix in ("/mcp-media/", "/studio/"):
    while True:
        m = re.search(r"^[ \t]*(#[^\n]*\n[ \t]*)?location\s+" + re.escape(prefix) + r"[^\n{]*\{", text, re.M)
        if not m:
            break
        i, depth = text.index("{", m.start()), 0
        while i < len(text):
            depth += {"{": 1, "}": -1}.get(text[i], 0)
            if depth == 0: break
            i += 1
        end = i + 1
        while end < len(text) and text[end] in " \t": end += 1
        if end < len(text) and text[end] == "\n": end += 1
        text = text[:m.start()] + text[end:]
        print(f"silindi: location {prefix}")
open(path, "w", encoding="utf-8").write(text)
PY
if ! docker exec "$NGINX_CONTAINER" nginx -t; then restore; exit 1; fi
docker exec "$NGINX_CONTAINER" nginx -s reload
green "OK"

step "4/4 LibreChat-API yenidən başladılır"
docker restart "$API_CONTAINER" >/dev/null
sleep 5
green "Köhnə MCP-lər silindi. İndi yeni MCP-ni quraşdır: bash $LC_DIR/openrouter-media-mcp/deploy/install-remotion-mcp.sh"
echo "Geri qaytarmaq (yalnız fayllar): cat $YAML.bak-remove-$TS > $YAML && cat $NGINX_CONF.bak-remove-$TS > $NGINX_CONF && docker exec $NGINX_CONTAINER nginx -s reload && docker restart $API_CONTAINER"
