#!/usr/bin/env bash
# Give a user credit without a payment (a gift / bonus). The balance on the billing page rises by exactly that amount.
#   bash deploy/grant-credit.sh <email or user_id> <usd>
#   bash deploy/grant-credit.sh --find <email>          -> only prints the user id
# Notes: the user must already have a paid pack (a free-plan user is refused, nothing changes). A gift does not
# change the Studio pack (Starter / Pro / Business come from paid credit). Check afterwards: bash deploy/credit-audit.sh <user_id>
set -euo pipefail
NAME="${NAME:-remotion-mcp}"
API="${LIBRECHAT_API:-}"

find_uid() {  # email -> LibreChat user id (MongoDB)
  local email="$1" mongo db
  [[ "$email" =~ ^[A-Za-z0-9._%+@-]+$ ]] || { echo "ERROR: unusual characters in the email" >&2; return 1; }
  [ -n "$API" ] || for n in $(docker ps --format '{{.Names}}'); do docker exec "$n" test -d /app/api/server 2>/dev/null && API="$n"; done
  mongo="$(docker ps --format '{{.Names}} {{.Image}}' | awk 'tolower($0) ~ /mongo/ {print $1; exit}')"
  [ -n "$API" ] && [ -n "$mongo" ] || { echo "ERROR: LibreChat or MongoDB container not found (docker ps)" >&2; return 1; }
  db="$(docker exec "$API" printenv MONGO_URI | sed -E 's#^[^/]*//[^/]*/([^/?]+).*#\1#')"
  docker exec "$mongo" mongosh --quiet "$db" --eval "const u=db.users.findOne({email:'${email,,}'},{_id:1}); print(u?u._id.toString():'')"
}

if [ "${1:-}" = "--find" ]; then
  uid="$(find_uid "${2:?email}")"; [ -n "$uid" ] && echo "$uid" || { echo "no user with that email"; exit 1; }
  exit 0
fi

WHO="${1:?usage: grant-credit.sh <email or user_id> <usd>}"
USD="${2:?usage: grant-credit.sh <email or user_id> <usd>}"
if [[ "$WHO" == *@* ]]; then
  UID_="$(find_uid "$WHO")"
  [ -n "$UID_" ] || { echo "ERROR: no user with the email $WHO"; exit 1; }
  echo "email $WHO -> user id $UID_"
else
  UID_="$WHO"
fi
docker exec "$NAME" node grant-credit.mjs "$UID_" "$USD"
