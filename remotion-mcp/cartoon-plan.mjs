// Turns a job spec (written by Studio's model) + narration timings into the engine's plan.
// Spec: { title, language, voice?, speed?, scale?, cast?, army?, on_twos?,
//         lines: [{ text, say?, mood?, title?, shots: [{ type, who?, other?, mood?, light?, code?, fallback?, sfx? }] }] }
import vm from "node:vm";

export const SHOT_TYPES = ["hook_gate", "gate_closeup", "caravan_road", "caravan_arrives", "arrest", "aftermath", "leader_camp", "riders_depart", "throne", "throne_close", "throne_visitors", "sent_back", "city_aerial", "herders", "charge", "siege", "gate_falls", "town_burning", "city_conquered", "alone_island", "custom"];
const MOODS = ["hook", "story", "trade", "travel", "calm", "dark", "tense", "wait", "light", "funny", "battle", "epic", "sad", "ending"];
const BANNED = /\b(fetch|XMLHttpRequest|WebSocket|import|require|process|eval|Function|globalThis|window|document|self|top|parent|localStorage|indexedDB|navigator|location|setTimeout|setInterval|Worker|constructor|__proto__|prototype)\b/;
const SPOT_KEYS = ["town_gate", "town_inside", "town_wall_front", "road_mid", "camp", "steppe", "palace_front", "throne", "capital_gate", "capital_inside", "island"];

/** Same rules as the engine, plus a dry run in a sandbox with a time limit (catches errors and endless loops). */
export function checkCustom(code) {
  if (typeof code !== "string" || !code.trim()) return "empty code";
  if (code.length > 6000) return "code longer than 6000 characters";
  const m = code.match(BANNED);
  if (m) return `"${m[1]}" is not allowed`;
  const spots = Object.fromEntries(SPOT_KEYS.map((k, i) => [k, [i * 10, 0, -i * 10]]));
  const src = `"use strict"; const {f,k,sec,t,ease,lerp,mix,spots,road,cam,view,move,person,crowd,rider,riders,camel,camels,sheep,puff,burst,flash} = api;\n${code}`;
  let fn;
  try { fn = vm.runInNewContext(`(function(api){${src}\n})`, {}, { timeout: 200 }); } catch (e) { return "does not compile: " + String(e.message || e).slice(0, 200); }
  for (const k of [0, 0.37, 0.5, 0.83, 1]) {
    let camSet = false;
    const api = {
      f: Math.round(k * 120), k, sec: k * 4, t: 10 + k * 4, ease: (x) => x, lerp: (a, b, x) => a + (b - a) * x,
      mix: (a, b, x) => [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * x), spots, road: () => [0, 0, 0],
      cam: () => { camSet = true; }, view: () => { camSet = true; }, move: () => { camSet = true; },
      person() {}, crowd() {}, rider() {}, riders() {}, camel() {}, camels() {}, sheep() {}, puff() {}, burst() {}, flash() {},
    };
    try {
      const r = vm.runInNewContext("fn(api)", { fn, api }, { timeout: 200 });
      if (r && typeof r === "object" && Array.isArray(r.pos)) camSet = true;
    } catch (e) { return `fails at k=${k}: ` + String(e.message || e).slice(0, 200); }
    if (!camSet) return "sets no camera (call cam(...) or move(...), or return {pos, look})";
  }
  return null;
}

/** timing = { lines: [{s,e}], words: [{w,s,e}], seconds } from tts.py */
export function buildPlan(spec, timing) {
  const fps = 30, report = { custom: 0, custom_failed: [], fixed: [] };
  const total = Math.ceil(timing.seconds * fps);
  const shots = [], titles = [], title_times = [], lines = [];
  spec.lines.forEach((ln, i) => {
    const t0 = i === 0 ? 0 : timing.lines[i].s - 0.05;
    const t1 = i === spec.lines.length - 1 ? timing.seconds : timing.lines[i + 1].s - 0.05;
    const a0 = Math.round(t0 * fps), b0 = i === spec.lines.length - 1 ? total : Math.round(t1 * fps);
    lines.push({ s: timing.lines[i].s, e: timing.lines[i].e, mood: MOODS.includes(ln.mood) ? ln.mood : i === 0 ? "hook" : "story" });
    let list = (Array.isArray(ln.shots) && ln.shots.length ? ln.shots : [{ type: "city_aerial" }]).slice(0, 4);
    // a shot shorter than ~1.6 s reads as a flicker: keep fewer shots on short lines
    const maxN = Math.max(1, Math.floor((b0 - a0) / (1.6 * fps)));
    if (list.length > maxN) { report.fixed.push(`line ${i + 1}: ${list.length} shots cut to ${maxN}`); list = list.slice(0, maxN); }
    list.forEach((s, j) => {
      const a = a0 + Math.round(((b0 - a0) * j) / list.length), b = a0 + Math.round(((b0 - a0) * (j + 1)) / list.length);
      const out = { a, b, type: SHOT_TYPES.includes(s.type) ? s.type : "city_aerial" };
      if (!SHOT_TYPES.includes(s.type)) report.fixed.push(`line ${i + 1}: unknown shot type "${s.type}" -> city_aerial`);
      for (const k of ["who", "other", "mood", "light", "fallback", "sfx"]) if (s[k] != null) out[k] = s[k];
      if (out.type === "custom") {
        report.custom++;
        if (!SHOT_TYPES.includes(out.fallback) || out.fallback === "custom") out.fallback = "city_aerial";
        const err = checkCustom(s.code);
        if (err) { report.custom_failed.push({ line: i + 1, error: err }); out.type = out.fallback; }
        else out.code = s.code;
      }
      shots.push(out);
    });
    if (ln.title) {
      const a = Math.round(timing.lines[i].s * fps);
      titles.push({ a, b: Math.min(b0, a + Math.round(2.5 * fps)), text: String(ln.title).slice(0, 24) });
      title_times.push(timing.lines[i].s);
    }
  });
  const flash = spec.lines.length > 1 ? Math.round((timing.lines[0].e + 0.05) * fps) : undefined;
  const plan = { fps, total, flash_at: flash, shots, titles, title_times, words: timing.words, scale: spec.scale || "hijaz", seed: spec.seed || 7 };
  if (spec.cast && typeof spec.cast === "object") plan.cast = spec.cast;
  if (spec.army && typeof spec.army === "object") plan.army = spec.army;
  return { plan, lines, report };
}

/** Light check of a spec before it is queued (server and worker both use it). */
export function checkSpec(spec) {
  const errs = [];
  if (!spec || typeof spec !== "object") return ["spec must be an object"];
  if (!Array.isArray(spec.lines) || spec.lines.length < 3 || spec.lines.length > 20) errs.push("lines: 3 to 20 narration lines");
  else spec.lines.forEach((l, i) => {
    if (!l || typeof l.text !== "string" || !l.text.trim()) errs.push(`line ${i + 1}: text missing`);
    else if (l.text.length > 400) errs.push(`line ${i + 1}: text longer than 400 characters`);
    if (l && l.shots != null && !Array.isArray(l.shots)) errs.push(`line ${i + 1}: shots must be a list`);
  });
  const words = (spec.lines || []).reduce((n, l) => n + String(l?.text || "").split(/\s+/).length, 0);
  if (words > 260) errs.push(`about ${words} words: keep the narration under 260 words (about 90 s)`);
  return errs;
}
