#!/usr/bin/env bash
# Connects LibreChat to a studio MCP running on another server (see studio-standalone.sh).
# Usage (on the LibreChat server):  bash openrouter-media-mcp/deploy/connect-studio.sh studio.example.com

set -euo pipefail

DOMAIN="${1:-}"
LC_DIR="${LC_DIR:-/root/LibreChat}"
API_CONTAINER="${API_CONTAINER:-LibreChat-API}"
YAML="${YAML:-$LC_DIR/librechat.yaml}"
ENV="$LC_DIR/openrouter-media-mcp/.env"
red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }

[ -n "$DOMAIN" ] || { red "İstifadə: bash $0 studio.domen.com"; exit 1; }
SECRET="$(grep -E '^MCP_SHARED_SECRET=' "$ENV" | tail -1 | cut -d= -f2-)"
[ "${#SECRET}" -ge 32 ] || { red "$ENV: MCP_SHARED_SECRET yoxdur"; exit 1; }

BODY="$(curl -s -m 15 "https://$DOMAIN/health" || true)"
[[ "$BODY" == *'"ok":true'* ]] || { red "https://$DOMAIN/health cavab vermir: $BODY"; exit 1; }
CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 15 -X POST "https://$DOMAIN/mcp" -H 'X-API-Key: yanlis' -H 'Content-Type: application/json' -d '{}' || true)"
[ "$CODE" = "401" ] || { red "Açarsız giriş bağlı deyil (HTTP $CODE) — dayandırıldı"; exit 1; }

TS="$(date +%Y%m%d-%H%M%S)"
cp -p "$YAML" "$YAML.bak-studio-$TS"
python3 - "$YAML" "$SECRET" "$DOMAIN" <<'PY'
import re, sys
path, secret, domain = sys.argv[1:4]
text = open(path, encoding="utf-8").read()
url = f"https://{domain}/mcp"
block = [
    "  studio:",
    "    type: streamable-http",
    f"    url: {url}",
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
lines = text.split("\n")
start = next((i for i, l in enumerate(lines) if re.match(r"^  studio:\s*$", l)), None)
if start is not None:  # replace the old studio block (e.g. a local one)
    end = start + 1
    while end < len(lines) and (lines[end].startswith("    ") or not lines[end].strip()):
        end += 1
    lines[start:end] = block
    print("mcpServers.studio yeniləndi")
else:
    idx = [i for i, l in enumerate(lines) if re.match(r"^mcpServers:\s*(#.*)?$", l)]
    if len(idx) != 1:
        sys.exit("XƏTA: librechat.yaml-da bir 'mcpServers:' tapılmadı")
    lines[idx[0] + 1: idx[0] + 1] = block
    print("mcpServers.studio əlavə edildi")
text = "\n".join(lines)
lines = text.split("\n")
al = [i for i, l in enumerate(lines) if re.match(r"^\s+allowedAddresses:\s*$", l)]
if al and f'"{domain}"' not in text:
    ind = re.match(r"^(\s*)", lines[al[0] + 1]).group(1) if al[0] + 1 < len(lines) else "    "
    lines.insert(al[0] + 1, f'{ind}- "{domain}"')
    text = "\n".join(lines)
    print(f"allowedAddresses-ə {domain} əlavə edildi")
with open(path, "r+", encoding="utf-8") as f:
    f.seek(0); f.write(text); f.truncate()
PY
if python3 -c "import yaml" 2>/dev/null; then
  python3 -c "import yaml,sys; yaml.safe_load(open(sys.argv[1]))" "$YAML" || { cat "$YAML.bak-studio-$TS" > "$YAML"; red "YAML xətası — geri qaytarıldı"; exit 1; }
fi
docker restart "$API_CONTAINER" >/dev/null
echo "LibreChat yenidən başladılır..."
for i in $(seq 1 30); do
  L="$(docker logs --since 2m "$API_CONTAINER" 2>&1 || true)"
  if [[ "$L" == *"studio"* ]]; then break; fi
  sleep 2
done
printf '%s\n' "$L" | grep -i studio | tail -4 || true
green "Hazırdır: Agent → MCP Servers → studio"
echo "Geri qaytarmaq: cat $YAML.bak-studio-$TS > $YAML && docker restart $API_CONTAINER"
