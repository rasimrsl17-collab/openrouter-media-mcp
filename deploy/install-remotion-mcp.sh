#!/usr/bin/env bash
# Installs the remotion MCP (Remotion + paid AI media through LiteLLM) next to a Docker-based LibreChat.
# Run deploy/remove-old-mcps.sh first, and deploy/litellm-add-media.sh on the LiteLLM server.
#
#   0. settings: from openrouter-media-mcp/.env (OpenRouter key, LiteLLM, models) + the new LiteLLM media key
#   1. checks the LiteLLM connection and keys
#   2. builds and runs remotion-mcp on LibreChat's Docker network (volume remotion-data), test render
#   3. librechat.yaml: adds remotion
#   4. nginx: adds /remotion/files/ (video links), reloads
#   5. restarts LibreChat-API and checks
#
# Usage:  bash /root/LibreChat/openrouter-media-mcp/deploy/install-remotion-mcp.sh    (safe to run again)

set -euo pipefail

LC_DIR="${LC_DIR:-/root/LibreChat}"
API_CONTAINER="${API_CONTAINER:-LibreChat-API}"
NGINX_CONTAINER="${NGINX_CONTAINER:-LibreChat-NGINX}"
YAML="${YAML:-$LC_DIR/librechat.yaml}"
NGINX_CONF="${NGINX_CONF:-$LC_DIR/nginx-ssl/default.conf}"
REPO="$LC_DIR/openrouter-media-mcp"
ENVF="$REPO/remotion-mcp.env"
NAME="remotion-mcp"
MEM="${REMOTION_MEMORY:-5g}"

red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

step "0/5 Yoxlamalar"
for f in "$YAML" "$NGINX_CONF" "$REPO/remotion-mcp/Dockerfile"; do
  [ -f "$f" ] || { red "Fayl tapılmadı: $f"; exit 1; }
done
for c in "$API_CONTAINER" "$NGINX_CONTAINER"; do
  docker inspect "$c" >/dev/null 2>&1 || { red "Konteyner tapılmadı: $c"; exit 1; }
done
old_val() { [ -f "$REPO/.env" ] && grep -E "^$1=" "$REPO/.env" | tail -1 | cut -d= -f2- | tr -d '"' || true; }
cur_val() { [ -f "$ENVF" ] && grep -E "^$1=" "$ENVF" | tail -1 | cut -d= -f2- || true; }
pick() { local v; v="$(cur_val "$1")"; [ -n "$v" ] || v="$(old_val "${2:-$1}")"; printf '%s' "${v:-${3:-}}"; }

SECRET="$(pick MCP_SHARED_SECRET)"
[ "${#SECRET}" -ge 32 ] || SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
PUBLIC="$(cur_val PUBLIC_BASE_URL)"
if [ -z "$PUBLIC" ]; then
  ORIGIN="$(old_val PUBLIC_BASE_URL | sed -E 's#^(https?://[^/]+).*#\1#')"
  [ -n "$ORIGIN" ] || read -r -p "Saytın ünvanı (məs. https://velorafy.com): " ORIGIN
  case "$ORIGIN" in https://*) ;; *) red "Ünvan https:// ilə başlamalıdır"; exit 1;; esac
  PUBLIC="${ORIGIN%/}/remotion"
fi
OR_KEY="$(pick OPENROUTER_API_KEY)"
LITELLM_URL="$(pick LITELLM_URL)"
ADMIN_KEY="$(pick LITELLM_ADMIN_KEY LITELLM_CUSTOMER_KEY)"
MEDIA_KEY="$(cur_val LITELLM_MEDIA_KEY)"
[ -n "$OR_KEY" ] || { read -rs -p "OpenRouter açarı: " OR_KEY; echo; }
[ -n "$LITELLM_URL" ] || read -r -p "LiteLLM ünvanı (məs. http://10.116.0.7:4000): " LITELLM_URL
[ -n "$MEDIA_KEY" ] || { read -rs -p "LiteLLM media açarı (litellm-add-media.sh verdi): " MEDIA_KEY; echo; }
LITELLM_URL="${LITELLM_URL%/}"

step "1/5 LiteLLM yoxlanılır"
code() { curl -s -o /dev/null -w '%{http_code}' -m 10 "$@" || true; }
[ "$(code "$LITELLM_URL/health/liveliness")" = 200 ] || { red "LiteLLM-ə qoşulmaq olmur: $LITELLM_URL"; exit 1; }
C="$(code -H "Authorization: Bearer $MEDIA_KEY" "$LITELLM_URL/v1/models")"
if [ "$C" != 200 ]; then
  echo "Saxlanmış LiteLLM media açarı işləmir (HTTP $C) — litellm-add-media.sh yeni açar verib."
  read -rs -p "Yeni LiteLLM media açarı: " MEDIA_KEY; echo
  C="$(code -H "Authorization: Bearer $MEDIA_KEY" "$LITELLM_URL/v1/models")"
  [ "$C" = 200 ] || { red "LiteLLM media açarı işləmir (HTTP $C)"; exit 1; }
fi
# a customer update for a user that does not exist: 400/404 = key may update customers, 401/403 = it may not
C="$(code -X POST -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{"user_id":"__permission_check__","max_budget":1}' "$LITELLM_URL/customer/update")"
if [ "$C" = 401 ] || [ "$C" = 403 ] || [ -z "$ADMIN_KEY" ]; then
  echo "Balansdan xərc çıxmaq üçün LiteLLM master key lazımdır (indiki açar: HTTP $C)."
  read -rs -p "LiteLLM master key: " ADMIN_KEY; echo
  C="$(code -X POST -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{"user_id":"__permission_check__","max_budget":1}' "$LITELLM_URL/customer/update")"
  { [ "$C" = 401 ] || [ "$C" = 403 ]; } && { red "Bu açar da balans dəyişə bilmir (HTTP $C)"; exit 1; }
fi
umask 077
{
  echo "MCP_SHARED_SECRET=$SECRET"
  echo "PUBLIC_BASE_URL=$PUBLIC"
  echo "OPENROUTER_API_KEY=$OR_KEY"
  echo "LITELLM_URL=$LITELLM_URL"
  echo "LITELLM_MEDIA_KEY=$MEDIA_KEY"
  echo "LITELLM_ADMIN_KEY=$ADMIN_KEY"
  echo "IMAGE_MODELS_LITELLM=$(pick IMAGE_MODELS_LITELLM '' 'recraft-v4.1-flash-v2,flux.2-klein-4b,seedream-5-0-flash')"
  echo "IMAGE_MODELS_DIRECT=$(pick IMAGE_MODELS_DIRECT '' 'black-forest-labs/flux-3-image-klein')"
  echo "MUSIC_MODELS_LITELLM=$(pick MUSIC_MODELS_LITELLM '' 'lyria-3-pro-preview,lyria-3-clip-preview')"
  echo "VIDEO_MODELS=$(pick VIDEO_MODELS ALLOWED_VIDEO_MODELS)"
  echo "TTS_MODELS=$(pick TTS_MODELS '' 'elevenlabs/eleven-v4-turbo')"
  echo "DEFAULT_TTS_VOICE=$(cur_val DEFAULT_TTS_VOICE)"
  echo "ALLOWED_VIDEO_RESOLUTIONS=$(pick ALLOWED_VIDEO_RESOLUTIONS ALLOWED_VIDEO_RESOLUTIONS '480p,720p')"
  echo "COST_MARKUP=$(pick COST_MARKUP COST_MARKUP 1)"
  echo "ESTIMATE_IMAGE_USD=$(pick ESTIMATE_IMAGE_USD ESTIMATE_IMAGE_USD 0.08)"
  echo "ESTIMATE_VIDEO_USD_PER_SECOND=$(pick ESTIMATE_VIDEO_USD_PER_SECOND ESTIMATE_VIDEO_USD_PER_SECOND 0.08)"
  echo "ESTIMATE_TTS_USD_PER_1K_CHARS=$(pick ESTIMATE_TTS_USD_PER_1K_CHARS ESTIMATE_TTS_USD_PER_1K_CHARS 0.03)"
  echo "ESTIMATE_MUSIC_USD=$(pick ESTIMATE_MUSIC_USD ESTIMATE_MUSIC_USD 0.08)"
  echo "DIRECT_USD_PER_DAY=$(pick DIRECT_USD_PER_DAY '' 30)"
  echo "RENDER_PARALLEL=$(pick RENDER_PARALLEL '' 2)"
  echo "REMOTION_CONCURRENCY=$(pick REMOTION_CONCURRENCY '' 2)"
  echo "MAX_VIDEO_SECONDS=$(pick MAX_VIDEO_SECONDS '' 180)"
  echo "RENDERS_PER_DAY=$(pick RENDERS_PER_DAY '' 20)"
} > "$ENVF.new"
mv "$ENVF.new" "$ENVF"
grep -E '^(VIDEO_MODELS|TTS_MODELS|IMAGE_MODELS_LITELLM|IMAGE_MODELS_DIRECT|MUSIC_MODELS_LITELLM|COST_MARKUP)=' "$ENVF"
unset OR_KEY MEDIA_KEY ADMIN_KEY
green "OK"

SECRET="$(grep -E '^MCP_SHARED_SECRET=' "$ENVF" | cut -d= -f2-)"
PUBLIC="$(grep -E '^PUBLIC_BASE_URL=' "$ENVF" | cut -d= -f2-)"
echo "Video linkləri: $PUBLIC/files/..."
green "OK"

TS="$(date +%Y%m%d-%H%M%S)"
cp -p "$YAML" "$YAML.bak-remotion-$TS"
cp -p "$NGINX_CONF" "$NGINX_CONF.bak-remotion-$TS"
restore() {
  cat "$YAML.bak-remotion-$TS" > "$YAML"
  cat "$NGINX_CONF.bak-remotion-$TS" > "$NGINX_CONF"
  red "librechat.yaml və nginx konfiqi geri qaytarıldı"
}

step "2/5 remotion-mcp qurulur (ilk dəfə 5-10 dəqiqə)"
docker build -t "$NAME" "$REPO/remotion-mcp"
NET="$(docker inspect "$API_CONTAINER" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' | awk '{print $1}')"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --network "$NET" --env-file "$ENVF" \
  --memory "$MEM" --shm-size 1g -v remotion-data:/data/remotion --restart unless-stopped "$NAME" >/dev/null
OK=no
for i in $(seq 1 30); do
  if docker exec "$NAME" node -e "fetch('http://127.0.0.1:3700/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then OK=yes; break; fi
  sleep 2
done
if [ "$OK" != yes ]; then docker logs --tail 40 "$NAME"; red "remotion-mcp başlamadı"; exit 1; fi
echo "Render yoxlaması (test videosu)..."
docker exec "$NAME" sh -c 'set -e; d=/tmp/selftest; rm -rf $d; mkdir -p $d/src; ln -s /app/remotion-base/node_modules $d/node_modules
cat > $d/src/index.ts <<X
import {registerRoot} from "remotion"; import {R} from "./Root"; registerRoot(R);
X
cat > $d/src/Root.tsx <<X
import {AbsoluteFill, Composition, interpolate, useCurrentFrame} from "remotion";
const M = () => { const f = useCurrentFrame(); return <AbsoluteFill style={{background: "#123", color: "white", fontSize: 80, justifyContent: "center", alignItems: "center", opacity: interpolate(f, [0, 15], [0, 1])}}>Remotion OK</AbsoluteFill>; };
export const R = () => <Composition id="T" component={M} width={540} height={960} fps={30} durationInFrames={30} />;
X
cd /app && printf "{\"mode\":\"render\",\"project\":\"%s\",\"composition\":\"T\",\"out\":\"%s/t.mp4\",\"result\":\"%s/r.json\",\"progress\":\"%s/p\",\"maxSeconds\":10,\"maxSide\":1920,\"concurrency\":1}" $d $d $d $d > $d/job.json
node worker.mjs $d/job.json; cat $d/r.json'
echo
if ! docker exec "$NAME" sh -c 'grep -q "\"ok\":true" /tmp/selftest/r.json'; then red "Test render alınmadı (yuxarıdakı xətaya bax)"; exit 1; fi
docker exec "$NAME" rm -rf /tmp/selftest
green "OK — Remotion serverdə video render edir"

step "3/5 librechat.yaml"
python3 - "$YAML" "$SECRET" <<'PY'
import re, sys
path, secret = sys.argv[1], sys.argv[2]
text = open(path, encoding="utf-8").read()
lines = text.split("\n")

def drop_block(name):
    global lines
    s = next((i for i, l in enumerate(lines) if re.match(rf"^  {re.escape(name)}:\s*$", l)), None)
    if s is None:
        return
    e = s + 1
    while e < len(lines) and (lines[e].startswith("    ") or not lines[e].strip()):
        e += 1
    del lines[s:e]
    print(f"mcpServers.{name} silindi")

for n in ("openrouter-media", "studio", "remotion"):
    drop_block(n)
lines = [l for l in lines if not re.match(r'^\s+- "?(openrouter-media:3400|studio-mcp:3600|revideo-render:\d+)"?\s*$', l)]

idx = [i for i, l in enumerate(lines) if re.match(r"^mcpServers:\s*(#.*)?$", l)]
if not idx:
    lines += ["", "mcpServers:"]
    idx = [len(lines) - 1]
lines[idx[0] + 1: idx[0] + 1] = [
    "  studio:",
    "    type: streamable-http",
    "    url: http://remotion-mcp:3700/mcp",
    "    headers:",
    f'      X-API-Key: "{secret}"',
    # a user placeholder under headers blocks startup tool discovery; requestHeaders are sent per user
    "    requestHeaders:",
    '      X-User-ID: "{{LIBRECHAT_USER_ID}}"',
    "    timeout: 300000",
    "    initTimeout: 30000",
    "    serverInstructions: true",
    "    requiresOAuth: false",
    "    chatMenu: false",
]
text = "\n".join(lines)
al = [i for i, l in enumerate(lines) if re.match(r"^\s+allowedAddresses:\s*$", l)]
if al:
    if '"remotion-mcp:3700"' not in text:
        ind = re.match(r"^(\s*)", lines[al[0] + 1]).group(1) if al[0] + 1 < len(lines) and lines[al[0] + 1].strip().startswith("-") else "    "
        lines.insert(al[0] + 1, f'{ind}- "remotion-mcp:3700"')
else:
    ms = [i for i, l in enumerate(lines) if re.match(r"^mcpSettings:\s*$", l)]
    if ms:
        lines[ms[0] + 1: ms[0] + 1] = ["  allowedAddresses:", '    - "remotion-mcp:3700"']
    else:
        lines += ["", "mcpSettings:", "  allowedAddresses:", '    - "remotion-mcp:3700"']
text = "\n".join(lines)
with open(path, "r+", encoding="utf-8") as f:
    f.seek(0); f.write(text); f.truncate()
print("mcpServers.studio əlavə edildi")
PY
python3 -c "import yaml" 2>/dev/null && { python3 -c "import yaml,sys; yaml.safe_load(open(sys.argv[1]))" "$YAML" || { restore; exit 1; }; }
green "OK"

step "4/5 nginx"
python3 - "$NGINX_CONF" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()

def remove_location(prefix):
    global text
    while True:
        m = re.search(r"^[ \t]*(#[^\n]*\n[ \t]*)?location\s+" + re.escape(prefix) + r"[^\n{]*\{", text, re.M)
        if not m:
            return
        o = text.index("{", m.start())
        depth, i = 0, o
        while i < len(text):
            if text[i] == "{": depth += 1
            elif text[i] == "}":
                depth -= 1
                if depth == 0: break
            i += 1
        end = i + 1
        while end < len(text) and text[end] in " \t": end += 1
        if end < len(text) and text[end] == "\n": end += 1
        text = text[:m.start()] + text[end:]
        print(f"nginx: location {prefix}... silindi")

for p in ("/mcp-media/", "/studio/", "/remotion/files/"):
    remove_location(p)
def blocks():
    for sm in re.finditer(r"^[ \t]*server\s*\{", text, re.M):
        o = text.index("{", sm.start()); depth, i = 0, o
        while i < len(text):
            depth += {"{": 1, "}": -1}.get(text[i], 0)
            if depth == 0: break
            i += 1
        yield o, i
m = None
for o, e in blocks():
    body = text[o:e]
    if re.search(r"listen\s+[^;]*443", body):
        m = re.compile(r"^([ \t]*)location /oauth/ \{", re.M).search(text, o, e) or re.compile(r"^([ \t]*)location / \{", re.M).search(text, o, e)
        if m: break
if not m:
    sys.exit("XƏTA: nginx-də 443 portunu dinləyən server bloku və onun 'location /' bloku tapılmadı")
ind = m.group(1)
block = "\n".join(ind + l if l else l for l in [
    "# remotion MCP: rendered videos",
    "location /remotion/files/ {",
    "    resolver 127.0.0.11 valid=10s;",
    "    set $remotion_up http://remotion-mcp:3700;",
    "    rewrite ^/remotion(/files/.*)$ $1 break;",
    "    proxy_pass $remotion_up;",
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
print("nginx: /remotion/files/ əlavə edildi")
PY
if ! docker exec "$NGINX_CONTAINER" nginx -t; then restore; exit 1; fi
docker exec "$NGINX_CONTAINER" nginx -s reload
green "OK"

step "5/5 LibreChat-API yenidən başladılır"
docker restart "$API_CONTAINER" >/dev/null
L=""
for i in $(seq 1 40); do
  L="$(docker logs --since 3m "$API_CONTAINER" 2>&1 || true)"
  if printf '%s' "$L" | grep -qi 'studio'; then break; fi
  sleep 2
done
printf '%s\n' "$L" | grep -i 'studio' | tail -5 || true
CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$PUBLIC/files/000000000000000000000000/x" || true)"
if [ "$CODE" = "404" ]; then green "Public linklər işləyir ($PUBLIC/files/)"; else red "Public link yoxlaması alınmadı: HTTP $CODE (video linkləri açılmayacaq)"; exit 1; fi

echo
green "Hazırdır: LibreChat → Agent → MCP Servers → studio"
echo "Köhnə məlumat həcmləri (media/studio faylları) silinməyib. Silmək üçün: docker volume ls"
echo "Geri qaytarmaq: cat $YAML.bak-remotion-$TS > $YAML && cat $NGINX_CONF.bak-remotion-$TS > $NGINX_CONF && docker exec $NGINX_CONTAINER nginx -s reload && docker restart $API_CONTAINER"
