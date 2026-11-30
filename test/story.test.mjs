// End-to-end test of make_story_video: the whole animated story made by the server, with
// a quality check failing on purpose (a cut-off character) to prove the automatic retry.
// Run: node test/story.test.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { start, seen, startLitellm, customers, storyImages } from './mock-openrouter.js';

const MOCK_PORT = 4655;
const LL_PORT = 4656;
const MCP_PORT = 3599;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'story-'));
const mock = await start(MOCK_PORT);
const llMock = await startLitellm(LL_PORT);
customers.set('user-S', { spend: 0, max_budget: 100 });
customers.set('user-POOR', { spend: 0, max_budget: 0.05 });

const proc = spawn(process.execPath, ['src/index.js'], {
  env: {
    ...process.env,
    PORT: String(MCP_PORT),
    OPENROUTER_API_KEY: 'test-key',
    OPENROUTER_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    MCP_SHARED_SECRET: 'sekret',
    ALLOW_NO_AUTH: 'true',
    PUBLIC_BASE_URL: `http://127.0.0.1:${MCP_PORT}`,
    MEDIA_DIR: path.join(tmp, 'media'),
    STATE_DIR: path.join(tmp, 'state'),
    MUSIC_DIR: path.join(tmp, 'music'), // empty: music is generated
    LITELLM_URL: `http://127.0.0.1:${LL_PORT}`,
    LITELLM_CUSTOMER_KEY: 'cust-key',
    COST_MARKUP: '1.5',
    MAX_SHORT_SECONDS: '60',
    LONG_WAIT_SECONDS: '60',
    REVIDEO_URL: '', // built-in renderer here (the Revideo service has its own test)
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
proc.stdout.on('data', (d) => (logs += d));
proc.stderr.on('data', (d) => (logs += d));
for (let i = 0; i < 50 && !logs.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));

const connect = async (user) => {
  const c = new Client({ name: 'story-test', version: '1' });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${MCP_PORT}/mcp`), {
      requestInit: { headers: { 'x-api-key': 'sekret', 'x-user-id': user } },
    }),
  );
  return c;
};
const ok = (m) => console.log(`  ✓ ${m}`);

const plan = {
  title: 'Əli və daş',
  language: 'az',
  characters: [
    { id: 'ali', name: 'Əli', look: 'middle-aged farmer, moustache, flat cap, brown vest, blue trousers RETRYME' },
    { id: 'son', name: 'Oğlu', look: '12-year-old boy, red shirt, black trousers, white sneakers' },
  ],
  places: [{ id: 'field', look: 'a village field with one big grey stone in the middle' }],
  lines: [
    { text: 'STORYLINE Əli tarlaya gəldi.', place: 'field', actor: 'ali', action: 'walk_in_from_left' },
    { text: 'STORYLINE Ortada böyük bir daş vardı.', place: 'field', actor: 'ali', action: 'tremble' },
    { text: 'STORYLINE Ata, bu daşı çıxaraq!', place: 'field', speaker: 'son', with: ['ali'] },
    { text: 'STORYLINE Oğlu sevinclə tullandı.', place: 'field', actor: 'son', action: 'jump' },
  ],
  music: 'playful folk',
};

try {
  const c = await connect('user-S');

  // the plan is checked before anything is paid
  let r = await c.callTool({ name: 'make_story_video', arguments: { ...plan, lines: [...plan.lines.slice(0, 2), { text: 'x y', place: 'moon' }] } });
  assert.ok(r.isError && /place "moon" is not in places/.test(r.content[0].text), JSON.stringify(r));
  assert.equal(seen.filter((x) => x.path === '/images').length, 0, 'nothing generated for a bad plan');
  ok('a bad plan is refused with a precise reason before any spending');

  const poor = await connect('user-POOR');
  r = await poor.callTool({ name: 'make_story_video', arguments: plan });
  assert.ok(r.isError && /Not enough credit/.test(r.content[0].text), JSON.stringify(r));
  await poor.close();
  ok('credit is checked up front');

  const t0 = Date.now();
  r = await c.callTool({ name: 'make_story_video', arguments: plan });
  assert.ok(!r.isError, JSON.stringify(r));
  const jobId = r.content[0].text.match(/job_id: ([a-f0-9]{16})/)[1];
  r = await c.callTool({ name: 'make_story_video', arguments: plan });
  assert.ok(r.isError && /already being made/.test(r.content[0].text));
  for (let i = 0; i < 40; i++) {
    r = await c.callTool({ name: 'get_story_video', arguments: { job_id: jobId } });
    if (!/Still working/.test(r.content[0].text)) break;
  }
  const txt = r.content[0].text;
  assert.ok(!r.isError && /Video ready/.test(txt), txt + '\n' + logs.slice(-1500));
  assert.ok(r.content.some((x) => x.type === 'resource'), 'video player shown');
  ok(`story video finished in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  // quality checks and the automatic retry
  assert.ok(storyImages.includes('cut'), 'the first character try was cut off');
  assert.ok(/character Əli: good on try 2/.test(txt), txt);
  assert.ok(/talking face for Oğlu/.test(txt) && /final length/.test(txt) && /sound track present/.test(txt), txt);
  assert.deepEqual(
    storyImages.filter((x) => x !== 'cut').sort(),
    ['background', 'character', 'character', 'talk'],
    'one picture per character, one talking face (only Oğlu speaks), one background',
  );
  assert.ok(!/still picture|simpler motion|skipped/.test(txt), 'every scene animated, nothing skipped: ' + txt);
  ok('cut-off character detected and redrawn; talking face only for the speaker; checks reported');

  // the video itself: length follows the voice, with sound
  const url = txt.match(/(http\S+\.mp4)/)[1];
  const f = path.join(tmp, 'story.mp4');
  fs.writeFileSync(f, Buffer.from(await (await fetch(url)).arrayBuffer()));
  const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type:format=duration', '-of', 'json', f]).toString());
  const dur = Number(info.format.duration);
  assert.ok(Math.abs(dur - 4 * (1.4 + 0.3)) < 1.5, 'duration ' + dur);
  assert.ok(info.streams.some((s) => s.codec_type === 'audio'));
  // one speech request per line, music generated, one assembly
  assert.equal(seen.filter((x) => x.path === '/audio/speech').length, 4);
  assert.ok(seen.some((x) => x.path === '/chat/completions' && x.body?.modalities?.includes('audio')), 'music generated');
  ok(`video ${dur.toFixed(1)} s with sound: 4 voice lines, music, captions`);

  await c.close();
  console.log('\nSTORY TEST PASSED');
} catch (err) {
  console.error('FAILED:', err);
  console.error(logs.slice(-3000));
  process.exitCode = 1;
} finally {
  proc.kill();
  mock.close();
  llMock.close();
}
