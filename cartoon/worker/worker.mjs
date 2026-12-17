// Velorafy cartoon render worker. Runs on the user's own PC (GPU), pulls jobs from the server over HTTPS
// (no open ports on the PC), renders them, keeps a copy in out\ and uploads the mp4 back.
// usage: node worker.mjs            (loop)      node worker.mjs --once           (one job then exit)
//        node worker.mjs --local spec.json      (render a spec file without the server; good for a first test)
// config: config.json next to this file: { "server": "https://velorafy.com/remotion", "token": "...", "python": "...", "concurrency": 2 }
import { bundle } from "@remotion/bundler";
import { ensureBrowser, renderMedia, selectComposition } from "@remotion/renderer";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlan, checkSpec } from "./plan.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.resolve(HERE, "..", "engine");
const cfgFile = path.join(HERE, "config.json");
const CFG = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {};
const SERVER = (process.env.CARTOON_SERVER || CFG.server || "https://velorafy.com/remotion").replace(/\/$/, "");
const TOKEN = process.env.CARTOON_TOKEN || CFG.token || "";
const PY = process.env.CARTOON_PYTHON || CFG.python || (process.platform === "win32" ? path.join(HERE, ".venv", "Scripts", "python.exe") : path.join(HERE, ".venv", "bin", "python"));
const FFMPEG = process.env.FFMPEG || CFG.ffmpeg || "ffmpeg";
const OUT = path.resolve(CFG.out_dir || path.join(HERE, "..", "out"));
const JOBS = path.resolve(CFG.work_dir || path.join(HERE, "..", "jobs"));
const GL = process.env.GL || CFG.gl || (process.platform === "win32" ? "angle" : "swangle");
const CONC = Number(process.env.CARTOON_CONCURRENCY || CFG.concurrency || 2);
const SCALE = Number(process.env.CARTOON_SCALE || CFG.scale || 1); // 1 = 1080x1920
// Windows laptops with two GPUs (Intel + NVIDIA): make Chrome's ANGLE use Direct3D 11 on the high-performance GPU.
// config.json "chrome_flags" adds to or overrides these (false removes one), e.g. { "use-adapter-luid": "..." }.
const CHROME_FLAGS = { ...(process.platform === "win32" ? { "use-angle": "d3d11", "force_high_performance_gpu": true, "ignore-gpu-blocklist": true } : {}), ...(CFG.chrome_flags || {}) };
const POLL = Number(CFG.poll_seconds || 20) * 1000;
const TTS = process.env.CARTOON_TTS || path.join(HERE, "tts.py");
const args = process.argv.slice(2);

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (method, p, body, headers = {}) => {
  const r = await fetch(SERVER + p, { method, body, signal: method === "GET" ? AbortSignal.timeout(60000) : undefined, headers: { Authorization: `Bearer ${TOKEN}`, ...headers }, duplex: body && typeof body !== "string" ? "half" : undefined });
  if (!r.ok && r.status !== 204) throw new Error(`${method} ${p}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r;
};
const progress = (id, stage, pct) => id && !id.startsWith("local-") && api("POST", `/cartoon/worker/${id}/progress`, JSON.stringify({ stage, pct }), { "Content-Type": "application/json" }).catch((e) => log("progress:", e.message));
const run = (cmd, a, opts = {}) => new Promise((res, rej) => {
  const p = spawn(cmd, a, { stdio: ["ignore", "pipe", "pipe"], ...opts, env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", ...(opts.env || {}) } });
  let out = "", err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  p.on("error", rej);
  p.on("close", (c) => (c === 0 ? res(out) : rej(new Error(`${path.basename(cmd)} exited ${c}: ${(err || out).slice(-800)}`))));
});

let serveUrl = null;
async function engine() {
  if (serveUrl) return serveUrl;
  log("bundling the engine (once)...");
  if (!process.env.CHROME) await ensureBrowser();
  serveUrl = await bundle({ entryPoint: path.join(ENGINE, "src/index.ts"), publicDir: path.join(ENGINE, "public") });
  return serveUrl;
}

async function renderJob(id, spec) {
  const errs = checkSpec(spec);
  if (errs.length) throw new Error("bad spec: " + errs.join("; "));
  const dir = path.join(JOBS, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "spec.json"), JSON.stringify(spec, null, 1));
  const t0 = Date.now();

  await progress(id, "voice", 5);
  log(id, "voice...");
  await run(PY, [TTS, path.join(dir, "spec.json"), dir]);
  const timing = JSON.parse(fs.readFileSync(path.join(dir, "timing.json"), "utf8"));

  const { plan, lines, report } = buildPlan(spec, timing);
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan));
  fs.writeFileSync(path.join(dir, "lines.json"), JSON.stringify(lines));
  fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify(report, null, 1));
  if (report.custom_failed.length) log(id, "custom shots replaced:", JSON.stringify(report.custom_failed));

  await progress(id, "music", 12);
  log(id, "music and sound effects...");
  await run(PY, [path.join(HERE, "audio", "score.py"), dir]);

  await progress(id, "render", 15);
  log(id, `render ${plan.total} frames (${(plan.total / 30).toFixed(1)} s), gl=${GL}, flags=${JSON.stringify(CHROME_FLAGS)}, concurrency=${CONC}...`);
  const url = await engine();
  const chromiumOptions = { gl: GL, flags: CHROME_FLAGS };
  const browserExecutable = process.env.CHROME || null;
  const comp = spec.on_twos ? "Short15" : "Short";
  const inputProps = { plan };
  const composition = await selectComposition({ serveUrl: url, id: comp, chromiumOptions, inputProps, browserExecutable });
  const silent = path.join(dir, "video.mp4");
  let last = 0;
  await renderMedia({
    composition, serveUrl: url, codec: "h264", outputLocation: silent, inputProps, chromiumOptions, browserExecutable, concurrency: CONC, scale: SCALE,
    muted: true, crf: 20, timeoutInMilliseconds: 600000,
    onProgress: ({ progress: p }) => { const pct = Math.round(15 + p * 80); if (pct >= last + 5) { last = pct; progress(id, "render", pct); log(id, `render ${Math.round(p * 100)}%`); } },
  });

  await progress(id, "mux", 96);
  const safe = String(spec.title || "short").replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60) || "short";
  fs.mkdirSync(OUT, { recursive: true });
  const final = path.join(OUT, `${new Date().toISOString().slice(0, 10)} ${safe} ${id.slice(0, 6)}.mp4`);
  await run(FFMPEG, ["-y", "-v", "error", "-i", silent, "-i", path.join(dir, "mix.wav"), "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", final]);
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  log(id, `done in ${secs} s ->`, final);
  return { final, report, secs: Number(secs) };
}

async function once() {
  const r = await api("GET", "/cartoon/worker/next");
  if (r.status === 204) return false;
  const job = await r.json();
  log("job", job.id, job.spec?.title || "");
  try {
    const { final, report, secs } = await renderJob(job.id, job.spec);
    await progress(job.id, "upload", 98);
    const size = fs.statSync(final).size;
    await api("PUT", `/cartoon/worker/${job.id}/video`, fs.createReadStream(final), {
      "Content-Type": "video/mp4", "Content-Length": String(size), "X-Render-Seconds": String(secs), "X-Render-Report": encodeURIComponent(JSON.stringify(report)).slice(0, 4000),
    });
    log(job.id, "uploaded", (size / 1e6).toFixed(1), "MB");
  } catch (e) {
    log(job.id, "FAILED:", e.message);
    await api("POST", `/cartoon/worker/${job.id}/fail`, JSON.stringify({ error: String(e.message).slice(0, 1500) }), { "Content-Type": "application/json" }).catch(() => {});
  }
  return true;
}

if (args[0] === "--local") {
  const spec = JSON.parse(fs.readFileSync(args[1], "utf8"));
  const { final } = await renderJob("local-" + Date.now().toString(36), spec);
  console.log("RESULT", final);
  process.exit(0);
}
if (!TOKEN) { console.error("No token: put it in config.json (\"token\")."); process.exit(1); }
log("worker started, server", SERVER);
// network errors are retried with a growing pause (20 s .. 5 min); the window says when the server answers again
let fails = 0, lastBeat = 0;
const why = (e) => [e.message, e.cause?.code, e.cause?.message].filter(Boolean).join(" / ");
for (;;) {
  let had = false;
  try {
    had = await once();
    if (fails) log(`server reachable again (after ${fails} failed ${fails === 1 ? "try" : "tries"})`);
    fails = 0;
    if (Date.now() - lastBeat > 30 * 60000) { lastBeat = Date.now(); log("online, waiting for jobs"); }
  } catch (e) {
    fails++;
    log(`poll failed (${fails}): ${why(e)}; retrying in ${Math.min(300, POLL / 1000 * fails)} s`);
    if (/HTTP 401/.test(e.message)) log("the server refused the worker token: run setup again with a new one-time code");
  }
  if (args.includes("--once")) break;
  if (fails) await sleep(Math.min(300000, POLL * fails));
  else if (!had) await sleep(POLL);
}
