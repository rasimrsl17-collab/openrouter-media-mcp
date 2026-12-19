// The tool calls that showed red errors in the 19 Dec Studio chat, against the live MCP (a throwaway id).
// docker exec -i -w /app remotion-mcp node --input-type=module - < check_errors.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const c = new Client({ name: 'e', version: '1' });
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3700/mcp'), { requestInit: { headers: { 'x-api-key': process.env.MCP_SHARED_SECRET, 'x-user-id': 'errcheck-1219' } } }));
const call = async (name, args) => { const r = await c.callTool({ name, arguments: args }); return { err: Boolean(r.isError), t: (r.content || []).map((x) => x.text).join(' ').replace(/https?:\/\/\S+/g, 'LINK').replace(/\s+/g, ' ') }; };
let r = await call('find_stock', { query: 'floor heating pipes', orientation: 'horizontal' });
console.log('find_stock empty -> isError', r.err, '|', r.t.slice(0, 110));
r = await call('map_lookup', { region_of: { match: ['Ottoman Empire'], year: 1300 }, lookup_year: 1300 });
console.log('region_of 1300 -> isError', r.err, '|', r.t.slice(0, 220));
r = await call('map_lookup', { lookup_year: 1300 });
console.log('lookup_year only ->', /"hint"/.test(r.t) ? 'has hint' : 'NO hint', 'isError', r.err);
r = await call('cartoon_status', {});
console.log('cartoon_status (not a cartoon user) -> isError', r.err, '|', r.t.slice(0, 80));
await c.close();
