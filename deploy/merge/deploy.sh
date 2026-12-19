#!/usr/bin/env bash
# Studio + Cartoon in one agent (2026-12-19): MCP lists the cartoon tools for every account (only CARTOON_USERS can use them).
# usage: bash deploy.sh | bash deploy.sh --rollback
set -euo pipefail
LC=/root/LibreChat; REPO=$LC/openrouter-media-mcp; ENVF=$REPO/remotion-mcp.env; NAME=remotion-mcp
run() {
  docker rm -f $NAME >/dev/null 2>&1 || true
  docker run -d --init --name $NAME --network librechat_default --env-file "$ENVF" --memory 5g --shm-size 1g \
    -v remotion-data:/data/remotion -v $LC/uploads:/lc-uploads:ro -e LC_UPLOADS_DIR=/lc-uploads --restart unless-stopped "$1" >/dev/null
}
healthy() { for i in $(seq 1 30); do docker exec $NAME node -e "fetch('http://127.0.0.1:3700/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && return 0; sleep 2; done; return 1; }
busy() { docker exec $NAME node -e "fetch('http://127.0.0.1:3700/health').then(r=>r.json()).then(j=>process.exit(j.running||j.queued?0:1)).catch(()=>process.exit(1))"; }
if [ "${1:-}" = "--rollback" ]; then run remotion-mcp:before-merge; healthy && echo "ROLLED BACK"; exit 0; fi
if busy; then echo "MCP has running/queued jobs, try again later"; exit 1; fi
OLD_IMG=$(docker inspect -f '{{.Config.Image}}' $NAME)
docker image inspect remotion-mcp:before-merge >/dev/null 2>&1 || docker tag "$OLD_IMG" remotion-mcp:before-merge
cd $REPO && git fetch -q origin && git checkout -q claude/cartoon-render && git pull -q --ff-only && echo "code $(git rev-parse --short HEAD)"
docker build -q -t remotion-mcp:merge $REPO/remotion-mcp >/dev/null && docker tag remotion-mcp:merge remotion-mcp:cartoon
run remotion-mcp:merge
if ! healthy; then echo "NOT HEALTHY, going back"; docker logs --tail 20 $NAME; run remotion-mcp:before-merge; healthy && echo "old image running"; exit 1; fi
echo "remotion-mcp:merge healthy (before: $OLD_IMG -> remotion-mcp:before-merge)"
