#!/usr/bin/env bash
# Starts Chrome for Remotion with all traffic (except localhost, where Remotion serves the bundle) sent through
# the egress filter in server.js, which refuses internal addresses. Remotion's own proxy switches are dropped.
args=()
for a in "$@"; do
  case "$a" in
    --no-proxy-server | --proxy-server=* | --proxy-bypass-list=* | --proxy-pac-url=*) ;;
    *) args+=("$a") ;;
  esac
done
exec "${REMOTION_CHROME_REAL:?REMOTION_CHROME_REAL is not set}" "${args[@]}" \
  --proxy-server="http://127.0.0.1:${EGRESS_PORT:-3701}" \
  --force-webrtc-ip-handling-policy=disable_non_proxied_udp
