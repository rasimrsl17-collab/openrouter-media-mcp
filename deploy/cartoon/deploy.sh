#!/usr/bin/env bash
# Puts the cartoon queue (remotion-mcp/cartoon.js) live: backups, new image, env, nginx route for the PC worker.
# usage: bash deploy/cartoon/deploy.sh <librechat-user-id[,more]> [worker-token-sha256]
#        bash deploy/cartoon/deploy.sh --token <worker-token-sha256>     (later: only set the worker token hash)
#        bash deploy/cartoon/deploy.sh --rollback
set -euo pipefail
LC=/root/LibreChat; REPO=$LC/openrouter-media-mcp; ENVF=$REPO/remotion-mcp.env; NGX=$LC/nginx-ssl/default.conf
BK=/root/backup-2026-12-16-cartoon; NAME=remotion-mcp; OLD_IMG=remotion-mcp:limits
run() { # $1 image
  docker rm -f $NAME >/dev/null 2>&1 || true
  docker run -d --init --name $NAME --network librechat_default --env-file "$ENVF" --memory 5g --shm-size 1g \
    -v remotion-data:/data/remotion -v $LC/uploads:/lc-uploads:ro -e LC_UPLOADS_DIR=/lc-uploads --restart unless-stopped "$1" >/dev/null
}
healthy() { for i in $(seq 1 30); do docker exec $NAME node -e "fetch('http://127.0.0.1:3700/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && return 0; sleep 2; done; return 1; }
setenv() { grep -v "^$1=" "$ENVF" > "$ENVF.new" || true; echo "$1=$2" >> "$ENVF.new"; chmod 600 "$ENVF.new"; mv "$ENVF.new" "$ENVF"; }

if [ "${1:-}" = "--rollback" ]; then
  cp $BK/remotion-mcp.env "$ENVF"; cp $BK/default.conf "$NGX"
  run remotion-mcp:before-cartoon && healthy && docker exec LibreChat-NGINX nginx -s reload && echo "ROLLED BACK"; exit 0
fi
if [ "${1:-}" = "--token" ]; then
  [[ "${2:-}" =~ ^[0-9a-f]{64}$ ]] || { echo "need a 64-hex sha256"; exit 1; }
  setenv CARTOON_WORKER_TOKEN_SHA256 "$2"; run remotion-mcp:cartoon; healthy && echo "TOKEN SET, healthy"; exit 0
fi
if [ "${1:-}" = "--update" ]; then  # new code: rebuild the image from the branch and restart (env and nginx stay)
  cd $REPO && git fetch -q origin && git checkout -q claude/cartoon-render && git pull -q --ff-only
  docker build -q -t remotion-mcp:cartoon $REPO/remotion-mcp && run remotion-mcp:cartoon
  if healthy; then echo "UPDATED, healthy"; else echo "NOT HEALTHY, going back"; run remotion-mcp:before-cartoon; fi; exit 0
fi
if [ "${1:-}" = "--package" ]; then  # worker package for the PC, served only through the one-time setup link
  cd $REPO && git fetch -q origin && git checkout -q claude/cartoon-render && git pull -q --ff-only
  git archive --format=tar.gz -o /tmp/worker-package.tar.gz HEAD cartoon remotion-mcp/cartoon-plan.mjs
  docker exec $NAME mkdir -p /data/remotion/cartoon && docker cp /tmp/worker-package.tar.gz $NAME:/data/remotion/cartoon/worker-package.tar.gz
  rm -f /tmp/worker-package.tar.gz; echo "PACKAGE READY $(git rev-parse --short HEAD)"; exit 0
fi
if [ "${1:-}" = "--setup-new" ]; then  # makes a one-time setup code here, keeps only its hash, prints the code once (for the owner)
  CODE=$(openssl rand -base64 30 | tr '+/' '-_' | tr -d '=\n'); EXP=$(( ($(date +%s) + ${2:-48} * 3600) * 1000 ))
  SHA=$(printf %s "$CODE" | sha256sum | cut -c1-64)
  docker exec $NAME node -e "require('fs').writeFileSync('/data/remotion/cartoon/setup.json', JSON.stringify({sha:'$SHA',expires:$EXP}), {mode:0o600})"
  echo "One-time setup code (works once, until $(date -d @$(( EXP / 1000 )) -u +%F' '%H:%MZ)):"; echo "$CODE"; exit 0
fi
if [ "${1:-}" = "--setup-off" ]; then docker exec $NAME rm -f /data/remotion/cartoon/setup.json; echo "SETUP LINK OFF"; exit 0; fi
if [ "${1:-}" = "--setup" ]; then  # one-time setup link: give the SHA-256 of the code, not the code; valid N hours (default 48)
  [[ "${2:-}" =~ ^[0-9a-f]{64}$ ]] || { echo "need a 64-hex sha256"; exit 1; }
  EXP=$(( ($(date +%s) + ${3:-48} * 3600) * 1000 ))
  docker exec $NAME node -e "require('fs').writeFileSync('/data/remotion/cartoon/setup.json', JSON.stringify({sha:'$2',expires:$EXP}), {mode:0o600})"
  echo "SETUP LINK ON until $(date -d @$(( EXP / 1000 )) -u +%F' '%H:%MZ)"; exit 0
fi
USERS="${1:?librechat user id}"; SHA="${2:-}"

mkdir -p $BK && chmod 700 $BK
[ -f $BK/remotion-mcp.env ] || cp -p "$ENVF" $BK/remotion-mcp.env
[ -f $BK/default.conf ] || cp -p "$NGX" $BK/default.conf
docker inspect $NAME > $BK/container.json
docker image inspect remotion-mcp:before-cartoon >/dev/null 2>&1 || docker tag $OLD_IMG remotion-mcp:before-cartoon
echo "backups in $BK, image remotion-mcp:before-cartoon"

cd $REPO && git fetch -q origin && git checkout -q claude/cartoon-render && git pull -q --ff-only
docker build -q -t remotion-mcp:cartoon $REPO/remotion-mcp

setenv CARTOON_USERS "$USERS"
[ -n "$SHA" ] && setenv CARTOON_WORKER_TOKEN_SHA256 "$SHA"
run remotion-mcp:cartoon
if ! healthy; then echo "NEW IMAGE NOT HEALTHY, going back"; docker logs --tail 30 $NAME; cp $BK/remotion-mcp.env "$ENVF"; run remotion-mcp:before-cartoon; healthy && echo "old image running"; exit 1; fi
echo "remotion-mcp:cartoon healthy"

if ! grep -q "/remotion/cartoon/worker/" "$NGX"; then
python3 - "$NGX" <<'PY'
import re, sys
p = sys.argv[1]; t = open(p).read()
m = re.search(r"^([ \t]*)# remotion MCP: rendered videos\n", t, re.M) or re.search(r"^([ \t]*)location \^~ /remotion/files/", t, re.M)
if not m: sys.exit("no /remotion/files/ block found")
i = m.group(1)
b = "\n".join(i + l if l else l for l in [
 "# cartoon render worker on the owner's PC (own token; uploads finished videos)",
 "location ^~ /remotion/cartoon/worker/ {",
 "    resolver 127.0.0.11 valid=10s;",
 "    set $remotion_up http://remotion-mcp:3700;",
 "    rewrite ^/remotion(/cartoon/worker/.*)$ $1 break;",
 "    proxy_pass $remotion_up;",
 "    proxy_set_header Host $host;",
 "    client_max_body_size 900m;",
 "    proxy_request_buffering off;",
 "    proxy_read_timeout 600s;",
 "    proxy_send_timeout 600s;",
 "}", "", ""])
t = t[:m.start()] + b + t[m.start():]
open(p, "w").write(t); print("nginx: /remotion/cartoon/worker/ added")
PY
  if ! docker exec LibreChat-NGINX nginx -t; then cp $BK/default.conf "$NGX"; echo "nginx test failed, restored"; exit 1; fi
  docker exec LibreChat-NGINX nginx -s reload
fi
sleep 1
echo "worker route without token (expect 401): $(curl -s -o /dev/null -w '%{http_code}' https://velorafy.com/remotion/cartoon/worker/next)"
echo "DONE"
