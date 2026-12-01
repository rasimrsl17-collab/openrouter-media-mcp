#!/usr/bin/env bash
# Run on the LiteLLM server (BILLING-PLATFORMA). Adds the media models that LiteLLM can carry
# (3 picture models + 2 Lyria music models), restarts LiteLLM, creates the key the remotion MCP uses,
# and tests one picture through LiteLLM.
#
# Usage:  bash litellm-add-media.sh        (safe to run again)

set -euo pipefail
red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

C="${LITELLM_CONTAINER:-$(docker ps --format '{{.Names}}' | grep -i litellm | grep -vi -e db -e postgres -e redis | head -1)}"
CFG="${LITELLM_CONFIG:-$(grep -l '^model_list:' /opt/litellm/*.yaml /opt/litellm/*.yml 2>/dev/null | head -1)}"
URL="${LITELLM_LOCAL_URL:-http://localhost:4000}"
[ -n "$C" ] || { red "LiteLLM konteyneri tapılmadı"; exit 1; }
[ -f "$CFG" ] || { red "LiteLLM config faylı tapılmadı (/opt/litellm/*.yaml)"; exit 1; }
echo "Konteyner: $C   Config: $CFG"

step "1/4 Modellər config-ə əlavə edilir"
cp -p "$CFG" "$CFG.bak-media-$(date +%Y%m%d-%H%M%S)"
python3 - "$CFG" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
m = re.search(r"^\s+api_key:\s*(.+)$", text, re.M)
if not m:
    sys.exit("XƏTA: config-də api_key tapılmadı")
key = m.group(1).rstrip()
models = [
    ("recraft-v4.1-flash-v2", "recraft/recraft-v4.1-flash-v2", "image_generation"),
    ("flux.2-klein-4b", "black-forest-labs/flux.2-klein-4b", "image_generation"),
    ("seedream-5-0-flash", "bytedance-seed/seedream-5-0-flash", "image_generation"),
    ("lyria-3-pro-preview", "google/lyria-3-pro-preview", None),
    ("lyria-3-clip-preview", "google/lyria-3-clip-preview", None),
]
block = []
for name, target, mode in models:
    if re.search(rf'^\s+- model_name:\s*"?{re.escape(name)}"?\s*$', text, re.M):
        print(f"artıq var: {name}")
        continue
    block += [f'  - model_name: "{name}"', "    litellm_params:", f'      model: "openrouter/{target}"', f"      api_key: {key}",
              "    model_info:"] + ([f"      mode: {mode}"] if mode else []) + ['      access_groups: ["media"]']
    print(f"əlavə edildi: {name}")
if block:
    s = re.search(r"^(litellm_settings|general_settings|router_settings):", text, re.M)
    ins = "\n".join(block) + "\n"
    if s:
        text = text[: s.start()].rstrip("\n") + "\n" + ins + "\n" + text[s.start():]
    else:
        text = text.rstrip("\n") + "\n" + ins
    open(path, "w", encoding="utf-8").write(text)
PY
green "OK"

step "2/4 LiteLLM yenidən başladılır (chat 10-30 saniyə cavab verməyəcək)"
docker restart "$C" >/dev/null
OK=no
for i in $(seq 1 60); do
  if curl -fs -m 3 "$URL/health/liveliness" >/dev/null 2>&1; then OK=yes; break; fi
  sleep 2
done
[ "$OK" = yes ] || { red "LiteLLM açılmadı. Bax: docker logs --tail 50 $C"; exit 1; }
green "OK — LiteLLM işləyir"

step "3/4 remotion MCP üçün açar yaradılır"
MK_RAW="$(grep -E '^\s+master_key:' "$CFG" | head -1 | sed -E 's/^\s+master_key:\s*//; s/^"//; s/"$//' || true)"
case "$MK_RAW" in
  os.environ/*) MK="$(docker exec "$C" printenv "${MK_RAW#os.environ/}" || true)" ;;
  *) MK="$MK_RAW" ;;
esac
[ -n "$MK" ] || { read -s -p "LiteLLM master key: " MK; echo; }
curl -s -m 15 -X POST "$URL/key/delete" -H "Authorization: Bearer $MK" -H 'Content-Type: application/json' \
  -d '{"key_aliases":["remotion-mcp"]}' >/dev/null 2>&1 || true
NEWKEY="$(curl -s -m 20 -X POST "$URL/key/generate" -H "Authorization: Bearer $MK" -H 'Content-Type: application/json' -d '{
  "key_alias": "remotion-mcp",
  "models": ["recraft-v4.1-flash-v2", "flux.2-klein-4b", "seedream-5-0-flash", "lyria-3-pro-preview", "lyria-3-clip-preview"],
  "max_budget": 30, "budget_duration": "1d",
  "metadata": {"purpose": "remotion MCP media (pictures, music)"}
}' | python3 -c 'import sys,json; print(json.load(sys.stdin).get("key",""))')"
unset MK MK_RAW
[ -n "$NEWKEY" ] || { red "Açar yaradılmadı"; exit 1; }
green "OK — açar yaradıldı (gündəlik limit \$30)"

step "4/4 Test: LiteLLM-dən bir şəkil (9:16)"
curl -s -m 120 -X POST "$URL/v1/images/generations" -H "Authorization: Bearer $NEWKEY" -H 'Content-Type: application/json' \
  -d '{"model":"recraft-v4.1-flash-v2","prompt":"a red apple on a white table","n":1,"image_config":{"aspect_ratio":"9:16"}}' |
python3 -c '
import sys, json, base64, struct
j = json.load(sys.stdin)
d = (j.get("data") or [{}])[0]
if not d.get("b64_json"):
    print("XƏTA:", json.dumps(j)[:400]); sys.exit(1)
b = base64.b64decode(d["b64_json"])
w = h = None
if b[:8] == b"\x89PNG\r\n\x1a\n": w, h = struct.unpack(">II", b[16:24])
elif b[:4] == b"RIFF" and b[12:16] == b"VP8X": w = int.from_bytes(b[24:27], "little") + 1; h = int.from_bytes(b[27:30], "little") + 1
print("OK — şəkil gəldi, ölçü:", f"{w}x{h}" if w else "naməlum", "| xərc:", (j.get("usage") or {}).get("cost"))'

echo
green "Hazırdır. Bu açarı kopyala, LibreChat serverində quraşdırma soruşanda yapışdıracaqsan:"
echo "$NEWKEY"
