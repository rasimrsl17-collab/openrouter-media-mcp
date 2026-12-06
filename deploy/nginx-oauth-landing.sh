#!/usr/bin/env bash
# After "Sign in with Google" the visitor landed on the landing page instead of the chat.
# Why: nginx shows the landing page on "/" unless a refreshToken cookie (or a Google referer) is present.
# LibreChat's refreshToken cookie is SameSite=Strict, so the browser does not send it on the redirect
# chain that starts at Google; the referer rule fails when Google redirects without showing a page.
# Fix: the OAuth callback also sets a short-lived SameSite=Lax cookie (velo_app); "/" treats it like refreshToken.
# Backup, config test, reload; on a failed test the backup is put back. Safe to run twice.
set -euo pipefail
CONF="${NGINX_CONF:-/root/LibreChat/nginx-ssl/default.conf}"
COOKIE_LINE='    if ($http_cookie ~* "(^|;\s*)refreshToken=[^;]") { set $velo_land 0; }'
LOC_LINE='    location /oauth/ {'

if grep -qF 'velo_app' "$CONF"; then echo "nginx: velo_app already in the config - nothing changed"; else
  [ "$(grep -cF -- "$COOKIE_LINE" "$CONF")" = 1 ] || { echo "nginx: the refreshToken line was not found exactly once - nothing changed"; exit 1; }
  [ "$(grep -cF -- "$LOC_LINE" "$CONF")" = 1 ] || { echo "nginx: 'location /oauth/ {' was not found exactly once - nothing changed"; exit 1; }
  C="$(docker ps --format '{{.Names}}' | grep -i nginx | head -1)"
  [ -n "$C" ] || { echo "nginx container not found - nothing changed"; exit 1; }

  B="$CONF.bak-oauth-$(date +%Y%m%d-%H%M%S)"
  cp -p "$CONF" "$B"
  python3 - "$CONF" "$COOKIE_LINE" "$LOC_LINE" <<'EOF'
import sys
p, cookie_line, loc_line = sys.argv[1:]
s = open(p).read()
MAP = ('# velo_app: set only on OAuth callbacks (Lax, so it also travels on the redirect chain from Google)\n'
       'map $uri $velo_cb_cookie {\n'
       '    default "";\n'
       '    ~^/oauth/[^/]+/callback "velo_app=1; Path=/; Max-Age=300; Secure; HttpOnly; SameSite=Lax";\n'
       '}\n\n')
s = s.replace(cookie_line,
              cookie_line + '\n    if ($http_cookie ~* "(^|;\\s*)velo_app=1") { set $velo_land 0; }', 1)
s = s.replace(loc_line, loc_line + '\n        add_header Set-Cookie $velo_cb_cookie;', 1)
open(p, "w").write(MAP + s)
EOF
  if docker exec "$C" nginx -t >/dev/null 2>&1; then
    docker exec "$C" nginx -s reload
    echo "OK - nginx patched and reloaded (backup: $B)"
  else
    cp -p "$B" "$CONF"
    docker exec "$C" nginx -t || true
    echo "nginx test failed - the old config is back, nothing changed"
    exit 1
  fi
fi

# --- checks (landing has no <div id="root">, the chat app has) ---
T="$(mktemp)"
page() { local code; code="$(curl -s -o "$T" -w '%{http_code}' "$@" https://velorafy.com/ || true)"
         echo "  $code, $(wc -c <"$T") bytes, chat-root=$(grep -c 'id="root"' "$T" || true)"; }
echo "no cookie (expect landing, chat-root=0):";          page
echo "velo_app cookie (expect chat, chat-root=1):";       page -H "Cookie: velo_app=1"
echo "refreshToken cookie (expect chat, chat-root=1):";   page -H "Cookie: refreshToken=x"
echo "OAuth callback must set the marker:"
curl -sI "https://velorafy.com/oauth/google/callback" | grep -i '^set-cookie: velo_app' || echo "  NO velo_app Set-Cookie on the callback"
echo "a normal page must NOT set it:"
curl -sI "https://velorafy.com/" | grep -i '^set-cookie: velo_app' && echo "  unexpected" || echo "  ok, none"
rm -f "$T"
