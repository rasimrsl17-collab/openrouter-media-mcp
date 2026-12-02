#!/usr/bin/env bash
# Read-only: the tool names the studio MCP gives LibreChat right now.
API="${API_CONTAINER:-LibreChat-API}"
SECRET="$(grep -m1 '^MCP_SHARED_SECRET=' "$(cd "$(dirname "$0")/.." && pwd)/remotion-mcp.env" | cut -d= -f2-)"
docker exec -i -e S="$SECRET" "$API" node -e '
fetch("http://remotion-mcp:3700/mcp",{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream","x-api-key":process.env.S,"x-user-id":"diag"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/list",params:{}})})
.then(r=>r.text()).then(t=>{const l=t.split("\n").find(x=>x.startsWith("data:"))||t;const j=JSON.parse(l.replace(/^data:\s*/,""));const n=j.result.tools.map(x=>x.name);console.log(n.length+" alət:\n"+n.join("\n"))}).catch(e=>console.log("ERR",e.message))'
