// Times a 60 s and a 180 s (the longest allowed) 720p 9:16 map video as a throwaway id (starter limits, no media cost).
// docker exec -i -w /app remotion-mcp node --input-type=module - < time_map.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const c = new Client({ name: 't', version: '1' });
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3700/mcp'), { requestInit: { headers: { 'x-api-key': process.env.MCP_SHARED_SECRET, 'x-user-id': 'timing-test-1219' } } }));
const call = async (name, args = {}) => { const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 600000 }); return (r.content || []).map((x) => x.text).join(' '); };
const L = JSON.parse(await call('map_lookup', { query: 'mongol', from_year: 1200, to_year: 1300 }));
const names = JSON.stringify(L).match(/"name":"([^"]*Mongol[^"]*)"/i);
const match = names ? [names[1]] : ['Mongol Empire'];
for (const seconds of [60, 180]) {
  const t0 = Date.now();
  let j = JSON.parse(await call('make_map_video', { title: 'Test', start_year: 1206, end_year: 1279, match, seconds, format: '9:16', quality: '720p', wait_seconds: 240 }));
  while (j.job_id && (j.state === 'queued' || j.state === 'running')) j = JSON.parse(await call('job_status', { job_id: j.job_id, wait_seconds: 240 }));
  console.log(`map ${seconds}s video: ${j.state} in ${Math.round((Date.now() - t0) / 1000)} s`, j.error ? String(j.error).slice(0, 120) : '');
}
await c.close();
