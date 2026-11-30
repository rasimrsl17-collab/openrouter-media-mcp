#!/usr/bin/env bash
# Runs the studio MCP on its OWN server (not the LibreChat server), with HTTPS by Caddy.
# Expects /opt/velorafy/studio-mcp (the code) and /opt/velorafy/.env (copied from the LibreChat server).
#
# Usage (on the new server, as root):  bash /opt/velorafy/deploy/studio-standalone.sh studio.example.com

set -euo pipefail

DOMAIN="${1:-}"
BASE=/opt/velorafy
red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

[ -n "$DOMAIN" ] || { red "İstifadə: bash $0 studio.domen.com"; exit 1; }
[ -f "$BASE/studio-mcp/Dockerfile" ] || { red "$BASE/studio-mcp tapılmadı"; exit 1; }
[ -f "$BASE/.env" ] || { red "$BASE/.env tapılmadı"; exit 1; }

step "1/6 DNS yoxlanılır"
MYIP="$(curl -4 -s -m 10 https://api.ipify.org || true)"
DNSIP="$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}' || true)"
echo "Server IP: $MYIP   $DOMAIN → ${DNSIP:-yoxdur}"
if [ "$MYIP" != "$DNSIP" ]; then
  red "$DOMAIN hələ bu serverə yönəlməyib. DNS-də A qeydi: $DOMAIN → $MYIP əlavə et, 5-10 dəqiqə gözlə və yenidən işə sal."
  exit 1
fi
green "OK"

step "2/6 Swap (4 GB) və firewall"
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
if command -v ufw >/dev/null; then
  ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw --force enable >/dev/null
fi
green "OK"

step "3/6 Docker"
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi
docker network inspect studio >/dev/null 2>&1 || docker network create studio >/dev/null
green "OK"

step "4/6 studio image qurulur (5-10 dəqiqə)"
docker build -t studio-mcp "$BASE/studio-mcp"
# server-specific values override the copied LibreChat .env
grep -vE '^(PORT|PUBLIC_BASE_URL|LITELLM_URL|LITELLM_CUSTOMER_KEY)=' "$BASE/.env" > "$BASE/studio.env"
cat >> "$BASE/studio.env" <<EOF
PORT=3600
PUBLIC_BASE_URL=https://$DOMAIN
STUDIO_MAX_PARALLEL=2
REMOTION_CONCURRENCY=3
EOF
chmod 600 "$BASE/.env" "$BASE/studio.env"
docker rm -f studio-mcp >/dev/null 2>&1 || true
docker run -d --name studio-mcp --network studio \
  --env-file "$BASE/studio.env" \
  --memory 6g --shm-size 1g \
  -v studio-data:/data/studio \
  --restart unless-stopped studio-mcp >/dev/null
OK=no
for i in $(seq 1 40); do
  if docker exec studio-mcp python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:3600/health',timeout=3)" 2>/dev/null; then OK=yes; break; fi
  sleep 2
done
if [ "$OK" != yes ]; then docker logs --tail 30 studio-mcp; red "studio başlamadı"; exit 1; fi
green "OK"

step "5/6 HTTPS (Caddy)"
mkdir -p "$BASE/caddy"
cat > "$BASE/caddy/Caddyfile" <<EOF
$DOMAIN {
	encode gzip
	@allowed path /mcp /mcp/* /files/* /health
	handle @allowed {
		reverse_proxy studio-mcp:3600 {
			flush_interval -1
			transport http {
				read_timeout 20m
				write_timeout 20m
			}
		}
	}
	respond 404
}
EOF
docker rm -f studio-caddy >/dev/null 2>&1 || true
docker run -d --name studio-caddy --network studio -p 80:80 -p 443:443 \
  -v "$BASE/caddy/Caddyfile:/etc/caddy/Caddyfile:ro" -v caddy-data:/data -v caddy-config:/config \
  --restart unless-stopped caddy:2 >/dev/null
green "OK"

step "6/6 Yoxlama"
for i in $(seq 1 30); do
  BODY="$(curl -s -m 10 "https://$DOMAIN/health" || true)"
  if [[ "$BODY" == *'"ok":true'* ]]; then break; fi
  sleep 3
done
echo "$BODY"
if [[ "$BODY" == *'"remotion":true'* ]]; then
  green "Hazırdır: https://$DOMAIN/mcp"
  echo "İndi LibreChat serverində: bash /root/LibreChat/openrouter-media-mcp/deploy/connect-studio.sh $DOMAIN"
else
  red "HTTPS cavabı gözlənilən kimi deyil. Bax: docker logs studio-caddy ; docker logs studio-mcp"
  exit 1
fi
