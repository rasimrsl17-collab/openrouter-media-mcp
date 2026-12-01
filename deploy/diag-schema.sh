#!/usr/bin/env bash
# Read-only: asks the studio MCP for the create_project schema from inside LibreChat-API (the way LibreChat sees it)
# and validates the arguments the agent sent with the same validator LangChain uses.
set -u
API="${API_CONTAINER:-LibreChat-API}"
ENVF="${ENVF:-$(cd "$(dirname "$0")/.." && pwd)/remotion-mcp.env}"
SECRET="$(grep -m1 '^MCP_SHARED_SECRET=' "$ENVF" | cut -d= -f2-)"
docker exec -i -w /app -e S="$SECRET" "$API" node - <<'JS'
const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-api-key': process.env.S, 'x-user-id': 'diag' };
(async () => {
  const t = await (await fetch('http://remotion-mcp:3700/mcp', { method: 'POST', headers, body })).text();
  const line = t.split('\n').find((l) => l.startsWith('data:')) || t;
  const j = JSON.parse(line.replace(/^data:\s*/, ''));
  const s = j.result.tools.find((x) => x.name === 'create_project').inputSchema;
  console.log('SCHEMA', JSON.stringify(s));
  const args = { name: 'bean-and-co-promo', width: 1080, height: 1920, fps: 30, duration_seconds: 10 };
  let lib = null;
  try { lib = require('@librechat/api'); } catch (e) { console.log('no @librechat/api:', e.message); }
  let norm = s;
  if (lib?.normalizeJsonSchema) norm = lib.normalizeJsonSchema(lib.resolveJsonSchemaRefs(s));
  console.log('NORMALIZED', JSON.stringify(norm));
  for (const m of ['@cfworker/json-schema']) {
    try {
      const { Validator } = require(m);
      console.log('VALIDATE', JSON.stringify(new Validator(norm).validate(args)));
    } catch (e) { console.log('no', m, e.message); }
  }
  try { console.log('LIBRECHAT', require('/app/package.json').version); } catch {}
})().catch((e) => console.log('ERR', e.message));
JS
