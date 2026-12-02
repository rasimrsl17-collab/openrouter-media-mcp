// remotion MCP: the agent writes Remotion (React) code for every video; this server checks and renders it.
// Transport: streamable HTTP at POST /mcp. Auth: X-API-Key (shared secret) + X-User-ID (LibreChat user).
// Each user has private projects under DATA_DIR; rendered files are served at /files/<user-hash>/...

import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import { z } from 'zod';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CreditError, available, initBudget, pendingFor } from './budget.js';
import * as media from './media.js';
import { safeDownload, startEgressProxy } from './egress.js';
import * as social from './social.js';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const env = (k, d) => (process.env[k] ?? '').trim() || d;
const PORT = Number(env('PORT', '3700'));
const SECRET = env('MCP_SHARED_SECRET', '');
const DATA_DIR = path.resolve(env('DATA_DIR', '/data/remotion'));
const PUBLIC = env('PUBLIC_BASE_URL', `http://localhost:${PORT}`).replace(/\/+$/, '');
const BASE = path.resolve(env('REMOTION_BASE', path.join(HERE, 'remotion-base')));
// one video at a time with all the CPU finishes each video sooner than two sharing it
const RENDER_PARALLEL = Number(env('RENDER_PARALLEL', '1'));
const CONCURRENCY = Number(env('REMOTION_CONCURRENCY', String(Math.max(1, Math.min(4, os.cpus().length - 1)))));
const MAX_SECONDS = Number(env('RENDER_MAX_SECONDS', '180'));
const MAX_SIDE = Number(env('MAX_SIDE', '1920'));
const RENDER_TIMEOUT = Number(env('RENDER_TIMEOUT_SECONDS', '1800')) * 1000;
const MIN_FREE_MB = Number(env('MIN_FREE_MB', '1200'));
const RENDERS_PER_DAY = Number(env('RENDERS_PER_DAY', '20'));
const WAIT_MAX = 240;
const GUIDE = fs.readFileSync(path.join(HERE, 'guide.md'), 'utf8');
const RETENTION_DAYS = Number(env('RETENTION_DAYS', '14'));
const MAX_PROJECTS = Number(env('MAX_PROJECTS_PER_USER', '30'));
const EGRESS_PORT = Number(env('EGRESS_PORT', '3701'));
const MEDIA_ALLOW_HOSTS = env('MEDIA_INFO_ALLOW_HOSTS', '').split(',').filter(Boolean); // tests only, e.g. 127.0.0.1:8766
// the render worker gets no secrets (it bundles and runs agent-written code)
const WORKER_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/KEY|SECRET|TOKEN|PASSWORD|LITELLM|OPENROUTER/i.test(k)),
);
WORKER_ENV.REMOTION_BASE = BASE;
WORKER_ENV.EGRESS_PORT = String(EGRESS_PORT);
// when the server runs as root, the worker and Chrome run as a separate user without access to the server's
// environment (/proc/1/environ) or files other than the project they render
let RENDER_IDS = null;
if (typeof process.getuid === 'function' && process.getuid() === 0) {
  try {
    const name = env('RENDER_USER', 'studio-render');
    RENDER_IDS = { uid: Number(execFileSync('id', ['-u', name]).toString()), gid: Number(execFileSync('id', ['-g', name]).toString()) };
    WORKER_ENV.HOME = `/tmp/render-home`;
    fs.mkdirSync(WORKER_ENV.HOME, { recursive: true });
    fs.chownSync(WORKER_ENV.HOME, RENDER_IDS.uid, RENDER_IDS.gid);
  } catch {
    console.error('[render] no render user: worker runs as the server user');
  }
}
function giveToRender(p) {
  if (!RENDER_IDS) return;
  const walk = (x) => {
    fs.chownSync(x, RENDER_IDS.uid, RENDER_IDS.gid);
    if (fs.lstatSync(x).isDirectory()) for (const n of fs.readdirSync(x)) if (n !== 'node_modules') walk(path.join(x, n));
  };
  walk(p);
}

if (!SECRET) {
  console.error('MCP_SHARED_SECRET is required');
  process.exit(1);
}
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.chmodSync(DATA_DIR, 0o711); // the render user may pass through to its project, not list or read server files
initBudget(DATA_DIR);
for (const f of ['ledger.json', 'counts.json', 'videos.json', 'usage.jsonl']) {
  try {
    fs.chmodSync(path.join(DATA_DIR, f), 0o600);
  } catch {}
}
// projects made before the render user existed (or by another uid) are handed to it
if (RENDER_IDS && fs.existsSync(path.join(DATA_DIR, 'users'))) {
  for (const u of fs.readdirSync(path.join(DATA_DIR, 'users'))) {
    const pr = path.join(DATA_DIR, 'users', u, 'projects');
    if (!fs.existsSync(pr)) continue;
    for (const x of [path.join(DATA_DIR, 'users'), path.join(DATA_DIR, 'users', u), pr]) fs.chmodSync(x, 0o711);
    for (const id of fs.readdirSync(pr)) {
      try {
        if (fs.statSync(path.join(pr, id)).uid !== RENDER_IDS.uid) giveToRender(path.join(pr, id));
      } catch {}
    }
  }
}
// Chrome (through chrome-wrapper.sh) sends the video code's traffic here; internal addresses are refused
startEgressProxy(EGRESS_PORT);
const FFMPEG = { bin: process.execPath, args: [path.join(BASE, 'node_modules/@remotion/cli/remotion-cli.js'), 'ffmpeg'], cwd: BASE };

// ---------------------------------------------------------------- users, projects, files

const userHash = (uid) => crypto.createHmac('sha256', SECRET).update(uid).digest('hex').slice(0, 24);
function userDir(uid) {
  const d = path.join(DATA_DIR, 'users', userHash(uid));
  if (!fs.existsSync(path.join(d, 'projects'))) {
    fs.mkdirSync(path.join(d, 'projects'), { recursive: true });
    // others (the render user) may pass through but not list
    for (const x of [path.join(DATA_DIR, 'users'), d, path.join(d, 'projects')]) fs.chmodSync(x, 0o711);
  }
  return d;
}
const fileUrl = (uid, abs) =>
  `${PUBLIC}/files/${userHash(uid)}/${path.relative(userDir(uid), abs).split(path.sep).map(encodeURIComponent).join('/')}`;

const mediaDir = (uid) => path.join(userDir(uid), 'media');
/** Our own media link -> local file of this user (or null). */
function localFile(uid, url) {
  const prefix = `${PUBLIC}/files/${userHash(uid)}/media/`;
  if (!String(url).startsWith(prefix)) return null;
  const name = decodeURIComponent(String(url).slice(prefix.length));
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  const p = path.join(mediaDir(uid), name);
  return fs.existsSync(p) ? p : null;
}

/** A link to one of this user's own files (AI media or a rendered video/still), or null. */
function ownFile(uid, url) {
  if (localFile(uid, url)) return true;
  const m = new RegExp(`^${PUBLIC.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/files/${userHash(uid)}/projects/([a-z0-9][a-z0-9-]{0,40})/out/([A-Za-z0-9._-]+\\.(mp4|jpg|png))$`).exec(String(url));
  return Boolean(m && fs.existsSync(path.join(userDir(uid), 'projects', m[1], 'out', m[2])));
}

function projectDir(uid, id) {
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(id || '')) throw new UserError('Unknown project id. Use create_project first.');
  const d = path.join(userDir(uid), 'projects', id);
  if (!fs.existsSync(d)) throw new UserError(`Project ${id} does not exist. Use create_project first.`);
  const now = new Date();
  try {
    fs.utimesSync(d, now, now); // in use: keep it from the retention cleanup
  } catch {}
  return d;
}

class UserError extends Error {}

const ALLOWED_FILE = /^src\/[A-Za-z0-9_\-/.]+\.(tsx|ts|json|css)$/;
// package.json / tsconfig.json under src would change how Remotion bundles the project
const allowedFile = (rel) => ALLOWED_FILE.test(rel) && !rel.includes('..') && !/^(package|tsconfig)\.json$/.test(path.basename(rel));

function writeSkeleton(dir, { width, height, fps, seconds }) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  fs.symlinkSync(path.join(BASE, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2020',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          jsx: 'react-jsx',
          strict: false,
          skipLibCheck: true,
          noEmit: true,
          esModuleInterop: true,
          resolveJsonModule: true,
          lib: ['DOM', 'ES2020'],
        },
        include: ['src'],
      },
      null,
      1,
    ),
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'index.ts'),
    "import {registerRoot} from 'remotion';\nimport {RemotionRoot} from './Root';\n\nregisterRoot(RemotionRoot);\n",
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'Root.tsx'),
    `import {AbsoluteFill, Composition} from 'remotion';

const Placeholder = () => <AbsoluteFill style={{backgroundColor: '#111'}} />;

// Replace Placeholder with your own scenes.
export const RemotionRoot = () => (
  <Composition id="Main" component={Placeholder} width={${width}} height={${height}} fps={${fps}} durationInFrames={${Math.round(seconds * fps)}} />
);
`,
  );
}

function listFiles(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------- daily render count

const COUNTS = path.join(DATA_DIR, 'counts.json');
const LIMITS = {
  render: RENDERS_PER_DAY,
  still: Number(env('STILLS_PER_DAY', '200')),
  check: Number(env('CHECKS_PER_DAY', '300')),
  post: Number(env('POSTS_PER_DAY', '10')), // social posts per user (free for the user, paid by the site)
};
/** Daily counters per user. delta 0: is there room today? 1: count one, -1: give one back. */
function take(uid, kind, delta) {
  const day = new Date().toISOString().slice(0, 10);
  let c = {};
  try {
    c = JSON.parse(fs.readFileSync(COUNTS, 'utf8'));
  } catch {}
  if (c.day !== day) c = { day, users: {} };
  const key = `${uid}\u0000${kind}`;
  const n = c.users[key] || 0;
  if (delta === 0) return n < LIMITS[kind];
  c.users[key] = Math.max(0, n + delta);
  fs.writeFileSync(COUNTS + '.tmp', JSON.stringify(c), { mode: 0o600 });
  fs.renameSync(COUNTS + '.tmp', COUNTS);
  return true;
}
const takeRender = (uid, delta) => take(uid, 'render', delta);

// ---------------------------------------------------------------- jobs (one Remotion process each)

const jobs = new Map(); // id -> job
let running = 0;
const queue = [];

/** Free memory in MB: the container limit (cgroup) if there is one, else the machine's. */
function freeMb() {
  try {
    const max = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (max !== 'max') {
      const cur = Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8'));
      // page cache (inactive_file) is given back when needed: do not count it as used
      const inactive = Number(/^inactive_file (\d+)/m.exec(fs.readFileSync('/sys/fs/cgroup/memory.stat', 'utf8'))?.[1] || 0);
      return (Number(max) - (cur - inactive)) / 1048576;
    }
  } catch {}
  try {
    const m = /MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Number(m[1]) / 1024;
  } catch {}
  return os.freemem() / 1048576;
}

function pump() {
  while (running < RENDER_PARALLEL && queue.length) {
    if (freeMb() < MIN_FREE_MB && running > 0) break; // wait for memory
    const job = queue.shift();
    if (job.state === 'cancelled') continue;
    running++;
    run(job).finally(() => {
      running--;
      pump();
    });
  }
}
setInterval(pump, 3000).unref();

function run(job) {
  return runInner(job).catch((err) => {
    console.error('[job]', job.id, err);
    job.result = { ok: false, error: `could not start: ${err.message}` };
    if (job.state !== 'cancelled') job.state = 'failed';
    job.finished = Date.now();
    if (job.onFail) job.onFail();
  });
}

function runInner(job) {
  return new Promise((resolve) => {
    job.state = 'running';
    job.started = Date.now();
    const spec = path.join(job.dir, `.job-${job.id}.json`);
    const result = path.join(job.dir, `.job-${job.id}.result.json`);
    const progress = path.join(job.dir, `.job-${job.id}.progress`);
    fs.writeFileSync(spec, JSON.stringify({ ...job.spec, result, progress, maxSeconds: MAX_SECONDS, maxSide: MAX_SIDE, concurrency: CONCURRENCY }));
    // Remotion's and Chrome's temp files, removed after the job. A short path: Chrome puts unix sockets in it
    // (max ~107 characters), so it cannot live deep inside the project dir.
    const tmp = path.join(os.tmpdir(), `rj-${job.id}`);
    fs.mkdirSync(tmp, { recursive: true });
    if (RENDER_IDS) fs.chownSync(tmp, RENDER_IDS.uid, RENDER_IDS.gid);
    const child = spawn(process.execPath, [path.join(HERE, 'worker.mjs'), spec], {
      cwd: job.spec.project,
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: true,
      ...(RENDER_IDS || {}),
      env: { ...WORKER_ENV, TMPDIR: tmp },
    });
    job.child = child;
    child.on('error', (err) => {
      job.spawnError = err.message;
    });
    job.progressFile = progress;
    let stderr = '';
    child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-3000)));
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {}
      job.timedOut = true;
    }, job.timeout);
    // 'close' also comes when the process could not be started at all ('exit' does not)
    child.on('close', () => {
      clearTimeout(timer);
      for (const d of [tmp, path.join(job.spec.project, '.bundle')]) fs.rmSync(d, { recursive: true, force: true });
      let r;
      try {
        r = JSON.parse(fs.readFileSync(result, 'utf8'));
      } catch {
        r = { ok: false, error: job.timedOut ? 'timed out' : `the renderer stopped: ${job.spawnError || stderr.slice(-800) || 'no output'}` };
      }
      for (const f of [spec, result, progress]) fs.rmSync(f, { force: true });
      if (job.state === 'cancelled') r = { ok: false, error: 'cancelled' };
      job.result = job.finish ? job.finish(r) : r;
      if (job.state !== 'cancelled') job.state = job.result.ok ? 'done' : 'failed';
      if (!job.result.ok && job.onFail) job.onFail(r);
      job.finished = Date.now();
      delete job.child;
      resolve();
    });
  });
}

function startJob(uid, dir, spec, finish, timeout = RENDER_TIMEOUT) {
  for (const j of jobs.values()) {
    if (j.uid === uid && !j.media && (j.state === 'queued' || j.state === 'running')) {
      throw new UserError(`Job ${j.id} (${j.spec.mode}) is still running. Call job_status with that job_id first.`);
    }
  }
  const job = { id: crypto.randomBytes(6).toString('hex'), uid, dir, spec, finish, timeout, state: 'queued', created: Date.now() };
  jobs.set(job.id, job);
  queue.push(job);
  pump();
  return job;
}

// submitted AI videos are kept on disk until they finish, so a restart does not lose them (they are paid)
const VIDEOS = path.join(DATA_DIR, 'videos.json');
const videoStore = {
  read() {
    try {
      return JSON.parse(fs.readFileSync(VIDEOS, 'utf8'));
    } catch {
      return [];
    }
  },
  write(list) {
    fs.writeFileSync(VIDEOS + '.tmp', JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(VIDEOS + '.tmp', VIDEOS);
  },
  add(rec) {
    this.write([...this.read().filter((r) => r.jobId !== rec.jobId), rec]);
  },
  remove(rec) {
    this.write(this.read().filter((r) => r.jobId !== rec.jobId));
  },
};
const videoResult = (uid) => (r) => (r.ok ? { ok: true, url: fileUrl(uid, r.file), model: r.model, seconds: r.seconds, cost_usd: r.cost_usd } : r);

function startMediaJob(uid, label, task, finish, id) {
  const mine = [...jobs.values()].filter((j) => j.uid === uid && j.media && (j.state === 'queued' || j.state === 'running'));
  if (!id && mine.length >= 3) throw new UserError(`You already have ${mine.length} media jobs running. Wait for them with job_status.`);
  const job = { id: id || crypto.randomBytes(6).toString('hex'), uid, media: true, spec: { mode: label }, state: 'running', created: Date.now(), started: Date.now() };
  jobs.set(job.id, job);
  task(job)
    .then((r) => finish(r))
    .catch((err) => ({ ok: false, error: err.message }))
    .then((r) => {
      job.result = r;
      if (job.state !== 'cancelled') job.state = r.ok ? 'done' : 'failed';
      job.finished = Date.now();
    });
  return job;
}

function view(job) {
  const v = { job_id: job.id, kind: job.spec.mode, state: job.state };
  if (job.state === 'queued') v.queue_position = queue.indexOf(job) + 1;
  if (job.state === 'running' && job.stage) v.stage = job.stage;
  if (job.state === 'running' && job.progressFile) {
    try {
      v.progress_percent = Number(fs.readFileSync(job.progressFile, 'utf8'));
    } catch {}
  }
  if (job.state === 'queued' || job.state === 'running') {
    v.next = `Not finished. Call job_status with job_id ${job.id} now. Do not answer the user until it is done or failed.`;
  } else {
    v.result = job.result;
    const ok = job.result?.ok;
    const mode = job.spec.mode;
    if (mode === 'check') {
      v.next = ok
        ? 'Code is clean. Next, in this same turn: render_still on 2-3 key frames, then render_video. Do not answer the user yet.'
        : 'Fix every problem above with write_files, then call check_project again. Do not answer the user yet.';
    } else if (mode === 'still') {
      v.next = ok
        ? 'Look at the frame. Fix problems with write_files + check_project, or continue with the next render_still / render_video. Do not answer the user yet.'
        : 'Fix the error with write_files, then check_project. Do not answer the user yet.';
    } else if (mode === 'render') {
      v.next = ok
        ? job.spec.scale === 0.5
          ? 'Draft done (half size). Check it, fix if needed, then render_video with draft: false for the final video. Do not answer the user yet.'
          : 'Done. Now answer the user with result.video.'
        : 'Fix the error with write_files + check_project, then render_video again (at most 2 tries).';
    }
  }
  return v;
}

/** Waits until this user has no check/still/render running (one at a time per user, in order). */
async function untilIdle(uid, signal) {
  const end = Date.now() + WAIT_MAX * 1000;
  while (Date.now() < end && !signal?.aborted) {
    if (![...jobs.values()].some((j) => j.uid === uid && !j.media && (j.state === 'queued' || j.state === 'running'))) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function waitFor(job, seconds, signal) {
  const end = Date.now() + Math.max(0, Math.min(seconds, WAIT_MAX)) * 1000;
  while (Date.now() < end && (job.state === 'queued' || job.state === 'running') && !signal?.aborted) {
    await new Promise((r) => setTimeout(r, 1000));
  }
  return view(job);
}

// delete projects and media not touched for RETENTION_DAYS (keeps the disk from filling up)
function cleanup() {
  if (!(RETENTION_DAYS > 0)) return;
  const cutoff = Date.now() - RETENTION_DAYS * 86400000;
  const root = path.join(DATA_DIR, 'users');
  if (!fs.existsSync(root)) return;
  let removed = 0;
  for (const u of fs.readdirSync(root)) {
    // media files still named in a kept project's code stay (and count as used)
    const used = new Set();
    const pr = path.join(root, u, 'projects');
    const scan = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) scan(p);
        else for (const m of fs.readFileSync(p, 'utf8').matchAll(/\/media\/([A-Za-z0-9._-]+)/g)) used.add(m[1]);
      }
    };
    if (fs.existsSync(pr)) {
      for (const id of fs.readdirSync(pr)) {
        try {
          if (fs.statSync(path.join(pr, id)).mtimeMs >= cutoff && fs.existsSync(path.join(pr, id, 'src'))) scan(path.join(pr, id, 'src'));
        } catch {}
      }
    }
    for (const sub of ['projects', 'media']) {
      const d = path.join(root, u, sub);
      if (!fs.existsSync(d)) continue;
      for (const name of fs.readdirSync(d)) {
        const p = path.join(d, name);
        if (sub === 'media' && used.has(name)) {
          const now = new Date();
          try {
            fs.utimesSync(p, now, now);
          } catch {}
          continue;
        }
        try {
          if (fs.statSync(p).mtimeMs < cutoff && ![...jobs.values()].some((j) => (j.state === 'running' || j.state === 'queued') && j.dir === p)) {
            fs.rmSync(p, { recursive: true, force: true });
            removed++;
          }
        } catch {}
      }
    }
  }
  if (removed) console.log(`[cleanup] removed ${removed} old projects/files (older than ${RETENTION_DAYS} days)`);
}
setTimeout(cleanup, Number(env('CLEANUP_DELAY_MS', '60000'))).unref();
setInterval(cleanup, 6 * 3600_000).unref();

// drop finished jobs after a day
setInterval(() => {
  for (const [id, j] of jobs) if (j.finished && Date.now() - j.finished > 86400000) jobs.delete(id);
}, 3600000).unref();

// ---------------------------------------------------------------- tools

const tools = {
  remotion_guide: {
    description: 'Rules for writing Remotion code on this server. Read it once before writing a project.',
    schema: z.object({}),
    run: async () => GUIDE,
  },

  create_project: {
    description:
      'Create a new Remotion project (React app) for one video. Returns project_id and the starter files. ' +
      'Then write your own code with write_files.',
    schema: z.object({
      name: z.string().max(40).optional().describe('Short name, e.g. "coffee-ad"'),
      width: z.number().int().min(240).max(MAX_SIDE).default(1080),
      height: z.number().int().min(240).max(MAX_SIDE).default(1920),
      fps: z.number().int().min(12).max(60).default(30),
      duration_seconds: z.number().min(1).max(MAX_SECONDS).default(15),
    }),
    run: async (a, uid) => {
      const slug = String(a.name || 'video').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'video';
      const id = `${slug}-${crypto.randomBytes(3).toString('hex')}`;
      const dir = path.join(userDir(uid), 'projects', id);
      // keep at most MAX_PROJECTS per user: the oldest idle ones go
      const root = path.join(userDir(uid), 'projects');
      if (fs.existsSync(root)) {
        const all = fs.readdirSync(root).map((n) => ({ p: path.join(root, n), t: fs.statSync(path.join(root, n)).mtimeMs })).sort((x, y) => x.t - y.t);
        const busy = new Set([...jobs.values()].filter((j) => j.state === 'running' || j.state === 'queued').map((j) => j.dir));
        while (all.length >= MAX_PROJECTS) {
          const old = all.shift();
          if (!busy.has(old.p)) fs.rmSync(old.p, { recursive: true, force: true });
        }
      }
      writeSkeleton(dir, { width: a.width, height: a.height, fps: a.fps, seconds: a.duration_seconds });
      giveToRender(dir);
      return {
        project_id: id,
        files: { 'src/index.ts': fs.readFileSync(path.join(dir, 'src/index.ts'), 'utf8'), 'src/Root.tsx': fs.readFileSync(path.join(dir, 'src/Root.tsx'), 'utf8') },
        next: 'Write src/Root.tsx and your scene files with write_files, then call check_project.',
      };
    },
  },

  write_files: {
    description: 'Create or replace files in a project. Paths must be under src/ (e.g. src/Root.tsx, src/scenes/Intro.tsx).',
    schema: z.object({
      project_id: z.string(),
      files: z.array(z.object({ path: z.string(), content: z.string().max(200000) })).min(1).max(30),
    }),
    run: async (a, uid) => {
      const dir = projectDir(uid, a.project_id);
      const written = [];
      for (const f of a.files) {
        const rel = f.path.replace(/^\.?\/+/, '');
        if (!allowedFile(rel)) throw new UserError(`Not allowed: ${f.path}. Only src/**/*.tsx|ts|json|css.`);
        if (rel === 'src/index.ts' && !/registerRoot/.test(f.content)) throw new UserError('src/index.ts must call registerRoot.');
        const abs = path.join(dir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, f.content);
        written.push(rel);
      }
      return { written, next: 'Call check_project.' };
    },
  },

  read_file: {
    description: 'Read a file of a project.',
    schema: z.object({ project_id: z.string(), path: z.string() }),
    run: async (a, uid) => {
      const dir = projectDir(uid, a.project_id);
      const rel = a.path.replace(/^\.?\/+/, '');
      const abs = path.join(dir, rel);
      if (!abs.startsWith(dir + path.sep) || !allowedFile(rel) || !fs.existsSync(abs)) throw new UserError(`No file ${a.path}`);
      return fs.readFileSync(abs, 'utf8');
    },
  },

  list_projects: {
    description: "The user's projects with their files and rendered videos.",
    schema: z.object({}),
    run: async (a, uid) => {
      const root = path.join(userDir(uid), 'projects');
      if (!fs.existsSync(root)) return { projects: [] };
      return {
        projects: fs.readdirSync(root).map((id) => {
          const dir = path.join(root, id);
          const files = listFiles(dir);
          return {
            project_id: id,
            files: files.filter((f) => f.startsWith('src/')),
            outputs: files.filter((f) => f.startsWith('out/')).map((f) => fileUrl(uid, path.join(dir, f))),
          };
        }),
      };
    },
  },

  check_project: {
    description:
      'Bundle the project and load its compositions in the browser: returns compositions, type errors and runtime errors. ' +
      'Fix every error before rendering.',
    schema: z.object({ project_id: z.string(), wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(180) }),
    run: async (a, uid, signal) => {
      const dir = projectDir(uid, a.project_id);
      if (!take(uid, 'check', 0)) throw new UserError(`Daily limit of checks reached (${LIMITS.check}).`);
      await untilIdle(uid, signal); // a job still running for this user: wait for it instead of failing
      const job = startJob(uid, dir, { mode: 'check', project: dir }, null, 300000);
      take(uid, 'check', 1);
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  render_still: {
    description: 'Render one frame as a picture to check the layout. Returns the picture.',
    schema: z.object({
      project_id: z.string(),
      composition: z.string().regex(/^[A-Za-z0-9-]{1,64}$/, 'letters, digits and - only').default('Main'),
      frame: z.number().int().min(0).default(0),
      wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(180),
    }),
    run: async (a, uid, signal) => {
      const dir = projectDir(uid, a.project_id);
      if (!take(uid, 'still', 0)) throw new UserError(`Daily limit of preview frames reached (${LIMITS.still}).`);
      const out = path.join(dir, 'out', `still-${a.frame}-${Date.now()}.jpg`);
      await untilIdle(uid, signal); // a job still running for this user: wait for it instead of failing
      const job = startJob(uid, dir, { mode: 'still', project: dir, composition: a.composition, frame: a.frame, out, scale: 0.5 }, (r) =>
        r.ok ? { ok: true, frame: r.frame, url: fileUrl(uid, out), file: out } : r,
      300000);
      take(uid, 'still', 1);
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  render_video: {
    description:
      'Render the composition to an mp4 (H.264). Returns the video link, or job_id: then call job_status until done. ' +
      'draft: true renders at half size (faster for heavy scenes; the bundling time stays the same) to check timing and motion; the final video is draft: false.',
    schema: z.object({
      project_id: z.string(),
      composition: z.string().regex(/^[A-Za-z0-9-]{1,64}$/, 'letters, digits and - only').default('Main'),
      draft: z.boolean().default(false).describe('half size, faster; not the final video'),
      wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(240),
    }),
    run: async (a, uid, signal) => {
      const dir = projectDir(uid, a.project_id);
      if (!takeRender(uid, 0)) throw new UserError(`Daily render limit reached (${RENDERS_PER_DAY}).`);
      const out = path.join(dir, 'out', `${a.composition}${a.draft ? '-draft' : ''}-${Date.now()}.mp4`);
      await untilIdle(uid, signal); // a job still running for this user: wait for it instead of failing
      const job = startJob(uid, dir, { mode: 'render', project: dir, composition: a.composition, out, scale: a.draft ? 0.5 : 1 }, (r) =>
        r.ok ? { ok: true, video: fileUrl(uid, out), seconds: r.seconds, size: `${r.width}x${r.height}`, draft: !!a.draft } : r,
      );
      takeRender(uid, 1);
      // a render that fails because of the code (before rendering frames) does not count; one that fails or is
      // stopped while rendering does
      job.onFail = (r) => {
        if (r && ['imports', 'bundle', 'compositions', 'composition'].includes(r.stage)) takeRender(uid, -1);
      };
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  job_status: {
    description: 'State of a check/still/render job; waits up to wait_seconds for it to finish.',
    schema: z.object({ job_id: z.string(), wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(WAIT_MAX) }),
    run: async (a, uid, signal) => {
      const job = jobs.get(a.job_id.trim());
      if (!job || job.uid !== uid) throw new UserError('No such job.');
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  cancel_job: {
    description: 'Stop a running job.',
    schema: z.object({ job_id: z.string() }),
    run: async (a, uid) => {
      const job = jobs.get(a.job_id.trim());
      if (!job || job.uid !== uid) throw new UserError('No such job.');
      if (job.media) throw new UserError('An AI video cannot be stopped once it is sent (it is already paid). Wait for it with job_status.');
      if (job.state === 'queued') {
        job.state = 'cancelled';
        job.result = { ok: false, error: 'cancelled' };
        job.finished = Date.now();
        const i = queue.indexOf(job);
        if (i >= 0) queue.splice(i, 1);
        if (job.spec.mode === 'render') takeRender(uid, -1); // never started
      } else if (job.state === 'running') {
        job.state = 'cancelled';
        if (job.child) {
          try {
            process.kill(-job.child.pid, 'SIGKILL');
          } catch {}
        }
      }
      return view(job);
    },
  },

  generate_image: {
    description:
      'Make a picture with AI (paid from the user\'s credit). Returns a link to use in Remotion code (<Img src=...>) ' +
      'or as first_frame_url of generate_video. Write the prompt in English; ask for no text in the picture.',
    schema: z.object({
      prompt: z.string().min(3).max(4000),
      aspect_ratio: z.enum(['9:16', '16:9', '1:1', '4:5', '3:4', '4:3']).default('9:16'),
      model: z.enum([...media.IMAGE_LITELLM, ...media.IMAGE_DIRECT]).optional().describe('Leave out for the default model'),
      reference_image_urls: z.array(z.string().url()).max(4).optional()
        .describe('Earlier picture links to keep the same character/product/style (uses a model that accepts references)'),
    }),
    run: async (a, uid) => {
      const r = await media.generateImage(uid, mediaDir(uid), a, { localFile: (u) => localFile(uid, u), ffmpeg: FFMPEG });
      return { ok: true, url: fileUrl(uid, r.file), model: r.model, cost_usd: r.cost_usd };
    },
  },

  generate_music: {
    description: 'Make background music with AI (paid). Describe genre, mood, instruments, tempo; say "instrumental". Returns an mp3 link for <Audio src=...>.',
    schema: z.object({
      prompt: z.string().min(3).max(2000),
      model: z.enum(media.MUSIC_LITELLM).optional().describe('Leave out for the default model'),
    }),
    run: async (a, uid) => {
      const r = await media.generateMusic(uid, mediaDir(uid), a);
      return { ok: true, url: fileUrl(uid, r.file), model: r.model, cost_usd: r.cost_usd, next: 'Use get_media_info for its length.' };
    },
  },

  generate_speech: {
    description: 'Read text aloud with an AI voice (paid). Any language. Returns an mp3 link for <Audio src=...>; use get_media_info for its length.',
    schema: z.object({
      text: z.string().min(1).max(5000),
      voice: z.string().max(80).optional().describe('Voice id; leave out for the default voice'),
      model: z.enum(media.TTS_MODELS.length ? media.TTS_MODELS : ['none']).optional(),
    }),
    run: async (a, uid) => {
      const r = await media.generateSpeech(uid, mediaDir(uid), a);
      return { ok: true, url: fileUrl(uid, r.file), model: r.model, voice: r.voice, cost_usd: r.cost_usd };
    },
  },

  generate_video: {
    description:
      'Make a short AI video clip (paid, 4-10 s, takes 1-5 minutes). Use only where real motion is needed. ' +
      'first_frame_url: a picture link to start from (e.g. from generate_image). Returns job_id: call job_status until done; ' +
      'the result has the mp4 link for <OffthreadVideo src=...>.',
    schema: z.object({
      prompt: z.string().min(3).max(4000),
      first_frame_url: z.string().url().optional(),
      duration: z.number().int().min(2).max(20).optional(),
      aspect_ratio: z.enum(['9:16', '16:9', '1:1']).default('9:16'),
      model: z.enum(media.VIDEO_MODELS.length ? media.VIDEO_MODELS : ['none']).optional(),
      wait_seconds: z.number().int().min(0).max(WAIT_MAX).default(60),
    }),
    run: async (a, uid, signal) => {
      if (!media.VIDEO_MODELS.length) throw new UserError('Video is not set up on this server.');
      await available(uid).then((left) => {
        if (left <= 0) throw new UserError('Not enough credit for a video.');
      });
      const job = startMediaJob(
        uid,
        'video',
        media.videoTask(uid, mediaDir(uid), a, { localFile: (u) => localFile(uid, u), ffmpeg: FFMPEG, persist: videoStore }),
        videoResult(uid),
      );
      return waitFor(job, a.wait_seconds, signal);
    },
  },

  ...(social.socialEnabled
    ? {
        social_accounts: {
          description: "The user's own connected social media accounts (id, platform, username). Use the ids in social_post.",
          schema: z.object({}),
          run: async (a, uid) => {
            const accounts = await social.listAccounts(userHash(uid));
            return { accounts, next: accounts.length ? undefined : 'No account connected yet: offer social_connect_account.' };
          },
        },
        social_connect_account: {
          description:
            'A link the user opens to connect one of THEIR OWN social accounts (log in on the platform). Give the link to the user; ' +
            'after they finish, call social_accounts.',
          schema: z.object({ platform: z.enum(social.PLATFORMS) }),
          run: async (a, uid) => ({ url: await social.connectUrl(userHash(uid), a.platform), next: 'Give this link to the user. When they say they are done, call social_accounts.' }),
        },
        social_post: {
          description:
            "Publish (or schedule) a post with the user's own video/pictures to the user's own connected accounts. " +
            'ALWAYS two calls: the first (no confirm_token) returns a preview and confirm_token; show the preview to the user and ' +
            'call again with the token ONLY after the user clearly says yes. Media must be links made in this chat (rendered video or AI media).',
          schema: z.object({
            caption: z.string().min(1).max(2200),
            media_urls: z.array(z.string().url()).min(1).max(10),
            account_ids: z.array(z.string().min(3).max(80)).min(1).max(10),
            title: z.string().max(100).optional().describe('YouTube title; default: first line of the caption'),
            scheduled_at: z.string().optional().describe('ISO 8601 time to publish later; empty = now'),
            ai_generated: z.boolean().default(true).describe('mark the content as AI-generated where the platform supports it'),
            confirm_token: z.string().max(40).optional(),
          }),
          run: async (a, uid) => {
            const notMine = a.media_urls.filter((u) => !ownFile(uid, u));
            if (notMine.length) throw new UserError(`Only files made in this chat can be posted. Not found: ${notMine.join(', ')}`);
            if (a.confirm_token) {
              if (!take(uid, 'post', 0)) throw new UserError(`Daily limit of posts reached (${LIMITS.post}).`);
              const r = await social.post(userHash(uid), a);
              take(uid, 'post', 1);
              return r;
            }
            return social.post(userHash(uid), a);
          },
        },
        social_post_status: {
          description: 'Status of a post made with social_post, with the link of each published post or the error per account.',
          schema: z.object({ post_id: z.string() }),
          run: async (a, uid) => social.postStatus(userHash(uid), a.post_id),
        },
      }
    : {}),

  credit_status: {
    description: "The user's remaining credit in USD (shared with chat).",
    schema: z.object({}),
    run: async (a, uid) => {
      const left = await available(uid);
      return { remaining_usd: left === Infinity ? null : +left.toFixed(4), pending_charges_usd: +pendingFor(uid).toFixed(4) };
    },
  },

  get_media_info: {
    description: 'Duration (seconds) and size of an audio/video/picture link, to set durationInFrames correctly.',
    schema: z.object({ url: z.string().url() }),
    run: async (a, uid) => {
      if (!/^https?:\/\//.test(a.url)) throw new UserError('url must be http(s)');
      // our own files are read directly; anything else is downloaded through the address filter first
      let file = localFile(uid, a.url);
      let tmp = null;
      if (!file) {
        tmp = path.join(os.tmpdir(), `probe-${crypto.randomBytes(6).toString('hex')}`);
        const host = new URL(a.url).host;
        try {
          if (MEDIA_ALLOW_HOSTS.includes(host)) {
            const res = await fetch(a.url, { signal: AbortSignal.timeout(60_000) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
          } else await safeDownload(a.url, tmp);
        } catch (err) {
          fs.rmSync(tmp, { force: true });
          throw new UserError(`Could not read ${a.url}: ${err.message}`);
        }
        file = tmp;
      }
      let stdout;
      try {
        ({ stdout } = await promisify(execFile)(
          process.execPath,
          [path.join(BASE, 'node_modules/@remotion/cli/remotion-cli.js'), 'ffprobe', '-v', 'error', '-show_entries',
            'format=duration:stream=codec_type,width,height', '-of', 'json', file],
          { cwd: BASE, timeout: 60000, maxBuffer: 1 << 20 },
        ));
      } catch (err) {
        throw new UserError(`Could not read ${a.url}: ${String(err.stderr || err.message).slice(-300)}`);
      } finally {
        if (tmp) fs.rmSync(tmp, { force: true });
      }
      const j = JSON.parse(stdout.slice(stdout.indexOf('{')));
      const v = (j.streams || []).find((s) => s.codec_type === 'video');
      return {
        seconds: j.format?.duration ? Number(Number(j.format.duration).toFixed(3)) : null,
        has_audio: (j.streams || []).some((s) => s.codec_type === 'audio'),
        width: v?.width ?? null,
        height: v?.height ?? null,
      };
    },
  },
};

// ---------------------------------------------------------------- MCP

function buildServer(uid) {
  const server = new Server({ name: 'studio', version: '1.0.0' }, { capabilities: { tools: {} }, instructions: GUIDE });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(tools).map(([name, t]) => ({
      name,
      description: t.description,
      inputSchema: z.toJSONSchema(t.schema, { io: 'input' }),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const t = tools[req.params.name];
    const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] });
    if (!t) return fail(`Unknown tool ${req.params.name}`);
    if (!uid && req.params.name !== 'remotion_guide') return fail('No user id: this tool works only inside a LibreChat chat.');
    const parsed = t.schema.safeParse(req.params.arguments || {});
    if (!parsed.success) return fail(`Invalid arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    try {
      const r = await t.run(parsed.data, uid, extra.signal);
      const content = [{ type: 'text', text: typeof r === 'string' ? r : JSON.stringify(r, null, 1) }];
      // show stills to the model so it can see the layout
      const still = r?.result?.ok && r.result.file && r.result.file.endsWith('.jpg') ? r.result.file : null;
      if (still && fs.existsSync(still)) {
        content.push({ type: 'image', data: fs.readFileSync(still).toString('base64'), mimeType: 'image/jpeg' });
        delete r.result.file;
        content[0].text = JSON.stringify(r, null, 1);
      } else if (r?.result?.file) {
        delete r.result.file;
        content[0].text = JSON.stringify(r, null, 1);
      }
      return { content, isError: r?.result?.ok === false || r?.ok === false };
    } catch (err) {
      if (err instanceof UserError || err instanceof CreditError || err instanceof media.MediaError || err instanceof social.SocialError) return fail(err.message);
      console.error('[tool]', req.params.name, err);
      return fail(`${req.params.name} failed: ${err.message}`);
    }
  });
  return server;
}

// ---------------------------------------------------------------- HTTP

function authorized(req) {
  const got = Buffer.from(String(req.get('x-api-key') || ''));
  const want = Buffer.from(SECRET);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function userIdFrom(req) {
  const raw = String(req.get('x-user-id') || '').trim();
  return !raw || raw.includes('{{') ? '' : raw.slice(0, 64);
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '8mb' })); // write_files: up to 30 files x 200 kB

app.get('/health', (_req, res) => res.json({ ok: true, remotion: fs.existsSync(path.join(BASE, 'node_modules/remotion')), running, queued: queue.length }));

// rendered videos and stills (project sources and job files are not served)
app.get('/files/:user/{*rest}', (req, res) => {
  const { user } = req.params;
  const rel = [].concat(req.params.rest || []).join('/');
  const okPath =
    /^projects\/[a-z0-9-]+\/out\/[A-Za-z0-9._-]+\.(mp4|jpg|png)$/.test(rel) || /^media\/[A-Za-z0-9._-]+\.(png|jpg|webp|mp3|wav|mp4)$/.test(rel);
  if (!/^[0-9a-f]{24}$/.test(user) || !okPath) {
    return res.status(404).send('not found');
  }
  const abs = path.join(DATA_DIR, 'users', user, rel);
  if (!fs.existsSync(abs)) return res.status(404).send('not found');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(abs, { maxAge: '7d' });
});

app.post('/mcp', async (req, res) => {
  if (!authorized(req)) {
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
    return;
  }
  const server = buildServer(userIdFrom(req));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[mcp]', err);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
  }
});
const notAllowed = (_req, res) => res.status(405).set('Allow', 'POST').send('Method Not Allowed');
app.get('/mcp', notAllowed);
app.delete('/mcp', notAllowed);

// finish AI videos that were running when the server stopped (same job ids, so job_status keeps working)
for (const rec of videoStore.read()) {
  startMediaJob(
    rec.uid,
    'video',
    async (job) => {
      job.stage = 'resumed after a restart';
      try {
        return await media.pollVideo(job, rec, { resumed: true });
      } finally {
        videoStore.remove(rec);
      }
    },
    videoResult(rec.uid),
    rec.jobId,
  );
  console.log(`[video] resumed ${rec.jobId} for ${rec.uid}`);
}

app.listen(PORT, () => console.log(`studio MCP (Remotion) listening on :${PORT}`));
