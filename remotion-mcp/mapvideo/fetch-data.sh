#!/bin/sh
# Downloads the map data for render.py into $1 (used by the Dockerfile, once per image build).
# Pinned to fixed commits and checked against data.sha256, so a build always gets the same files.
#   hb/  historical-basemaps by Andre Ourednik, GPL-3.0 (https://github.com/aourednik/historical-basemaps)
#   ne/  Natural Earth 1:50m, public domain (https://www.naturalearthdata.com)
set -eu
OUT="$1"
LIST="$(dirname "$0")/data.sha256"
HB=https://raw.githubusercontent.com/aourednik/historical-basemaps/2bc211ee968eef5706857a171e68c199ae47c80f
NE=https://raw.githubusercontent.com/nvkelso/natural-earth-vector/ca96624a56bd078437bca8184e78163e5039ad19/geojson
mkdir -p "$OUT/hb" "$OUT/ne"
while read -r _ f; do
  case "$f" in
    hb/LICENSE) url="$HB/LICENSE" ;;
    hb/*) url="$HB/geojson/${f#hb/}" ;;
    ne/*) url="$NE/${f#ne/}" ;;
    *) echo "unknown entry $f" >&2; exit 1 ;;
  esac
  curl -fsSL --retry 4 --retry-delay 3 -o "$OUT/$f" "$url"
done < "$LIST"
cp "$LIST" "$OUT/data.sha256"
cd "$OUT" && sha256sum -c --quiet data.sha256
echo "map data ok: $(ls hb | wc -l) files in hb, $(ls ne | wc -l) in ne"
