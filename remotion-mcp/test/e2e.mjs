// Acts like the agent: create a project, write code with an error, read the error, fix it,
// look at a still, render the video, check the mp4. Needs the server running (see run-local.sh).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const URL_ = process.env.MCP_URL || 'http://127.0.0.1:3711/mcp';
const ASSETS = process.env.ASSETS || 'http://127.0.0.1:8766';
const connect = async (headers) => {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(URL_), { requestInit: { headers } }));
  return c;
};
let n = 0;
const ok = (m) => console.log(`ok ${++n} - ${m}`);
const json = (r) => JSON.parse(r.content[0].text);
const call = async (c, name, args) => c.callTool({ name, arguments: args }, undefined, { timeout: 900000 });

// auth
const bad = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'nope' }, body: '{}' });
assert.equal(bad.status, 401);
const probe = await fetch(URL_, { method: 'GET' });
assert.equal(probe.status, 405);
ok('wrong key refused (401), GET probe gets 405 (no OAuth challenge)');

const c = await connect({ 'x-api-key': 'testsecret', 'x-user-id': 'user-1' });
const names = (await c.listTools()).tools.map((t) => t.name).sort();
assert.deepEqual(names, ['cancel_job', 'check_project', 'create_project', 'credit_status', 'generate_image', 'generate_music', 'generate_speech', 'generate_video', 'get_media_info', 'job_status', 'list_projects', 'read_file', 'remotion_guide', 'render_still', 'render_video', 'write_files']);
ok('tools: ' + names.join(', '));

const guide = (await call(c, 'remotion_guide', {})).content[0].text;
assert.match(guide, /useCurrentFrame/);
ok('guide readable');

const p = json(await call(c, 'create_project', { name: 'Coffee Ad', width: 1080, height: 1920, duration_seconds: 6 }));
const pid = p.project_id;
assert.match(pid, /^coffee-ad-[0-9a-f]{6}$/);
ok('project created ' + pid);

let r = await call(c, 'write_files', { project_id: pid, files: [{ path: '../server.js', content: 'x' }] });
assert.ok(r.isError);
r = await call(c, 'write_files', { project_id: pid, files: [{ path: 'src/../../x.tsx', content: 'x' }] });
assert.ok(r.isError);
ok('writing outside src/ refused');

// 1st try: a typo (wrong import name) -> check must report it
await call(c, 'write_files', {
  project_id: pid,
  files: [
    {
      path: 'src/Root.tsx',
      content: `import {Composition} from 'remotion';
import {Main} from './Main';
export const RemotionRoot = () => <Composition id="Main" component={Main} width={1080} height={1920} fps={30} durationInFrames={180} />;
`,
    },
    {
      path: 'src/Main.tsx',
      content: `import {AbsoluteFill, Img, useCurrentFrom} from 'remotion';
export const Main = () => { const f = useCurrentFrom(); return <AbsoluteFill><Img src="${ASSETS}/photo.png" /></AbsoluteFill>; };
`,
    },
  ],
});
r = await call(c, 'check_project', { project_id: pid });
let v = json(r);
assert.equal(v.state, 'done', JSON.stringify(v));
assert.ok(v.result.type_errors.some((e) => /useCurrentFrom/.test(e)), JSON.stringify(v.result));
ok('check_project reports the type error: ' + v.result.type_errors[0].slice(0, 120));

// 2nd try: real scene code (photo with zoom, title with spring, transition, captions, music)
const MAIN = `import {AbsoluteFill, Audio, Img, interpolate, spring, useCurrentFrame, useVideoConfig, Sequence} from 'remotion';
import {TransitionSeries, linearTiming} from '@remotion/transitions';
import {fade} from '@remotion/transitions/fade';
const fontFamily = 'DejaVu Sans, sans-serif'; // no internet in the test sandbox (Google Fonts need it)

const Photo = () => {
  const f = useCurrentFrame();
  const scale = interpolate(f, [0, 90], [1, 1.15], {extrapolateRight: 'clamp'});
  return <AbsoluteFill><Img src="${ASSETS}/photo.png" style={{width: '100%', height: '100%', objectFit: 'cover', transform: \`scale(\${scale})\`}} /></AbsoluteFill>;
};
const Title = ({text}: {text: string}) => {
  const f = useCurrentFrame();
  const {fps} = useVideoConfig();
  const s = spring({frame: f, fps, config: {damping: 200}});
  return <AbsoluteFill style={{justifyContent: 'center', alignItems: 'center', backgroundColor: '#1b120c'}}>
    <div style={{fontFamily, fontSize: 140, fontWeight: 800, color: '#f4d9b0', transform: \`translateY(\${(1 - s) * 80}px)\`, opacity: s}}>{text}</div>
  </AbsoluteFill>;
};
export const Main = () => (
  <AbsoluteFill>
    <TransitionSeries>
      <TransitionSeries.Sequence durationInFrames={75}><Title text="EMBER ROAST" /></TransitionSeries.Sequence>
      <TransitionSeries.Transition presentation={fade()} timing={linearTiming({durationInFrames: 15})} />
      <TransitionSeries.Sequence durationInFrames={120}><Photo /></TransitionSeries.Sequence>
    </TransitionSeries>
    <Sequence from={90}><AbsoluteFill style={{justifyContent: 'flex-end', alignItems: 'center', paddingBottom: 300}}>
      <div style={{fontFamily, fontSize: 64, color: 'white', backgroundColor: 'rgba(0,0,0,.5)', padding: '10px 24px', borderRadius: 12}}>Small batch. Big flavor.</div>
    </AbsoluteFill></Sequence>
    <Audio src="${ASSETS}/music.mp3" volume={0.5} />
  </AbsoluteFill>
);
`;
await call(c, 'write_files', { project_id: pid, files: [{ path: 'src/Main.tsx', content: MAIN }] });
v = json(await call(c, 'check_project', { project_id: pid }));
assert.equal(v.state, "done", JSON.stringify(v).slice(0, 2500));
assert.equal(v.result.ok, true, JSON.stringify(v.result));
assert.deepEqual(v.result.type_errors, []);
assert.equal(v.result.compositions[0].seconds, 6);
ok('fixed code passes check: ' + JSON.stringify(v.result.compositions[0]));

r = await call(c, 'render_still', { project_id: pid, frame: 30 });
v = json(r);
assert.equal(v.result.ok, true, JSON.stringify(v));
assert.ok(r.content.some((x) => x.type === 'image'));
fs.writeFileSync('/tmp/rm_still.jpg', Buffer.from(r.content.find((x) => x.type === 'image').data, 'base64'));
ok('still returned as an image the model can see + link ' + v.result.url);

const media = json(await call(c, 'get_media_info', { url: `${ASSETS}/music.mp3` }));
assert.ok(media.seconds > 1 && media.has_audio, JSON.stringify(media));
ok('get_media_info: ' + JSON.stringify(media));

r = await call(c, 'render_video', { project_id: pid, wait_seconds: 5 });
v = json(r);
assert.ok(['queued', 'running', 'done'].includes(v.state));
const again = await call(c, 'render_video', { project_id: pid, wait_seconds: 0 });
assert.ok(again.isError && /still running/.test(again.content[0].text));
ok('second job while one runs is refused');
while (v.state === 'queued' || v.state === 'running') v = json(await call(c, 'job_status', { job_id: v.job_id, wait_seconds: 30 }));
assert.equal(v.state, 'done', JSON.stringify(v));
const mp4 = '/tmp/rm_video.mp4';
fs.writeFileSync(mp4, Buffer.from(await (await fetch(v.result.video)).arrayBuffer()));
const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', mp4]));
const vs = info.streams.find((s) => s.codec_type === 'video');
assert.equal(vs.width, 1080);
assert.equal(vs.height, 1920);
assert.ok(info.streams.some((s) => s.codec_type === 'audio'));
assert.ok(Math.abs(Number(info.format.duration) - 6) < 0.3, info.format.duration);
ok(`video rendered: ${v.result.video} ${info.format.duration}s 1080x1920 with audio`);
execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-ss', '4', '-i', mp4, '-frames:v', '1', '/tmp/rm_frame4.png']);

// other user cannot see the job / project
const c2 = await connect({ 'x-api-key': 'testsecret', 'x-user-id': 'user-2' });
assert.ok((await call(c2, 'job_status', { job_id: v.job_id })).isError);
assert.ok((await call(c2, 'check_project', { project_id: pid })).isError);
ok("another user cannot use this user's project or job");

// sources are not public
const src = v.result.video.replace(/out\/[^/]+$/, 'src/Main.tsx');
assert.equal((await fetch(src)).status, 404);
ok('project source files are not served');

// too long a video is refused
await call(c, 'write_files', { project_id: pid, files: [{ path: 'src/Root.tsx', content: `import {Composition} from 'remotion';
import {Main} from './Main';
export const RemotionRoot = () => <Composition id="Main" component={Main} width={1080} height={1920} fps={30} durationInFrames={30 * 400} />;
` }] });
v = json(await call(c, 'render_video', { project_id: pid, wait_seconds: 120 }));
while (v.state === 'queued' || v.state === 'running') v = json(await call(c, 'job_status', { job_id: v.job_id, wait_seconds: 30 }));
assert.equal(v.state, 'failed');
assert.match(v.result.error, /longer than the limit/);
ok('400 s composition refused: ' + v.result.error);

// agent code cannot import files outside its own project (other users' files, the ledger)
await call(c, 'write_files', { project_id: pid, files: [{ path: 'src/Leak.ts', content: "import x from '../../../../../ledger.json';\nexport default x;\n" },
  { path: 'src/index.ts', content: "import {registerRoot} from 'remotion';\nimport {RemotionRoot} from './Root';\nimport './Leak';\nregisterRoot(RemotionRoot);\n" }] });
fs.writeFileSync('/tmp/rm-data/ledger.json', JSON.stringify({ pending: { secret: 1 } }));
v = json(await call(c, 'check_project', { project_id: pid }));
assert.equal(v.result.ok, false);
assert.match(v.result.error, /outside the project/);
ok('import of a file outside the project is blocked');

// the video's code cannot reach internal addresses (here: this machine's private IP); public/local media still load
const inner = process.env.PRIVATE_URL;
if (inner) {
  await call(c, 'write_files', { project_id: pid, files: [
    { path: 'src/Leak.ts', content: 'export default 1;\n' },
    { path: 'src/index.ts', content: "import {registerRoot} from 'remotion';\nimport {RemotionRoot} from './Root';\nregisterRoot(RemotionRoot);\n" },
    { path: 'src/Root.tsx', content: `import {Composition} from 'remotion';\nimport {Probe} from './Probe';\nexport const RemotionRoot = () => <Composition id="Main" component={Probe} width={540} height={960} fps={30} durationInFrames={30} />;\n` },
    { path: 'src/Probe.tsx', content: `import {useEffect, useState} from 'react';
import {AbsoluteFill, continueRender, delayRender} from 'remotion';
export const Probe = () => {
  const [t, setT] = useState('...');
  const [h] = useState(() => delayRender());
  useEffect(() => { fetch('${inner}').then((r) => r.text()).then((x) => setT('OPEN:' + x)).catch(() => setT('BLOCKED')).finally(() => continueRender(h)); }, []);
  return <AbsoluteFill style={{background: t.startsWith('OPEN') ? '#ff0000' : '#00ff00', fontSize: 60}}><div id="r">{t}</div></AbsoluteFill>;
};
` },
  ] });
  const still = await call(c, 'render_still', { project_id: pid, frame: 0 });
  const img = still.content.find((x) => x.type === 'image');
  assert.ok(img, still.content[0].text);
  fs.writeFileSync('/tmp/rm_probe.jpg', Buffer.from(img.data, 'base64'));
  const px = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', '/tmp/rm_probe.jpg', '-vf', 'format=rgb24,crop=1:1:10:200', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  const expectOpen = process.env.EXPECT_OPEN === '1';
  assert.ok(expectOpen ? px[0] > 200 && px[1] < 60 : px[1] > 200 && px[0] < 60, `pixel ${[...px]}`);
  ok(expectOpen ? 'control run: internal address reachable without the filter (OPEN)' : 'internal address blocked for the video code (BLOCKED)');
  const mi = await call(c, 'get_media_info', { url: inner });
  assert.ok(mi.isError && /internal address/.test(mi.content[0].text), mi.content[0].text);
  ok('get_media_info refuses internal addresses');
}

console.log(`ALL ${n} CHECKS PASSED`);
process.exit(0);
