// HTTP render service for animated scenes (Revideo + headless Chromium).
//
// POST /render  { spec, files: { "name.png": "<base64>" } }  ->  video/mp4 (no audio)
// GET  /health
//
// One render at a time (Chromium is CPU and memory heavy on a small server); others wait in a queue.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.DISABLE_TELEMETRY = 'true';
const { renderVideo } = await import('@revideo/renderer');

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const JOBS = path.join(ROOT, 'public', 'jobs');
const PORT = Number(process.env.PORT || 3500);
const CHROME = process.env.CHROME_PATH || '/usr/bin/chromium';
const TOKEN = process.env.RENDER_TOKEN || '';
const MAX_BODY = 60 * 1024 * 1024;
const NAME_RE = /^[a-z0-9_-]{1,40}\.png$/i;

fs.mkdirSync(JOBS, { recursive: true });
let queue = Promise.resolve();
let busy = 0;
let port = 9100;

function validSpec(s) {
  return (
    s &&
    typeof s === 'object' &&
    Number.isFinite(s.seconds) &&
    s.seconds > 0 &&
    s.seconds <= 30 &&
    typeof s.bg === 'string' &&
    Array.isArray(s.chars) &&
    s.chars.length <= 6
  );
}

async function render(spec, files) {
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(JOBS, id);
  fs.mkdirSync(dir);
  const out = path.join('/tmp', `rv-${id}.mp4`);
  try {
    for (const [name, b64] of Object.entries(files)) {
      if (!NAME_RE.test(name)) throw new Error(`bad file name ${name}`);
      fs.writeFileSync(path.join(dir, name), Buffer.from(b64, 'base64'));
    }
    // every render starts its own Vite server: rotate ports so a slow shutdown never collides
    port = port >= 9180 ? 9100 : port + 1;
    await renderVideo({
      projectFile: './src/project.ts',
      variables: { spec: { ...spec, base: `/jobs/${id}/` } },
      settings: {
        outFile: `rv-${id}.mp4`,
        outDir: '/tmp',
        viteBasePort: port,
        puppeteer: {
          executablePath: CHROME,
          args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-proxy-server'],
        },
        projectSettings: { exporter: { name: '@revideo/core/ffmpeg', options: { format: 'mp4' } } },
      },
    });
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(out, { force: true });
  }
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'content-type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

http
  .createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, busy });
    if (req.method !== 'POST' || req.url !== '/render') return send(res, 404, { error: 'not found' });
    if (TOKEN && req.headers['x-render-token'] !== TOKEN) return send(res, 401, { error: 'unauthorized' });
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > MAX_BODY) req.destroy();
      else chunks.push(d);
    });
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send(res, 400, { error: 'invalid JSON' });
      }
      if (!validSpec(body?.spec) || typeof body.files !== 'object') return send(res, 400, { error: 'invalid spec' });
      busy++;
      const t0 = Date.now();
      const job = (queue = queue.then(() => render(body.spec, body.files)));
      job
        .then((mp4) => {
          console.log(`[render] ${body.spec.seconds}s scene, ${body.spec.chars.length} character(s) in ${Date.now() - t0} ms`);
          send(res, 200, mp4, 'video/mp4');
        })
        .catch((err) => {
          console.error('[render] failed:', err?.message || err);
          send(res, 500, { error: String(err?.message || err).slice(0, 500) });
        })
        .finally(() => busy--);
      queue = job.catch(() => {});
    });
  })
  .listen(PORT, () => console.log(`revideo render service listening on :${PORT}`));
