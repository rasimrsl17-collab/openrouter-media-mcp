# Shared checks for the deploy scripts (sourced). Needs: API_CONTAINER, red().

# librechat.yaml check with LibreChat's own parser and its own config schema (the same check LibreChat runs at
# start; a failure there makes LibreChat exit). Falls back to PyYAML + a null check when the schema is missing.
check_yaml() {
  local out
  if out="$(docker exec -i -w /app "$API_CONTAINER" node -e '
const yaml = require("js-yaml");
const obj = yaml.load(require("fs").readFileSync(0, "utf8"));
let schema;
try { schema = require("librechat-data-provider").configSchema; } catch { console.log("NO_SCHEMA"); process.exit(0); }
const r = schema.safeParse(obj);
if (!r.success) { console.error(JSON.stringify(r.error.issues.slice(0, 5), null, 1)); process.exit(1); }
console.log("SCHEMA_OK");
' < "$1" 2>/tmp/yamlerr)"; then
    case "$out" in
      *SCHEMA_OK*) echo "librechat.yaml: LibreChat-in öz yoxlamasından keçdi"; return 0 ;;
      *NO_SCHEMA*) echo "librechat.yaml: sintaksis düzgündür (LibreChat sxemi tapılmadı, null yoxlanır)" ;;
    esac
  elif ! grep -q "Cannot find module 'js-yaml'" /tmp/yamlerr; then
    red "librechat.yaml yoxlamadan keçmədi:"; head -40 /tmp/yamlerr
    return 1
  fi
  python3 - "$1" <<'PY' || { red "librechat.yaml yoxlamadan keçmədi"; return 1; }
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
bad = [k for k in ("mcpServers", "mcpSettings") if k in d and d[k] is None]
bad += [f"mcpSettings.{k}" for k, v in (d.get("mcpSettings") or {}).items() if v is None]
bad += [f"mcpServers.{k}" for k, v in (d.get("mcpServers") or {}).items() if v is None]
if bad:
    sys.exit("boş (null) açarlar: " + ", ".join(bad))
PY
}

# true when LibreChat-API is running and answers /health (waits up to ~2 minutes)
api_alive() {
  local i
  for i in $(seq 1 40); do
    if [ "$(docker inspect -f '{{.State.Running}}' "$API_CONTAINER" 2>/dev/null)" = true ] &&
      docker exec "$API_CONTAINER" sh -c 'node -e "fetch(\"http://127.0.0.1:\"+(process.env.PORT||3080)+\"/health\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"' 2>/dev/null; then
      return 0
    fi
    sleep 3
  done
  return 1
}
