// Test stills: node scripts/stills.mjs <plan.json> <outPrefix> <frame,frame,...> [scale]
// env: GL (angle on Windows with a GPU, swangle without one), CHROME (browser path; default: Remotion's own)
import { bundle } from "@remotion/bundler";
import { ensureBrowser, renderStill, selectComposition } from "@remotion/renderer";
import fs from "node:fs";
import path from "node:path";
const [planFile, prefix, frames, scale = "0.5"] = process.argv.slice(2);
const chromiumOptions = { gl: process.env.GL || (process.platform === "win32" ? "angle" : "swangle") };
const browserExecutable = process.env.CHROME || null;
if (!browserExecutable) await ensureBrowser();
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const serveUrl = await bundle({ entryPoint: path.join(ROOT, "src/index.ts"), publicDir: path.join(ROOT, "public") });
const inputProps = { plan: JSON.parse(fs.readFileSync(planFile, "utf8")) };
const composition = await selectComposition({ serveUrl, id: "Short", chromiumOptions, browserExecutable, inputProps });
const onBrowserLog = (l) => { if (process.env.VERBOSE || l.type === "error" || l.type === "warning") console.log(`[${l.type}]`, l.text.slice(0, 300)); };
for (const f of frames.split(",").map(Number)) {
  const t0 = Date.now();
  await renderStill({ composition, serveUrl, frame: f, output: `${prefix}${f}.jpg`, imageFormat: "jpeg", jpegQuality: 88, scale: Number(scale), chromiumOptions, browserExecutable, inputProps, timeoutInMilliseconds: 300000, onBrowserLog });
  console.log("still", f, ((Date.now() - t0) / 1000).toFixed(1) + "s");
}
