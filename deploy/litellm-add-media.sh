#!/usr/bin/env bash
# Run on the LiteLLM server (BILLING-PLATFORMA). Adds the media models that LiteLLM can carry
# (3 picture models + 2 Lyria music models), restarts LiteLLM, creates the key the studio MCP uses,
# and checks that a picture and a music clip are billed through LiteLLM.
#
# Usage:  bash litellm-add-media.sh
# A re-run replaces the studio key (the old one stops working): paste the new one into install-remotion-mcp.sh.

set -uo pipefail
red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
step() { printf '\n\033[1m== %s\033[0m\n' "$*"; }

C="${LITELLM_CONTAINER:-$(docker ps --format '{{.Names}}' | grep -i litellm | grep -vi -e db -e postgres -e redis | head -1 || true)}"
CFG="${LITELLM_CONFIG:-$(grep -l '^model_list:' /opt/litellm/*.yaml /opt/litellm/*.yml 2>/dev/null | head -1 || true)}"
URL="${LITELLM_LOCAL_URL:-http://localhost:4000}"
[ -n "$C" ] || { red "LiteLLM konteyneri tapılmadı"; exit 1; }
[ -n "$CFG" ] && [ -f "$CFG" ] || { red "LiteLLM config faylı tapılmadı (/opt/litellm/*.yaml)"; exit 1; }
echo "Konteyner: $C   Config: $CFG"
MODELS='["recraft-v4.1-flash-v2","flux.2-klein-4b","seedream-5-0-flash","lyria-3-pro-preview","lyria-3-clip-preview"]'

healthy() {
  for i in $(seq 1 60); do
    curl -fs -m 3 "$URL/health/liveliness" >/dev/null 2>&1 && return 0
    sleep 2
  done
  return 1
}

step "1/5 Modellər config-ə əlavə edilir"
BAK="$CFG.bak-media-$(date +%Y%m%d-%H%M%S)"
cp -p "$CFG" "$BAK"
python3 - "$CFG" <<'PY' || { red "Config dəyişdirilmədi"; exit 1; }
import re, sys
path = sys.argv[1]
text = open(path, encoding="utf-8").read()
lines = text.split("\n")
start = next((i for i, l in enumerate(lines) if re.match(r"^model_list:\s*$", l)), None)
if start is None:
    sys.exit("XƏTA: 'model_list:' tapılmadı")
end = next((i for i in range(start + 1, len(lines)) if re.match(r"^[A-Za-z_]", lines[i])), len(lines))
section = "\n".join(lines[start + 1:end])
items = re.split(r"(?m)^(?=\s*- model_name:)", section)
key = None
for it in items:
    if re.search(r'model:\s*"?openrouter/', it):
        m = re.search(r"^\s+api_key:\s*(.+)$", it, re.M)
        if m:
            key = m.group(1).rstrip()
            break
if not key:
    sys.exit("XƏTA: openrouter modelində api_key tapılmadı")
first = re.search(r"(?m)^(\s*)- model_name:", section)
ind = first.group(1) if first else "  "
models = [
    ("recraft-v4.1-flash-v2", "recraft/recraft-v4.1-flash-v2", "image_generation"),
    ("flux.2-klein-4b", "black-forest-labs/flux.2-klein-4b", "image_generation"),
    ("seedream-5-0-flash", "bytedance-seed/seedream-5-0-flash", "image_generation"),
    ("lyria-3-pro-preview", "google/lyria-3-pro-preview", None),
    ("lyria-3-clip-preview", "google/lyria-3-clip-preview", None),
]
block = []
for name, target, mode in models:
    if re.search(rf'(?m)^\s*- model_name:\s*"?{re.escape(name)}"?\s*$', section):
        print(f"artıq var: {name}")
        continue
    block += [f'{ind}- model_name: "{name}"', f"{ind}  litellm_params:", f'{ind}    model: "openrouter/{target}"',
              f"{ind}    api_key: {key}", f"{ind}  model_info:"] + ([f"{ind}    mode: {mode}"] if mode else []) + \
             [f'{ind}    access_groups: ["media"]']
    print(f"əlavə edildi: {name}")
if block:
    # insert at the end of model_list (after its last non-empty line)
    last = end
    while last > start + 1 and not lines[last - 1].strip():
        last -= 1
    lines[last:last] = block
    open(path, "w", encoding="utf-8").write("\n".join(lines))
PY
# check the result with LiteLLM's own YAML parser before restarting anything
if ! docker exec -i "$C" python -c '
import sys, yaml, json
d = yaml.safe_load(sys.stdin)
names = {m.get("model_name") for m in d.get("model_list", [])}
missing = set(json.loads(sys.argv[1])) - names
if missing: sys.exit("çatışmır: " + ", ".join(sorted(missing)))
print("YAML OK, modellər:", len(names))
' "$MODELS" < "$CFG"; then
  cp -p "$BAK" "$CFG"; red "Config yoxlamadan keçmədi — köhnə config qaytarıldı, LiteLLM-ə toxunulmadı"; exit 1
fi
green "OK"

step "2/5 LiteLLM yenidən başladılır (chat 10-30 saniyə cavab verməyəcək)"
docker restart "$C" >/dev/null
if ! healthy; then
  red "LiteLLM açılmadı — köhnə config qaytarılır"
  cp -p "$BAK" "$CFG"; docker restart "$C" >/dev/null
  if healthy; then green "Köhnə config ilə LiteLLM yenidən işləyir"; else red "LiteLLM hələ də açılmır: docker logs --tail 80 $C"; fi
  exit 1
fi
green "OK — LiteLLM işləyir"

step "3/5 studio MCP üçün açar"
MK_RAW="$(grep -E '^\s+master_key:' "$CFG" | head -1 | sed -E 's/^\s+master_key:\s*//; s/^"//; s/"$//' || true)"
case "$MK_RAW" in
  os.environ/*) MK="$(docker exec "$C" printenv "${MK_RAW#os.environ/}" 2>/dev/null || true)" ;;
  *) MK="$MK_RAW" ;;
esac
[ -n "$MK" ] || { read -rs -p "LiteLLM master key: " MK; echo; }
auth() { printf 'Authorization: Bearer %s\n' "$1"; } # keys go in through a pipe, not the process list
curl -s -m 15 -X POST "$URL/key/delete" -H @<(auth "$MK") -H 'Content-Type: application/json' -d '{"key_aliases":["remotion-mcp"]}' >/dev/null 2>&1 || true
NEWKEY="$(curl -s -m 20 -X POST "$URL/key/generate" -H @<(auth "$MK") -H 'Content-Type: application/json' \
  -d "{\"key_alias\":\"remotion-mcp\",\"models\":$MODELS,\"max_budget\":30,\"budget_duration\":\"1d\",\"metadata\":{\"purpose\":\"studio MCP media (pictures, music)\"}}" |
  python3 -c 'import sys,json; print(json.load(sys.stdin).get("key",""))' 2>/dev/null || true)"
unset MK MK_RAW
[ -n "$NEWKEY" ] || { red "Açar yaradılmadı"; exit 1; }
green "Açar yaradıldı (gündəlik limit \$30). Kopyala — LibreChat serverində quraşdırma soruşanda yapışdıracaqsan:"
echo
echo "$NEWKEY"
echo

spend() {
  curl -s -m 10 "$URL/key/info" -H @<(auth "$NEWKEY") |
    python3 -c 'import sys,json; j=json.load(sys.stdin); print((j.get("info") or j).get("spend") or 0)' 2>/dev/null || echo "?"
}

step "4/5 Test: LiteLLM-dən bir şəkil (9:16) — xərc yazılırmı?"
S0="$(spend)"
curl -s -m 120 -X POST "$URL/v1/images/generations" -H @<(auth "$NEWKEY") -H 'Content-Type: application/json' \
  -d '{"model":"recraft-v4.1-flash-v2","prompt":"a red apple on a white table","n":1,"image_config":{"aspect_ratio":"9:16"}}' |
python3 -c '
import sys, json, base64, struct
try:
    j = json.load(sys.stdin)
except Exception as e:
    print("XƏTA: cavab oxunmadı", e); sys.exit(0)
d = (j.get("data") or [{}])[0]
if not d.get("b64_json"):
    print("XƏTA:", json.dumps(j)[:400]); sys.exit(0)
b = base64.b64decode(d["b64_json"])
w = h = None
if b[:8] == b"\x89PNG\r\n\x1a\n": w, h = struct.unpack(">II", b[16:24])
elif b[:4] == b"RIFF" and b[12:16] == b"VP8X": w = int.from_bytes(b[24:27], "little") + 1; h = int.from_bytes(b[27:30], "little") + 1
print("şəkil gəldi, ölçü:", f"{w}x{h}" if h else "jpeg/naməlum")'
sleep 3
S1="$(spend)"
echo "açarın xərci: $S0 -> $S1"

step "5/5 Test: LiteLLM-dən qısa musiqi (Lyria clip) — xərc yazılırmı?"
curl -s -N -m 180 -X POST "$URL/v1/chat/completions" -H @<(auth "$NEWKEY") -H 'Content-Type: application/json' \
  -d '{"model":"lyria-3-clip-preview","stream":true,"stream_options":{"include_usage":true},"modalities":["text","audio"],"audio":{"format":"mp3"},"messages":[{"role":"user","content":"10 second calm piano, instrumental"}]}' |
python3 -c '
import sys, json
n = 0
for line in sys.stdin:
    line = line.strip()
    if not line.startswith("data:") or line.endswith("[DONE]"): continue
    try:
        a = ((json.loads(line[5:]).get("choices") or [{}])[0].get("delta") or {}).get("audio") or {}
        n += len(a.get("data") or "")
    except Exception: pass
print("musiqi gəldi" if n else "XƏTA: musiqi gəlmədi", f"({n} simvol)")'
sleep 3
S2="$(spend)"
echo "açarın xərci: $S1 -> $S2"
echo
green "Bitdi. Bu nəticələri göndər (açarı yox)."
