// One Remotion job in its own process: node worker.mjs <job.json>
// job: { mode: "check" | "still" | "render", project, composition, frame, out, maxSeconds, maxSide, concurrency }
// Writes the result as JSON to job.result.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';

import { installSocketGuard } from './egress.js';

// Remotion downloads the video's media in this process (assets, <OffthreadVideo>, its /proxy endpoint that the
// page can call): no connection from here may reach an internal address
installSocketGuard();

const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const base = process.env.REMOTION_BASE || path.join(path.dirname(new URL(import.meta.url).pathname), 'remotion-base');
const require = createRequire(path.join(base, 'package.json'));
const { bundle } = require('@remotion/bundler');
const { getCompositions, renderStill, renderMedia, selectComposition } = require('@remotion/renderer');

const browserExecutable = process.env.REMOTION_BROWSER_EXECUTABLE || null;
const chromiumOptions = { gl: 'swangle' };
const logs = [];
const bundleDir = path.join(job.project, '.bundle');
const done = (r) => {
  fs.writeFileSync(job.result, JSON.stringify(r));
  for (const d of [bundleDir, process.env.TMPDIR]) {
    try {
      if (d && (d.startsWith(job.project) || /\/rj-[0-9a-f]+$/.test(d))) fs.rmSync(d, { recursive: true, force: true }); // bundle ~20 MB, temp files
    } catch {}
  }
  process.exit(0);
};

function short(err) {
  const msg = String(err?.stack || err?.message || err);
  return msg
    .split('\n')
    .filter((l) => !/node_modules|node:internal/.test(l))
    .join('\n')
    .slice(0, 4000);
}

/** TypeScript errors of the project. tsc also lists every file it read: if one is outside the project and the
 * shared packages (a trick to make tsc print another file's content in an error), only that is reported. */
async function typeErrors() {
  let out;
  try {
    const r = await promisify(execFile)(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '--listFiles', '-p', job.project], {
      timeout: 120000,
      maxBuffer: 16 << 20,
    });
    out = String(r.stdout || '') + String(r.stderr || '');
  } catch (err) {
    out = String(err.stdout || '') + String(err.stderr || '');
  }
  const okRoots = [fs.realpathSync(job.project) + path.sep, fs.realpathSync(path.join(base, 'node_modules')) + path.sep];
  const outside = out
    .split('\n')
    .filter((l) => l.startsWith('/'))
    .map((l) => {
      try {
        return fs.realpathSync(l.trim());
      } catch {
        return l.trim();
      }
    })
    .filter((f) => !okRoots.some((r) => f.startsWith(r)));
  if (outside.length) return { outside: true, errors: ['A file outside the project was imported; remove that import.'] };
  return {
    outside: false,
    errors: out
      .split('\n')
      .filter((l) => l.includes('error TS'))
      .map((l) => l.replace(job.project + '/', ''))
      .slice(0, 30),
  };
}

/** Relative/absolute module paths in the sources that point outside the project (also catches type-only
 * imports, which webpack never sees but TypeScript would read and print in its errors). */
function outsideImports() {
  const src = path.join(job.project, 'src');
  const bad = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(tsx?|json|css)$/.test(e.name)) {
        const text = fs.readFileSync(p, 'utf8');
        const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+|<reference\s+path\s*=\s*|url\(\s*)['"]([^'"]+)['"]/g;
        let m;
        while ((m = re.exec(text))) {
          const spec = m[1];
          if (!spec.startsWith('.') && !spec.startsWith('/')) continue; // a package name
          const target = path.resolve(path.dirname(p), spec);
          if (target !== src && !target.startsWith(src + path.sep)) bad.push(`${path.relative(job.project, p)}: ${spec}`);
        }
      }
    }
  };
  walk(src);
  return bad;
}

try {
  const entry = path.join(job.project, 'src', 'index.ts');
  const outside = outsideImports();
  if (outside.length) done({ ok: false, stage: 'imports', error: `Imports outside the project's src/ are not allowed: ${outside.slice(0, 5).join('; ')}` });
  if (!fs.existsSync(entry)) done({ ok: false, error: 'src/index.ts is missing (it must call registerRoot)' });

  // agent code may import only its own project files and the shared packages (not other users' files)
  const allowed = [fs.realpathSync(job.project) + path.sep, fs.realpathSync(path.join(base, 'node_modules')) + path.sep];
  const jail = {
    apply(compiler) {
      compiler.hooks.normalModuleFactory.tap('ProjectJail', (nmf) => {
        nmf.hooks.afterResolve.tap('ProjectJail', (data) => {
          const res = String(data.createData?.resource || data.resource || '').split('?')[0];
          if (!res || res.startsWith('data:')) return;
          let real = res;
          try {
            real = fs.realpathSync(res);
          } catch {}
          if (!allowed.some((a) => real.startsWith(a))) {
            throw new Error(`Import outside the project is not allowed: ${path.relative(job.project, res)}`);
          }
        });
      });
    },
  };
  const serveUrl = await bundle({
    entryPoint: entry,
    outDir: bundleDir,
    enableCaching: false, // a webpack cache is ~100 MB per project
    onProgress: () => {},
    webpackOverride: (c) => ({ ...c, plugins: [...(c.plugins || []), jail] }),
  }).catch((err) => done({ ok: false, stage: 'bundle', error: short(err) }));

  const comps = await getCompositions(serveUrl, {
    browserExecutable,
    chromiumOptions,
    timeoutInMilliseconds: 60000,
    onBrowserLog: (l) => logs.push(`${l.type}: ${l.text}`.slice(0, 300)),
  }).catch((err) => done({ ok: false, stage: 'compositions', error: short(err), browser_log: logs.slice(-15) }));

  const list = comps.map((c) => ({
    id: c.id,
    width: c.width,
    height: c.height,
    fps: c.fps,
    durationInFrames: c.durationInFrames,
    seconds: +(c.durationInFrames / c.fps).toFixed(2),
  }));
  const problems = [];
  for (const c of list) {
    if (c.seconds > job.maxSeconds) problems.push(`${c.id}: ${c.seconds}s is longer than the limit (${job.maxSeconds}s)`);
    if (Math.max(c.width, c.height) > job.maxSide) problems.push(`${c.id}: ${c.width}x${c.height} is larger than ${job.maxSide}px`);
  }

  if (job.mode === 'check') {
    const ts = await typeErrors();
    if (ts.outside) done({ ok: false, stage: 'imports', error: ts.errors[0] });
    done({ ok: problems.length === 0, compositions: list, problems, type_errors: ts.errors, browser_log: logs.slice(-10) });
  }

  if (!job.composition) done({ ok: false, error: 'composition is required', compositions: list });
  const comp = await selectComposition({ serveUrl, id: job.composition, browserExecutable, chromiumOptions }).catch((err) =>
    done({ ok: false, stage: 'composition', error: short(err), compositions: list }),
  );
  const mine = problems.filter((p) => p.startsWith(comp.id + ':'));
  if (mine.length) done({ ok: false, error: mine.join('; ') });

  if (job.mode === 'still') {
    const frame = Math.max(0, Math.min(comp.durationInFrames - 1, Number(job.frame) || 0));
    await renderStill({
      composition: comp,
      serveUrl,
      output: job.out,
      frame,
      imageFormat: 'jpeg',
      jpegQuality: 85,
      scale: job.scale || 1,
      browserExecutable,
      chromiumOptions,
      timeoutInMilliseconds: 60000,
      onBrowserLog: (l) => logs.push(`${l.type}: ${l.text}`.slice(0, 300)),
    }).catch((err) => done({ ok: false, stage: 'still', error: short(err), browser_log: logs.slice(-15) }));
    done({ ok: true, frame, file: job.out });
  }

  let last = -1;
  await renderMedia({
    composition: comp,
    serveUrl,
    codec: 'h264',
    outputLocation: job.out,
    concurrency: job.concurrency || 2,
    x264Preset: 'veryfast', // encoding several times faster than the default 'medium'; same look, slightly larger file
    scale: job.scale || 1, // 0.5 = draft: a quarter of the pixels
    browserExecutable,
    chromiumOptions,
    timeoutInMilliseconds: 60000,
    onBrowserLog: (l) => logs.push(`${l.type}: ${l.text}`.slice(0, 300)),
    onProgress: ({ progress }) => {
      const p = Math.floor(progress * 100);
      if (p !== last && p % 5 === 0) {
        last = p;
        fs.writeFileSync(job.progress, String(p));
      }
    },
  }).catch((err) => done({ ok: false, stage: 'render', error: short(err), browser_log: logs.slice(-15) }));
  const sc = job.scale || 1;
  done({ ok: true, file: job.out, seconds: +(comp.durationInFrames / comp.fps).toFixed(2), width: Math.round(comp.width * sc), height: Math.round(comp.height * sc) });
} catch (err) {
  done({ ok: false, error: short(err), browser_log: logs.slice(-15) });
}
