#!/usr/bin/env bash
# Studio Mini $1 pack live (2026-12-19): backups, studio MCP image from claude/cartoon-render (mini tier), billing patch.
# usage: bash deploy.sh            (backups + MCP + billing)
#        bash deploy.sh --rollback (old MCP image + env, old billing files, rebuild billing)
set -euo pipefail
LC=/root/LibreChat; REPO=$LC/openrouter-media-mcp; ENVF=$REPO/remotion-mcp.env; NAME=remotion-mcp
BK=/root/backup-2026-12-19-mini; B=/root/billing
run() {
  docker rm -f $NAME >/dev/null 2>&1 || true
  docker run -d --init --name $NAME --network librechat_default --env-file "$ENVF" --memory 5g --shm-size 1g \
    -v remotion-data:/data/remotion -v $LC/uploads:/lc-uploads:ro -e LC_UPLOADS_DIR=/lc-uploads --restart unless-stopped "$1" >/dev/null
}
healthy() { for i in $(seq 1 30); do docker exec $NAME node -e "fetch('http://127.0.0.1:3700/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && return 0; sleep 2; done; return 1; }
setenv() { grep -v "^$1=" "$ENVF" > "$ENVF.new" || true; echo "$1=$2" >> "$ENVF.new"; chmod 600 "$ENVF.new"; mv "$ENVF.new" "$ENVF"; }
billing_up() { cd $B && docker compose build -q && docker compose up -d >/dev/null; for i in $(seq 1 30); do docker exec billing python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8000/billing/pricing',timeout=5)" >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }

if [ "${1:-}" = "--rollback" ]; then
  cp $BK/remotion-mcp.env "$ENVF"; run remotion-mcp:before-mini; healthy && echo "MCP: old image running"
  for f in main.py pricing.html languages_data.py legal.py; do cp $BK/$f $B/$f; done
  billing_up && echo "BILLING: old files running"; exit 0
fi

mkdir -p $BK
for f in main.py pricing.html languages_data.py legal.py .env; do cp -p $B/$f $BK/ 2>/dev/null || true; done
cp -p "$ENVF" $BK/remotion-mcp.env
docker exec chat-mongodb mongoexport -d LibreChat -c agents --quiet > $BK/agents.json
docker exec chat-mongodb mongoexport -d LibreChat -c skills --quiet > $BK/skills.json || true
OLD_IMG=$(docker inspect -f '{{.Config.Image}}' $NAME)
docker image inspect remotion-mcp:before-mini >/dev/null 2>&1 || docker tag "$OLD_IMG" remotion-mcp:before-mini
BIMG=$(docker inspect -f '{{.Config.Image}}' billing)
docker image inspect billing-billing:backup-20261219-mini >/dev/null 2>&1 || docker tag "$BIMG" billing-billing:backup-20261219-mini
echo "BACKUPS in $BK (agents $(wc -l < $BK/agents.json) lines), images remotion-mcp:before-mini ($OLD_IMG), billing-billing:backup-20261219-mini"

# studio MCP
cd $REPO && git fetch -q origin && git checkout -q claude/cartoon-render && git pull -q --ff-only
echo "MCP code $(git rev-parse --short HEAD)"
docker build -q -t remotion-mcp:mini $REPO/remotion-mcp >/dev/null && docker tag remotion-mcp:mini remotion-mcp:cartoon
setenv TRIAL_KINDS ""
run remotion-mcp:mini
if ! healthy; then echo "NEW MCP NOT HEALTHY, going back"; docker logs --tail 30 $NAME; cp $BK/remotion-mcp.env "$ENVF"; run remotion-mcp:before-mini; healthy && echo "old MCP running"; exit 1; fi
echo "MCP remotion-mcp:mini healthy"
docker exec $NAME node -e "import('./tiers.js').then(t=>console.log('tiers', Object.keys(t.TIERS).join(','), t.TIERS.mini.video_seconds))"

# billing
cd $B && python3 patch_mini.py --apply
if billing_up; then echo "BILLING healthy"; else echo "BILLING NOT HEALTHY, going back"; for f in main.py pricing.html languages_data.py legal.py; do cp $BK/$f $B/$f; done; billing_up && echo "old billing running"; exit 1; fi
docker exec billing python -c "import main;print('plan1', main.PLANS['1']['usd'], main.PLANS['1']['credit'], main.MINI_IN_TOKENS, main.MINI_OUT_TOKENS, main._mini_models())"
echo DONE
