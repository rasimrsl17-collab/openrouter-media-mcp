// Studio MCP as the throwaway Studio Mini id (run inside the remotion-mcp container, after e2e_billing.py setup):
// docker exec -i -w /app remotion-mcp node --input-type=module - < e2e_mcp.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const UID = '6b2600000000000000e2e001';
const c = new Client({ name: 'e2e', version: '1' });
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3700/mcp'), { requestInit: { headers: { 'x-api-key': process.env.MCP_SHARED_SECRET, 'x-user-id': UID } } }));
const call = async (name, args = {}) => { const r = await c.callTool({ name, arguments: args }); return (r.content || []).map((x) => x.text).join(' '); };
const short = (s) => s.replace(/https?:\/\/\S+/g, 'LINK').slice(0, 150);
const p = JSON.parse(await call('my_plan'));
console.log('my_plan', p.pack, p.longest_video_seconds, 'ai_media', p.ai_media, 'hd', p.hd_1080p);
for (const [t, a] of [['generate_image', { prompt: 'a red apple' }], ['generate_music', { prompt: 'calm piano' }], ['generate_speech', { text: 'Hello.' }], ['generate_video', { prompt: 'waves', duration: 4, wait_seconds: 1 }]]) {
  console.log(t, '->', /Studio Mini/.test(await call(t, a)) ? 'REFUSED (mini)' : 'NOT REFUSED');
}
console.log('make_video 70 s ->', short(await call('make_video', { scenes: [{ color: '#203040', seconds: 70, text: 'test' }], wait_seconds: 0 })));
let r = await call('make_video', { scenes: [{ color: '#203040', seconds: 55, text: 'Studio Mini test' }], wait_seconds: 200 });
let j = {}; try { j = JSON.parse(r); } catch {}
for (let i = 0; i < 20 && j.job_id && j.state !== 'done' && j.state !== 'failed'; i++) { j = JSON.parse(await call('job_status', { job_id: j.job_id, wait_seconds: 60 })); }
console.log('make_video 55 s ->', j.state, j.duration ?? j.seconds ?? '', j.url ? 'mp4 link ok' : short(r));
await c.close();
