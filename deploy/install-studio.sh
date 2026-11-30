#!/usr/bin/env bash
# Installs the "studio" MCP (OpenMontage + Remotion) next to a Docker-based LibreChat.
# Reuses openrouter-media-mcp/.env (OPENROUTER_API_KEY, MCP_SHARED_SECRET, PUBLIC_BASE_URL, LiteLLM, model lists).
#
#   1. builds the studio-mcp image and runs it on LibreChat's Docker network (volume studio-data)
#   2. adds mcpServers.studio + allowedAddresses to librechat.yaml
#   3. adds nginx location /studio/files/ (public result links) and reloads nginx
#   4. restarts LibreChat-API and checks
#
# Usage:  bash openrouter-media-mcp/deploy/install-studio.sh      (safe to run again)

set -euo pipefail

LC_DIR="${LC_DIR:-/root/LibreChat}"
API_CONTAINER="${API_CONTAINER:-LibreChat-API}"
NGINX_CONTAINER="${NGINX_CONTAINER:-LibreChat-NGINX}"
YAML="${YAML:-$LC_DIR/librechat.yaml}"
NGINX_CONF="${NGINX_CONF:-$LC_DIR/nginx-ssl/default.conf}"
MCP_DIR="$LC_DIR/openrouter-media-mcp"
NAME="studio-mcp"
MEM="${STUDIO_MEMORY:-3g}"

red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

step "0/4 Yoxlamalar"
for f in "$MCP_DIR/.env" "$YAML" "$NGINX_CONF" "$MCP_DIR/studio-mcp/Dockerfile"; do
  [ -f "$f" ] || { red "Fayl tapılmadı: $f"; exit 1; }
done
env_val() { grep -E "^$1=" "$MCP_DIR/.env" | tail -1 | cut -d= -f2-; }
SECRET="$(env_val MCP_SHARED_SECRET)"
PUBLIC="$(env_val PUBLIC_BASE_URL)"
[ -n "$(env_val OPENROUTER_API_KEY)" ] || { red ".env: OPENROUTER_API_KEY yoxdur"; exit 1; }
[ "${#SECRET}" -ge 32 ] || { red ".env: MCP_SHARED_SECRET yoxdur"; exit 1; }
ORIGIN="$(python3 -c 'import sys,urllib.parse as u;p=u.urlparse(sys.argv[1]);print(f"{p.scheme}://{p.netloc}")' "$PUBLIC")"
case "$ORIGIN" in https://*) ;; *) red ".env: PUBLIC_BASE_URL https:// ilə başlamalıdır"; exit 1;; esac
STUDIO_PUBLIC="$ORIGIN/studio"
echo "Linklər: $STUDIO_PUBLIC/files/..."
green "OK"

TS="$(date +%Y%m%d-%H%M%S)"
cp -p "$YAML" "$YAML.bak-studio-$TS"
cp -p "$NGINX_CONF" "$NGINX_CONF.bak-studio-$TS"
restore_yaml() { cat "$YAML.bak-studio-$TS" > "$YAML"; red "librechat.yaml geri qaytarıldı"; }
restore_nginx() { cat "$NGINX_CONF.bak-studio-$TS" > "$NGINX_CONF"; red "nginx konfiqi geri qaytarıldı"; }

step "1/4 studio image qurulur (ilk dəfə 5-10 dəqiqə)"
docker build -t "$NAME" "$MCP_DIR/studio-mcp"
NET="$(docker inspect "$API_CONTAINER" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' | awk '{print $1}')"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --network "$NET" \
  --env-file "$MCP_DIR/.env" \
  -e PORT=3600 -e PUBLIC_BASE_URL="$STUDIO_PUBLIC" -e MEDIA_MCP_URL=http://openrouter-media:3400/mcp \
  --memory "$MEM" --shm-size 1g \
  -v studio-data:/data/studio \
  --restart unless-stopped \
  "$NAME" >/dev/null
OK=no
for i in $(seq 1 40); do
  if docker exec "$NAME" python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:3600/health',timeout=3)" 2>/dev/null; then OK=yes; break; fi
  sleep 2
done
docker exec "$NAME" python -c "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:3600/health').read().decode())" 2>/dev/null || true
if [ "$OK" != yes ]; then docker logs --tail 30 "$NAME"; red "studio başlamadı"; exit 1; fi
green "OK"

step "2/4 librechat.yaml"
python3 - "$YAML" "$SECRET" <<'PY'
import re, sys
path, secret = sys.argv[1], sys.argv[2]
text = open(path, encoding="utf-8").read()
block = [
    "  studio:",
    "    type: streamable-http",
    "    url: http://studio-mcp:3600/mcp",
    "    headers:",
    f'      X-API-Key: "{secret}"',
    "    requestHeaders:",
    '      X-User-ID: "{{LIBRECHAT_USER_ID}}"',
    "    timeout: 300000",
    "    initTimeout: 30000",
    "    chatMenu: false",
    "    serverInstructions: true",
    "    requiresOAuth: false",
]
if re.search(r"^  studio:\s*$", text, re.M):
    print("mcpServers.studio artıq var")
    lines = text.split("\n")
    s = next(i for i, l in enumerate(lines) if re.match(r"^  studio:\s*$", l))
    e = s + 1
    while e < len(lines) and (lines[e].startswith("    ") or not lines[e].strip()):
        e += 1
    if not any("requiresOAuth" in l for l in lines[s:e]):
        lines.insert(s + 1, "    requiresOAuth: false")
        text = "\n".join(lines)
        print("studio: requiresOAuth: false əlavə edildi (Needs Auth düzəlişi)")
else:
    lines = text.split("\n")
    idx = [i for i, l in enumerate(lines) if re.match(r"^mcpServers:\s*(#.*)?$", l)]
    if len(idx) != 1:
        sys.exit("XƏTA: librechat.yaml-da bir 'mcpServers:' bölməsi tapılmadı")
    lines[idx[0] + 1: idx[0] + 1] = block
    text = "\n".join(lines)
    print("mcpServers.studio əlavə edildi")
if "studio-mcp:3600" not in re.sub(r"url: http://studio-mcp:3600/mcp", "", text):
    lines = text.split("\n")
    al = [i for i, l in enumerate(lines) if re.match(r"^\s+allowedAddresses:\s*$", l)]
    if not al:
        sys.exit("XƏTA: mcpSettings.allowedAddresses tapılmadı")
    ind = re.match(r"^(\s*)", lines[al[0] + 1]).group(1) if al[0] + 1 < len(lines) else "    "
    lines.insert(al[0] + 1, f'{ind}- "studio-mcp:3600"')
    text = "\n".join(lines)
    print("allowedAddresses-ə studio-mcp:3600 əlavə edildi")
# agents use ONE server: openrouter-media is served through studio, so its own entry is removed
lines = text.split("\n")
s = next((i for i, l in enumerate(lines) if re.match(r"^  openrouter-media:\s*$", l)), None)
if s is not None:
    e = s + 1
    while e < len(lines) and (lines[e].startswith("    ") or not lines[e].strip()):
        e += 1
    del lines[s:e]
    text = "\n".join(lines)
    print("mcpServers.openrouter-media silindi (alətləri indi studio-dadır)")
with open(path, "r+", encoding="utf-8") as f:
    f.seek(0); f.write(text); f.truncate()
PY
if python3 -c "import yaml" 2>/dev/null; then
  python3 -c "import yaml,sys; yaml.safe_load(open(sys.argv[1]))" "$YAML" || { restore_yaml; exit 1; }
fi
green "OK"

step "3/4 nginx"
python3 - "$NGINX_CONF" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
if "location /studio/files/" in text:
    print("nginx bloku artıq var — keçildi"); sys.exit(0)
m = re.search(r"^([ \t]*)location /mcp-media/media/ \{", text, re.M) or re.search(r"^([ \t]*)location / \{", text, re.M)
if not m:
    sys.exit("XƏTA: nginx konfiqində yer tapılmadı")
ind = m.group(1)
block = "\n".join(ind + l if l else l for l in [
    "# studio MCP: rendered videos and files",
    "location /studio/files/ {",
    "    resolver 127.0.0.11 valid=10s;",
    "    set $studio_up http://studio-mcp:3600;",
    "    rewrite ^/studio(/files/.*)$ $1 break;",
    "    proxy_pass $studio_up;",
    "    proxy_set_header Host $host;",
    "    proxy_set_header Range $http_range;",
    "    proxy_set_header If-Range $http_if_range;",
    "    proxy_buffering off;",
    "}",
    "", "",
])
text = text[: m.start()] + block + text[m.start():]
with open(path, "r+", encoding="utf-8") as f:
    f.seek(0); f.write(text); f.truncate()
print("nginx-ə /studio/files/ əlavə edildi")
PY
if ! docker exec "$NGINX_CONTAINER" nginx -t; then restore_nginx; exit 1; fi
docker exec "$NGINX_CONTAINER" nginx -s reload
green "OK"

step "4/4 LibreChat-API yenidən başladılır"
docker restart "$API_CONTAINER" >/dev/null
for i in $(seq 1 30); do
  L="$(docker logs --since 3m "$API_CONTAINER" 2>&1 || true)"
  if [[ "$L" == *"studio"* ]]; then break; fi
  sleep 2
done
printf '%s\n' "$L" | grep -i "studio" | tail -5 || true
CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$STUDIO_PUBLIC/files/000000000000000000000000/x" || true)"
if [ "$CODE" = "404" ]; then green "OK — $STUDIO_PUBLIC/files/ işləyir"; else red "Public link yoxlaması: HTTP $CODE"; fi

echo
green "Hazırdır: LibreChat → Agent → MCP Servers → studio"
echo "Geri qaytarmaq: cat $YAML.bak-studio-$TS > $YAML && cat $NGINX_CONF.bak-studio-$TS > $NGINX_CONF && docker exec $NGINX_CONTAINER nginx -s reload && docker restart $API_CONTAINER && docker rm -f $NAME"
