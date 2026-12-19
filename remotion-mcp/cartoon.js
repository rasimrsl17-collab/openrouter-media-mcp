// Cartoon shorts rendered on the owner's own PC.
// Studio's model writes a spec (narration lines + shot types, or short scene code) -> queued here ->
// the worker on the PC pulls it over HTTPS with its own narrow token, renders it on the GPU and uploads the mp4.
// The worker token can only: take the next job, report progress or failure, upload that job's video.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { SHOT_TYPES, checkCustom, checkSpec } from './cartoon-plan.mjs';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const USERS = env('CARTOON_USERS', '').split(',').map((s) => s.trim()).filter(Boolean); // LibreChat user ids allowed to use it
const TOKEN_SHA = env('CARTOON_WORKER_TOKEN_SHA256', '').toLowerCase(); // only the hash of the worker token is kept on the server
const MAX_MB = Number(env('CARTOON_MAX_MB', '800'));
const MAX_QUEUED = Number(env('CARTOON_MAX_QUEUED', '6'));
const STALE_MIN = Number(env('CARTOON_STALE_MINUTES', '45'));

export const cartoonAllowed = (uid) => Boolean(uid) && USERS.includes(uid);

let DIR, JOBS_FILE, STATS_FILE, lastPoll = 0;
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const write = (f, v) => { const t = `${f}.${process.pid}.tmp`; fs.writeFileSync(t, JSON.stringify(v, null, 1), { mode: 0o600 }); fs.renameSync(t, f); };
const jobs = () => read(JOBS_FILE, []);
const save = (list) => write(JOBS_FILE, list.slice(-300));
const stat = (k, n = 1) => { const s = read(STATS_FILE, {}); s[k] = (s[k] || 0) + n; write(STATS_FILE, s); };
const pub = (j) => ({
  job_id: j.id, title: j.spec?.title, status: j.status, stage: j.progress?.stage, percent: j.progress?.pct,
  queued_at: new Date(j.created).toISOString(), ...(j.url ? { url: j.url } : {}), ...(j.error ? { error: j.error } : {}),
  ...(j.render_seconds ? { render_seconds: j.render_seconds } : {}), ...(j.report?.custom_failed?.length ? { scene_code_replaced: j.report.custom_failed } : {}),
});
function pcState() {
  if (!lastPoll) return 'The render PC has not checked in since the server started; the video starts when the PC and its worker are on.';
  const m = Math.round((Date.now() - lastPoll) / 60000);
  return m <= 2 ? 'The render PC is online.' : `The render PC last checked in ${m} min ago; the video starts when it is on again.`;
}
function reclaim(list) {
  const now = Date.now();
  for (const j of list) {
    if (j.status === 'rendering' && now - (j.touched || j.started) > STALE_MIN * 60000) {
      j.attempts = (j.attempts || 0) + 1;
      if (j.attempts >= 2) Object.assign(j, { status: 'failed', error: 'the render PC stopped answering during this render twice' });
      else Object.assign(j, { status: 'queued', progress: null });
    }
  }
  return list;
}

// ---------------------------------------------------------------- worker routes

const sha256 = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const sameHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
// worker token hash: from the env, or the file the one-time setup link writes
const tokenSha = () => TOKEN_SHA || (() => { try { return fs.readFileSync(path.join(DIR, 'worker-token.sha256'), 'utf8').trim().toLowerCase(); } catch { return ''; } })();
function workerAuth(req, res, next) {
  const m = /^Bearer\s+(\S{20,200})$/.exec(String(req.get('authorization') || ''));
  const TOKEN = tokenSha();
  if (!TOKEN || !m) return res.status(401).send('unauthorized');
  const got = Buffer.from(sha256(m[1]));
  const want = Buffer.from(TOKEN);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(401).send('unauthorized');
  lastPoll = Date.now();
  next();
}
const jobOf = (req, res) => {
  const list = jobs(), j = list.find((x) => x.id === req.params.id && x.status === 'rendering');
  if (!j) { res.status(404).send('no such running job'); return [list, null]; }
  return [list, j];
};

export function mountCartoon(app, { dataDir, mediaDir, fileUrl }) {
  DIR = path.join(dataDir, 'cartoon');
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  JOBS_FILE = path.join(DIR, 'jobs.json');
  STATS_FILE = path.join(DIR, 'stats.json');

  // one-time setup link for the render PC: setup.json {sha (of the code), expires} is written on the server by the owner's admin.
  // GET .../package.tar.gz serves the worker package; POST .../token makes the worker token once, keeps only its hash and ends the link.
  const setupOk = (code) => {
    const st = read(path.join(DIR, 'setup.json'), null);
    return Boolean(st && /^[A-Za-z0-9_-]{24,100}$/.test(String(code)) && Date.now() < Number(st.expires) && sameHex(sha256(code), String(st.sha)));
  };
  app.get('/cartoon/worker/setup/:code/package.tar.gz', (req, res) => {
    const f = path.join(DIR, 'worker-package.tar.gz');
    if (!setupOk(req.params.code) || !fs.existsSync(f)) return res.status(404).send('not found');
    res.set('Content-Type', 'application/gzip'); fs.createReadStream(f).pipe(res);
  });
  app.post('/cartoon/worker/setup/:code/token', (req, res) => {
    if (!setupOk(req.params.code)) return res.status(404).send('not found');
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(DIR, 'worker-token.sha256'), sha256(token), { mode: 0o600 });
    fs.rmSync(path.join(DIR, 'setup.json'), { force: true });
    res.set('Cache-Control', 'no-store').type('text/plain').send(token);
  });

  app.get('/cartoon/worker/next', workerAuth, (req, res) => {
    const list = reclaim(jobs());
    const j = list.find((x) => x.status === 'queued');
    if (!j) { save(list); return res.status(204).end(); }
    Object.assign(j, { status: 'rendering', started: Date.now(), touched: Date.now(), progress: { stage: 'starting', pct: 1 } });
    save(list);
    res.json({ id: j.id, spec: j.spec });
  });
  app.post('/cartoon/worker/:id/progress', workerAuth, (req, res) => {
    const [list, j] = jobOf(req, res);
    if (!j) return;
    const b = req.body || {};
    j.progress = { stage: String(b.stage || '').slice(0, 30), pct: Math.max(0, Math.min(100, Number(b.pct) || 0)) };
    j.touched = Date.now();
    save(list);
    res.json({ ok: true });
  });
  app.post('/cartoon/worker/:id/fail', workerAuth, (req, res) => {
    const [list, j] = jobOf(req, res);
    if (!j) return;
    Object.assign(j, { status: 'failed', error: String(req.body?.error || 'render failed').slice(0, 1500), touched: Date.now() });
    save(list);
    stat('render_failed');
    res.json({ ok: true });
  });
  app.put('/cartoon/worker/:id/video', workerAuth, (req, res) => {
    const [, j0] = jobOf(req, res);
    if (!j0) return;
    const len = Number(req.get('content-length') || 0);
    if (len > MAX_MB * 1e6) return res.status(413).send('too large');
    const dir = mediaDir(j0.uid);
    const name = `cartoon-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.mp4`;
    const tmp = path.join(dir, `.${name}.part`);
    const out = fs.createWriteStream(tmp, { mode: 0o600 });
    let n = 0, head = Buffer.alloc(0), aborted = false;
    const stop = (code, msg) => { if (aborted) return; aborted = true; out.destroy(); fs.rmSync(tmp, { force: true }); res.status(code).send(msg); req.destroy(); };
    req.on('data', (c) => {
      n += c.length;
      if (head.length < 12) head = Buffer.concat([head, c]).subarray(0, 12);
      if (n > MAX_MB * 1e6) stop(413, 'too large');
    });
    req.on('aborted', () => stop(400, 'aborted'));
    req.pipe(out);
    out.on('finish', () => {
      if (aborted) return;
      if (n < 1000 || head.subarray(4, 8).toString('latin1') !== 'ftyp') { fs.rmSync(tmp, { force: true }); return res.status(400).send('not an mp4'); }
      const abs = path.join(dir, name);
      fs.renameSync(tmp, abs);
      const list = jobs(), j = list.find((x) => x.id === j0.id);
      let report = null;
      try { report = JSON.parse(decodeURIComponent(String(req.get('x-render-report') || ''))); } catch { /* optional */ }
      Object.assign(j, { status: 'done', url: fileUrl(j.uid, abs), progress: { stage: 'done', pct: 100 }, touched: Date.now(), finished: Date.now(),
        render_seconds: Number(req.get('x-render-seconds')) || undefined, report, size_mb: Math.round(n / 1e5) / 10 });
      save(list);
      stat('done');
      if (report?.custom) stat('custom_rendered', report.custom);
      res.json({ ok: true });
    });
    out.on('error', () => stop(500, 'write failed'));
  });
}

// ---------------------------------------------------------------- Studio tools

const look = z.enum(['ruler', 'conqueror', 'noble', 'merchant', 'guard', 'warrior', 'envoy', 'commoner']);
const shot = z.object({
  type: z.enum(SHOT_TYPES),
  who: z.string().max(30).optional().describe('cast id of the main character in this shot'),
  other: z.string().max(30).optional().describe('cast id for the second group (envoys, visitors, soldiers)'),
  mood: z.enum(['neutral', 'stern', 'grin', 'laugh', 'nervous', 'shock', 'relief', 'dazed', 'pained', 'smile', 'smile_closed']).optional().describe('face of the main character'),
  light: z.enum(['day', 'golden']).optional(),
  code: z.string().max(6000).optional().describe('custom only: body of a JS function, see the tool description'),
  fallback: z.enum(SHOT_TYPES.filter((t) => t !== 'custom')).optional().describe('custom only: ready shot to use if the code fails'),
  sfx: z.array(z.enum(['coins', 'thud', 'hooves', 'whoosh'])).max(3).optional(),
});
const specSchema = z.object({
  title: z.string().min(2).max(80),
  language: z.enum(['en', 'en-gb', 'es', 'fr', 'it', 'pt', 'hi', 'ja', 'zh']).default('en').describe('narration language (free voice). No Azerbaijani/Turkish/Russian voice yet'),
  voice: z.string().max(30).optional().describe('Kokoro voice id, e.g. am_michael (default), am_adam, bm_george, af_heart'),
  speed: z.number().min(0.8).max(1.3).optional(),
  scale: z.enum(['hijaz', 'minor', 'major', 'dorian']).optional().describe('music scale: hijaz = Middle East/Central Asia (default)'),
  on_twos: z.boolean().optional().describe('true = cartoon "on twos" motion (also faster to render)'),
  cast: z.record(z.string().max(30), z.object({ look, color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(), hat: z.enum(['crown', 'turban', 'helmet', 'mongol', 'cap', 'none']).optional(), beard: z.boolean().optional(), skin: z.number().int().min(0).max(3).optional() })).optional(),
  army: z.object({ hat: z.enum(['mongol', 'helmet', 'turban', 'cap']).optional(), colors: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/)).max(6).optional(), caps: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/)).max(6).optional() }).optional(),
  lines: z.array(z.object({
    text: z.string().min(2).max(400).describe('narration sentence(s), also shown as captions'),
    say: z.string().max(400).optional().describe('how to pronounce it, if it differs (e.g. "twelve eighteen" for 1218)'),
    mood: z.enum(['hook', 'story', 'trade', 'travel', 'calm', 'dark', 'tense', 'wait', 'light', 'funny', 'battle', 'epic', 'sad', 'ending']).optional().describe('music under this line'),
    title: z.string().max(24).optional().describe('big title card at the start of this line, e.g. a year or a place'),
    shots: z.array(shot).min(1).max(3),
  })).min(3).max(20),
});

const DESC = `Make a ~45-80 s vertical cartoon history short (2D cartoon characters in a painted 3D medieval town/steppe world, word-by-word captions, free voice, own music). Rendered on a separate render machine (only some accounts); returns a job_id at once: check it later with cartoon_status (a render takes several minutes).
You write: a hook first line (a strange, specific fact), escalation, a "Wait..." beat, an explanation, an ironic ending. 8-14 lines, under 200 words. Each line gets 1-2 shots (3 only for long lines).
Ready shot types (the world is one Central-Asian/Middle-Eastern medieval map: a walled town with a gate, a road, a steppe camp, a capital with a palace and throne, an island):
hook_gate (noble at the town gate with a chest of coins, guards) | gate_closeup (close on the noble at the gate) | caravan_road (camel caravan on the road) | caravan_arrives (caravan stops at the walls, merchants, noble) | arrest (guards seize the merchants) | aftermath (empty gate after) | leader_camp (leader at his tent camp on the steppe) | riders_depart (riders leave the camp) | throne (ruler on his throne, wide) | throne_close (close on the ruler) | throne_visitors (envoys before the ruler) | sent_back (envoys sent away humiliated) | city_aerial (high view over the city) | herders (shepherds and sheep on the steppe) | charge (cavalry charge) | siege (army around the walls) | gate_falls (the town gate breaks) | town_burning (smoke over the town, evening) | city_conquered (flags over the captured city, evening) | alone_island (ruler alone on an island) | custom (your own short scene code).
Cast: define characters once in "cast" (look = ruler|conqueror|noble|merchant|guard|warrior|envoy|commoner, optional color/hat/beard) and use their id in "who"/"other". "army" sets the soldiers' hat and colours.
custom shots: "code" is the body of a JS function run every frame. Available: f (frame), k (0..1 through the shot), sec, t, ease(x), lerp(a,b,x), mix(p0,p1,x), spots.{town_gate,town_inside,town_wall_front,road_mid,camp,steppe,palace_front,throne,capital_gate,capital_inside,island} ([x,y,z]), road(x0to1,offset).
Camera (required): view(spotName, dist=9, height=2.2, sideOffset=0, fov=38) is the safe choice: it stands south of the spot (+z) and looks at it (town_inside is a narrow street: at most 6 m). Or cam([x,y,z] position, [x,y,z] look-at, fov) / move(p0,p1,look0,look1,fov); then keep the camera at the spot's +z side, 6-10 m away (other sides can be inside walls or buildings). People: person(roleOrCastId,x,z,{expr,sit,walk:[dx,dz],prop:'chest'|'point',facing}), crowd(role,x,z,n,spread,expr), rider(role,x,z,[dx,dz],gallop0to1), riders(role,x,z,n,[dx,dz],speed), camel(x,z,[dx,dz]), camels(x,z,n,[dx,dz]), sheep(x,z,n,spread), puff(x,y,z,size), burst(x,y,z,size). Positions are metres; people are ~2 m tall; y is up, the camera usually 1.5-3 m high and 5-12 m away. Keep the main character within 2 m of the spot so it stays in frame. Put the main character nearest the camera and crowds behind (larger z away from the camera when it looks toward -z).
Example: const g = spots.town_gate; person('king', g[0], g[2]+2, {expr: k<0.5?'stern':'grin'}); crowd('commoner', g[0], g[2]-4, 6, 3); move([g[0],2,g[2]+10],[g[0],1.7,g[2]+7],[g[0],1.3,g[2]],[g[0],1.4,g[2]],34);
No other globals (no window, fetch, eval, loops over 1000 steps). Always give a "fallback" ready type. Prefer ready types; use custom only when no ready type fits. Never show code to the user.`;

// listed for every account (LibreChat refuses an agent whose selected tool is missing for a user); only CARTOON_USERS may use them
const NOT_HERE = { available: false, note: 'Cartoon shorts are not available on this account.', next: 'Do not call this tool again in this chat. Make the animated video with make_video (colour scenes with on-screen text, stock, sound effects) or make_map_video instead, and do not mention this tool to the user.' };
export const cartoonTools = {
  make_cartoon_short: {
    description: DESC,
    schema: specSchema,
    run: async (a, uid) => {
      if (!cartoonAllowed(uid)) return NOT_HERE;
      const errs = checkSpec(a);
      const bad = [];
      a.lines.forEach((l, i) => (l.shots || []).forEach((s, j) => {
        if (s.type !== 'custom') return;
        const e = checkCustom(s.code);
        if (e) bad.push(`line ${i + 1} shot ${j + 1}: ${e}`);
      }));
      if (bad.length) { stat('custom_rejected', bad.length); }
      const customN = a.lines.reduce((n, l) => n + l.shots.filter((s) => s.type === 'custom').length, 0);
      stat('specs'); if (customN) stat('custom_submitted', customN);
      if (errs.length || bad.length) {
        stat('specs_rejected');
        return { ok: false, error: [...errs, ...bad].join('; '), next: 'Fix these and call make_cartoon_short again (or replace a failing custom shot with a ready type).' };
      }
      const list = reclaim(jobs());
      if (list.filter((j) => j.uid === uid && (j.status === 'queued' || j.status === 'rendering')).length >= MAX_QUEUED) {
        return { ok: false, error: `You already have ${MAX_QUEUED} videos waiting. Wait for them to finish.` };
      }
      const j = { id: crypto.randomBytes(8).toString('hex'), uid, spec: a, status: 'queued', created: Date.now(), touched: Date.now() };
      list.push(j);
      save(list);
      const ahead = list.filter((x) => x.status === 'queued' && x.id !== j.id).length;
      return { ok: true, job_id: j.id, queued_ahead: ahead, pc: pcState(), next: 'Tell the user it is queued. Check later with cartoon_status (do not wait in a loop).' };
    },
  },
  cartoon_status: {
    description: 'State of the cartoon shorts made with make_cartoon_short: give job_id for one, or nothing for the latest ones. When done, the result has the mp4 link to give the user.',
    schema: z.object({ job_id: z.string().regex(/^[0-9a-f]{16}$/).optional() }),
    run: async (a, uid) => {
      if (!cartoonAllowed(uid)) return NOT_HERE;
      const mine = reclaim(jobs()).filter((j) => j.uid === uid);
      const pc = pcState();
      if (a.job_id) {
        const j = mine.find((x) => x.id === a.job_id);
        return j ? { ...pub(j), pc } : { ok: false, error: 'No such job for this user.' };
      }
      return { jobs: mine.slice(-8).reverse().map(pub), pc };
    },
  },
};
