// Real routing test: the Studio model with the Studio instructions and the real studio tool schemas gets an
// "animation" request; we record which tools it calls, run its make_animation call on the live MCP and measure the video.
// Run inside the remotion-mcp container:  LLM_URL=... LLM_KEY=... MODEL=... node route_test.mjs instructions.txt "prompt"
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [, , insFile, prompt] = process.argv;
const UID = process.env.TEST_UID || '6b00000000000000a11e2e01';
const c = new Client({ name: 'route', version: '1' });
await c.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3700/mcp'),
  { requestInit: { headers: { 'x-api-key': process.env.MCP_SHARED_SECRET, 'x-user-id': UID } } }));
const all = (await c.listTools()).tools;
const tools = all.map((t) => ({ type: 'function', function: { name: t.name, description: t.description.slice(0, 1000), parameters: t.inputSchema } }));
const messages = [{ role: 'system', content: fs.readFileSync(insFile, 'utf8') }, { role: 'user', content: prompt }];
const called = [];
let video = null;
for (let step = 0; step < 8 && !video; step++) {
  const t0 = Date.now();
  const res = await fetch(`${process.env.LLM_URL}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.LLM_KEY}` },
    body: JSON.stringify({ model: process.env.MODEL, messages, tools, temperature: 0.3 }),
  }).then((r) => r.json());
  const m = res.choices?.[0]?.message;
  if (!m) { console.log('LLM error', JSON.stringify(res).slice(0, 300)); break; }
  messages.push(m);
  const tc = m.tool_calls || [];
  console.log(`step ${step}: ${((Date.now() - t0) / 1000).toFixed(1)} s, tools: ${tc.map((x) => x.function.name).join(', ') || '(none, text: ' + (m.content || '').slice(0, 120).replace(/\n/g, ' ') + ')'}`);
  if (!tc.length) break;
  for (const x of tc) {
    called.push(x.function.name);
    let args = {};
    try { args = JSON.parse(x.function.arguments || '{}'); } catch {}
    let out;
    if (['make_animation', 'job_status', 'my_plan'].includes(x.function.name)) {
      if (x.function.name === 'make_animation') {
        fs.writeFileSync('/tmp/route-spec.json', JSON.stringify(args));
        console.log(`  make_animation: ${args.scenes?.length} scenes, ${args.scenes?.reduce((n, s) => n + s.seconds, 0)} s, ${args.scenes?.reduce((n, s) => n + (s.items?.length || 0), 0)} items, format ${args.format || 'default'}`);
      }
      const t1 = Date.now();
      const r = await c.callTool({ name: x.function.name, arguments: args });
      out = r.content.find((y) => y.type === 'text')?.text || '';
      console.log(`  -> ${r.isError ? 'ERROR ' : ''}${((Date.now() - t1) / 1000).toFixed(0)} s ${out.slice(0, 160).replace(/\n/g, ' ')}`);
      try {
        const j = JSON.parse(out);
        const url = j.result?.url || j.url;
        if (j.state === 'done' && url) video = url;
      } catch {}
    } else {
      out = JSON.stringify({ ok: false, note: 'not run in this test' });
    }
    messages.push({ role: 'tool', tool_call_id: x.id, content: out });
  }
}
console.log('TOOLS CALLED: ' + called.join(' > '));
console.log('USED STOCK OR AI PICTURES: ' + called.some((n) => ['find_stock', 'generate_image', 'generate_video'].includes(n)));
if (video) {
  const f = `/data/remotion/users/${video.split('/users/')[1] || ''}`;
  console.log('VIDEO: ' + video.split('/').pop());
  process.env.VIDEO_FILE = f;
}
process.exit(0);
