#!/usr/bin/env bash
# nginx: send /ru, /es, /pt, /fr, /de, /it, /ja, /ko (and /<code>/...) to the billing app, like /az and /tr.
# Backup, config test, reload; on a failed test the backup is put back.
set -euo pipefail
CONF="${NGINX_CONF:-/root/LibreChat/nginx-ssl/default.conf}"
NEW="ru|es|pt|fr|de|it|ja|ko"
OLD_LINE='|chatgpt-plus-fiyati|az)$|^/(az|tr)/ {'
NEW_LINE="|chatgpt-plus-fiyati|az|$NEW)\$|^/(az|tr|$NEW)/ {"

if grep -qF "|az|$NEW)" "$CONF"; then echo "nginx: languages already added"; exit 0; fi
[ "$(grep -cF -- "$OLD_LINE" "$CONF")" = 1 ] || { echo "nginx: the /az location line was not found exactly once - nothing changed"; exit 1; }
C="$(docker ps --format '{{.Names}}' | grep -i nginx | head -1)"
[ -n "$C" ] || { echo "nginx container not found - nothing changed"; exit 1; }

B="$CONF.bak-lang-$(date +%Y%m%d-%H%M%S)"
cp -p "$CONF" "$B"
python3 - "$CONF" "$OLD_LINE" "$NEW_LINE" <<'EOF'
import sys
p, old, new = sys.argv[1:]
s = open(p).read()
open(p, "w").write(s.replace(old, new, 1))
EOF
if docker exec "$C" nginx -t >/dev/null 2>&1; then
  docker exec "$C" nginx -s reload
  echo "OK - nginx sends the new language pages to billing (backup: $B)"
else
  cp -p "$B" "$CONF"
  docker exec "$C" nginx -t || true
  echo "nginx test failed - the old config is back, nothing changed"
  exit 1
fi
