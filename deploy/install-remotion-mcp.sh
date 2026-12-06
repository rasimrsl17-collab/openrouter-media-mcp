#!/usr/bin/env bash
# Installs the studio MCP (paid AI media through LiteLLM/OpenRouter + FFmpeg video editing + social posting)
# next to a Docker-based LibreChat. Container/volume names stay remotion-mcp / remotion-data (older installs).
# Run deploy/remove-old-mcps.sh first, and deploy/litellm-add-media.sh on the LiteLLM server.
#
#   0. settings: from openrouter-media-mcp/.env (OpenRouter key, LiteLLM, models) + the new LiteLLM media key
#   1. checks the LiteLLM connection and keys
#   2. builds and runs remotion-mcp on LibreChat's Docker network (volume remotion-data), FFmpeg test video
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
# pick NAME [OLD_NAME] [DEFAULT]: this server's env, else the old media .env (OLD_NAME; '' = never from there), else default
pick() {
  local v; v="$(cur_val "$1")"
  if [ -z "$v" ] && { [ "$#" -lt 2 ] || [ -n "$2" ]; }; then v="$(old_val "${2:-$1}")"; fi
  printf '%s' "${v:-${3:-}}"
}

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
# Post for Me (social posting): optional; empty = the social tools are off. Asked only once; to set it later:
#   PFM_SET=1 bash deploy/install-remotion-mcp.sh
PFM_KEY="$(cur_val POSTFORME_API_KEY)"
if [ -z "$PFM_KEY" ] && [ -z "$(cur_val POSTFORME_ASKED)" ] || [ -n "${PFM_SET:-}" ]; then
  read -rs -p "Post for Me API açarı (boş burax = sosial paylaşım söndürülür): " PFM_KEY; echo
fi
if [ -n "$PFM_KEY" ]; then
  P="$(curl -s -o /dev/null -w '%{http_code}' -H @<(printf 'Authorization: Bearer %s\n' "$PFM_KEY") 'https://api.postforme.dev/v1/social-accounts?limit=1')"
  [ "$P" = 200 ] && echo "Post for Me açarı işləyir" || { red "Post for Me açarı işləmir (HTTP $P)"; exit 1; }
fi
# Pixabay (free stock clips/photos): optional; empty = no stock tool. Asked only once; to set it later:
#   PIX_SET=1 bash deploy/install-remotion-mcp.sh
PIX_KEY="$(cur_val PIXABAY_API_KEY)"
if [ -z "$PIX_KEY" ] && [ -z "$(cur_val PIXABAY_ASKED)" ] || [ -n "${PIX_SET:-}" ]; then
  read -rs -p "Pixabay API açarı (pixabay.com/api/docs, boş burax = stok söndürülür): " PIX_KEY; echo
fi
if [ -n "$PIX_KEY" ]; then
  P="$(curl -s -o /dev/null -w '%{http_code}' -m 20 -K <(printf 'url = "https://pixabay.com/api/videos/?key=%s&q=city&per_page=3"\n' "$PIX_KEY"))"
  [ "$P" = 200 ] && echo "Pixabay açarı işləyir" || { red "Pixabay açarı işləmir (HTTP $P)"; exit 1; }
fi
LITELLM_URL="${LITELLM_URL%/}"

step "1/5 LiteLLM yoxlanılır"
code() { curl -s -o /dev/null -w '%{http_code}' -m 10 "$@" || true; }
auth() { printf 'Authorization: Bearer %s\n' "$1"; } # keys go in through a pipe, not the process list
[ "$(code "$LITELLM_URL/health/liveliness")" = 200 ] || { red "LiteLLM-ə qoşulmaq olmur: $LITELLM_URL"; exit 1; }
C="$(code -H @<(auth "$MEDIA_KEY") "$LITELLM_URL/v1/models")"
if [ "$C" != 200 ]; then
  echo "Saxlanmış LiteLLM media açarı işləmir (HTTP $C) — litellm-add-media.sh yeni açar verib."
  read -rs -p "Yeni LiteLLM media açarı: " MEDIA_KEY; echo
  C="$(code -H @<(auth "$MEDIA_KEY") "$LITELLM_URL/v1/models")"
  [ "$C" = 200 ] || { red "LiteLLM media açarı işləmir (HTTP $C)"; exit 1; }
fi
# the key must be able to list customers (200) and update them: an update for a customer that does not exist
# answers 400/404 with a working admin key; 401/403 = not allowed; 000/5xx = no answer, not a pass
admin_ok() {
  [ -n "$1" ] || return 1
  local L U
  L="$(code -H @<(auth "$1") "$LITELLM_URL/customer/list")"
  U="$(code -X POST -H @<(auth "$1") -H 'Content-Type: application/json' -d '{"user_id":"__permission_check__","max_budget":1}' "$LITELLM_URL/customer/update")"
  echo "customer/list HTTP $L, customer/update HTTP $U"
  [ "$L" = 200 ] && { [ "$U" = 400 ] || [ "$U" = 404 ]; }
}
if ! admin_ok "$ADMIN_KEY"; then
  echo "Balansdan xərc çıxmaq üçün LiteLLM master key lazımdır (indiki açar işləmir)."
  read -rs -p "LiteLLM master key: " ADMIN_KEY; echo
  admin_ok "$ADMIN_KEY" || { red "Bu açar müştəri balanslarını oxuya/dəyişə bilmir"; exit 1; }
fi
# real check after installing: a LibreChat user id with credit (yours); its balance pays a few cents per install
SMOKE_ID="${SMOKE_USER_ID:-$(cur_val SMOKE_USER_ID)}"
if [ -z "$SMOKE_ID" ] && [ -z "${SKIP_SMOKE:-}" ]; then
  read -r -p "Real yoxlama üçün öz LibreChat istifadəçi ID-n (credit-audit.sh-da görünən; boş = yoxlamanı keç): " SMOKE_ID
fi
umask 077
[ -f "$ENVF" ] && cp "$ENVF" "$ENVF.prev" # for going back if the new version fails its checks
{
  echo "MCP_SHARED_SECRET=$SECRET"
  echo "PUBLIC_BASE_URL=$PUBLIC"
  echo "OPENROUTER_API_KEY=$OR_KEY"
  echo "POSTFORME_API_KEY=$PFM_KEY"
  echo "POSTFORME_ASKED=1"
  echo "PIXABAY_API_KEY=$PIX_KEY"
  echo "TOPUP_URL=$(pick TOPUP_URL '' https://velorafy.com/billing/pricing)"
  # how names are read aloud, e.g. TTS_PRONOUNCE="Velorafy=Velorafay" (captions keep the written word)
  echo "TTS_PRONOUNCE=${TTS_PRONOUNCE:-$(cur_val TTS_PRONOUNCE)}"
  echo "PIXABAY_ASKED=1"
  echo "STOCK_SEARCHES_PER_DAY=$(pick STOCK_SEARCHES_PER_DAY '' 60)"
  echo "SMOKE_USER_ID=$SMOKE_ID"
  echo "POSTS_PER_DAY=$(pick POSTS_PER_DAY '' 10)"
  # Studio limits by pack: the billing app says each user's pack (deploy/fix-billing-studio.py makes the key)
  TIER_KEY="$(cat "${BILLING_DIR:-/root/billing}/.studio_tier_key" 2>/dev/null || pick BILLING_TIER_KEY '')"
  echo "BILLING_TIER_KEY=$TIER_KEY"
  echo "BILLING_TIER_URL=$([ -n "$TIER_KEY" ] && pick BILLING_TIER_URL '' "${PUBLIC%/remotion}/billing/internal/studio-tier")"
  echo "LITELLM_URL=$LITELLM_URL"
  echo "LITELLM_MEDIA_KEY=$MEDIA_KEY"
  echo "LITELLM_ADMIN_KEY=$ADMIN_KEY"
  echo "IMAGE_MODELS_LITELLM=$(pick IMAGE_MODELS_LITELLM '' 'recraft-v4.1-flash-v2,flux.2-klein-4b,seedream-5-0-flash')"
  echo "IMAGE_MODELS_DIRECT=$(pick IMAGE_MODELS_DIRECT '' 'black-forest-labs/flux-3-image-klein')"
  # lyria-3-pro-preview only (the clip model often returned no audio); set MUSIC_MODELS_LITELLM=... when running to change it
  echo "MUSIC_MODELS_LITELLM=${MUSIC_MODELS_LITELLM:-lyria-3-pro-preview}"
  echo "MUSIC_VIA=$(pick MUSIC_VIA '' litellm)"
  # video models: the saved list, plus models added later (each is added once; remove one with VIDEO_MODELS=... )
  VM="${VIDEO_MODELS:-$(pick VIDEO_MODELS ALLOWED_VIDEO_MODELS)}"
  for add in google/gemini-omni-1.2-flash; do
    case ",$VM," in *",$add,"*) ;; *) VM="${VM:+$VM,}$add" ;; esac
  done
  echo "VIDEO_MODELS=$VM"
  # speech: Gemini 3.8 Flash TTS (ElevenLabs removed 2026-12-02); set TTS_MODELS when running this script to change
  echo "TTS_MODELS=${TTS_MODELS:-google/gemini-3.8-flash-tts}"
  echo "DEFAULT_TTS_VOICE=${DEFAULT_TTS_VOICE:-Kore}" # a Gemini voice (the old ElevenLabs voice name would not fit)
  # the agent uses the lowest by default; higher only when the user asks for it
  echo "ALLOWED_VIDEO_RESOLUTIONS=${ALLOWED_VIDEO_RESOLUTIONS:-360p,480p,720p,768p,1080p}"
  echo "COST_MARKUP=$(pick COST_MARKUP COST_MARKUP 1)"
  echo "ESTIMATE_IMAGE_USD=$(pick ESTIMATE_IMAGE_USD ESTIMATE_IMAGE_USD 0.08)"
  echo "ESTIMATE_VIDEO_USD_PER_SECOND=$(pick ESTIMATE_VIDEO_USD_PER_SECOND ESTIMATE_VIDEO_USD_PER_SECOND 0.08)"
  echo "ESTIMATE_TTS_USD_PER_1K_CHARS=$(pick ESTIMATE_TTS_USD_PER_1K_CHARS ESTIMATE_TTS_USD_PER_1K_CHARS 0.03)"
  echo "ESTIMATE_MUSIC_USD=$(pick ESTIMATE_MUSIC_USD ESTIMATE_MUSIC_USD 0.08)"
  # FFmpeg editing: longest video 10 minutes, edits per user per day
  echo "EDIT_MAX_SECONDS=${EDIT_MAX_SECONDS:-600}"
  echo "EDITS_PER_DAY=$(pick EDITS_PER_DAY '' 30)"
  echo "MAX_CLIP_SECONDS=${MAX_CLIP_SECONDS:-30}"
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
. "$REPO/deploy/lc-check.sh"
restore() {
  cat "$YAML.bak-remotion-$TS" > "$YAML"
  cat "$NGINX_CONF.bak-remotion-$TS" > "$NGINX_CONF"
  red "librechat.yaml və nginx konfiqi geri qaytarıldı"
}

step "2/5 remotion-mcp qurulur (ilk dəfə 5-10 dəqiqə)"
# the image now running is kept as :previous, to go back to it if the new one fails a check
PREV=no
if docker image inspect "$NAME:latest" >/dev/null 2>&1; then docker tag "$NAME:latest" "$NAME:previous" && PREV=yes; fi
docker build -t "$NAME:latest" "$REPO/remotion-mcp"
NET="$(docker inspect "$API_CONTAINER" --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' | awk '{print $1}')"
# files users upload in the chat (LibreChat local storage), read-only: the studio can use them
UPLOADS_MOUNT=""
[ -d "$LC_DIR/uploads" ] && UPLOADS_MOUNT="$LC_DIR/uploads"
run_container() { # $1 = image
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --init --name "$NAME" --network "$NET" --env-file "$ENVF" \
    --memory "$MEM" ${CPUS:+--cpus "$CPUS"} --shm-size 1g -v remotion-data:/data/remotion \
    ${UPLOADS_MOUNT:+-v "$UPLOADS_MOUNT:/lc-uploads:ro" -e LC_UPLOADS_DIR=/lc-uploads} --restart unless-stopped "$1" >/dev/null
}
healthy() {
  for i in $(seq 1 30); do
    docker exec "$NAME" node -e "fetch('http://127.0.0.1:3700/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && return 0
    sleep 2
  done
  return 1
}
# a failed check: the previous version (image + settings) runs again, so users never get the broken one
rollback() {
  if [ "$PREV" != yes ]; then red "Əvvəlki versiya yoxdur, geri qayıtmaq mümkün deyil"; return; fi
  [ -f "$ENVF.prev" ] && cp "$ENVF.prev" "$ENVF"
  run_container "$NAME:previous"
  docker tag "$NAME:previous" "$NAME:latest"
  if healthy; then red "Yeni versiya yoxlamadan keçmədi — ƏVVƏLKİ VERSİYA geri qaytarıldı və işləyir"; else red "Əvvəlki versiya da başlamadı: docker logs $NAME"; fi
}
run_container "$NAME:latest"
OK=no
healthy && OK=yes
if [ "$OK" != yes ]; then docker logs --tail 40 "$NAME"; red "remotion-mcp başlamadı"; rollback; exit 1; fi
echo "Montaj yoxlaması (FFmpeg test videosu: yazı + keçid + səs)..."
docker exec "$NAME" sh -c 'set -e; d=/tmp/selftest; rm -rf $d; mkdir -p $d; printf "Velorafy — ə ğ ş ç ö ü ı" > $d/t.txt
ffmpeg -hide_banner -loglevel error -y -f lavfi -i color=c=0x101830:s=540x960:r=30:d=2 -f lavfi -i sine=f=330:d=2 \
  -vf "drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:textfile=$d/t.txt:fontsize=40:fontcolor=white:x=(w-text_w)/2:y=(h-text_h)/2,fade=t=in:d=0.4,format=yuv420p" \
  -c:v libx264 -preset veryfast -c:a aac -shortest $d/t.mp4
ffprobe -v error -show_entries format=duration -of csv=p=0 $d/t.mp4' || { red "FFmpeg test videosu alınmadı (yuxarıdakı xətaya bax)"; rollback; exit 1; }
docker exec "$NAME" rm -rf /tmp/selftest
green "OK — FFmpeg serverdə video montaj edir"
if grep -q '^BILLING_TIER_KEY=.\+' "$ENVF"; then
  # the pack check must work from inside the container (otherwise everyone would get Starter limits)
  T="$(docker exec "$NAME" node -e 'fetch(process.env.BILLING_TIER_URL+"?uid=__tier_check__",{headers:{"X-Studio-Key":process.env.BILLING_TIER_KEY}}).then(r=>r.text().then(t=>console.log(r.status,t))).catch(e=>console.log("ERR",e.message))' 2>&1)"
  case "$T" in
    200*tier*) green "OK — paket yoxlaması işləyir ($T)" ;;
    *) red "Paket yoxlaması işləmir: $T"; red "billing yenilənib? (python3 deploy/fix-billing-studio.py, sonra docker compose up -d --build)"; rollback; exit 1 ;;
  esac
else
  echo "Paket limitləri söndürülüb (billing açarı yoxdur): hamıya eyni limitlər."
fi

step "3/5 librechat.yaml"
STUDIO_SECRET="$SECRET" python3 "$REPO/deploy/lcyaml.py" "$YAML" add-studio || { restore; exit 1; }
check_yaml "$YAML" || { restore; exit 1; }
green "OK"

step "4/5 nginx"
python3 - "$NGINX_CONF" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()

def remove_location(prefix):
    global text
    while True:
        m = re.search(r"^[ \t]*(#[^\n]*\n[ \t]*)?location\s+(?:[=~^*]+\s*)?" + re.escape(prefix) + r"[^\n{]*\{", text, re.M)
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
    "location ^~ /remotion/files/ {",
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
if "client_max_body_size" not in text:
    # nginx allows 1 MB uploads by default: videos uploaded in the chat were refused before reaching LibreChat
    block = ind + "# remotion MCP: video uploads in the chat (LibreChat allows up to 512 MB)\n" + ind + "client_max_body_size 600m;\n\n" + block
    print("nginx: client_max_body_size 600m əlavə edildi (video yükləmə)")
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
if ! api_alive; then
  docker logs --tail 30 "$API_CONTAINER" 2>&1 | tail -30
  red "LibreChat-API yeni konfiqlə açılmadı — köhnə konfiq qaytarılır"
  restore
  docker exec "$NGINX_CONTAINER" nginx -s reload || true
  docker restart "$API_CONTAINER" >/dev/null
  api_alive && echo "LibreChat köhnə konfiqlə işləyir" || red "LibreChat köhnə konfiqlə də açılmadı: docker logs $API_CONTAINER"
  exit 1
fi
green "LibreChat-API işləyir"
L=""
for i in $(seq 1 40); do
  L="$(docker logs --since 3m "$API_CONTAINER" 2>&1 || true)"
  if grep -qi 'studio' <<<"$L"; then break; fi
  sleep 2
done
printf '%s\n' "$L" | grep -i 'studio' | tail -5 || true
CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 15 "$PUBLIC/files/000000000000000000000000/x" || true)"
if [ "$CODE" = "404" ]; then green "Public linklər işləyir ($PUBLIC/files/)"; else red "Public link yoxlaması alınmadı: HTTP $CODE (video linkləri açılmayacaq)"; exit 1; fi

step "Son: real yoxlama (bütün alətlər real API-lərlə, ən ucuz rejimdə)"
if [ -n "${SKIP_SMOKE:-}" ] || [ -z "$SMOKE_ID" ]; then
  echo "Keçildi (SKIP_SMOKE və ya istifadəçi ID-si yoxdur)"
elif docker exec -e SMOKE_USER_ID="$SMOKE_ID" "$NAME" node -e '
  // the check makes ~6 videos: earlier runs today must not use up the Starter daily limit
  const fs=require("fs"),f=(process.env.DATA_DIR||"/data/remotion")+"/counts.json",u=process.env.SMOKE_USER_ID;
  try{const c=JSON.parse(fs.readFileSync(f,"utf8"));for(const k of Object.keys(c.users||{}))if(k.startsWith(u+"\u0000"))delete c.users[k];fs.writeFileSync(f,JSON.stringify(c))}catch{}
' && docker exec -e SMOKE_USER_ID="$SMOKE_ID" "$NAME" node test/smoke.mjs; then
  green "Real yoxlama keçdi"
else
  rollback
  red "Real yoxlamada xəta: yuxarıdakı FAIL sətrlərini göndər"
  exit 1
fi

echo
green "Hazırdır: LibreChat → Agent → MCP Servers → studio"
echo "Köhnə məlumat həcmləri (media/studio faylları) silinməyib. Silmək üçün: docker volume ls"
echo "Geri qaytarmaq: cat $YAML.bak-remotion-$TS > $YAML && cat $NGINX_CONF.bak-remotion-$TS > $NGINX_CONF && docker exec $NGINX_CONTAINER nginx -s reload && docker restart $API_CONTAINER"
