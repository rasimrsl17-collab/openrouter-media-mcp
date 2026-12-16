// Generic story timeline for cartoon shorts: the shots come from a plan (Remotion inputProps), each shot is one of a
// fixed set of shot types built on the Otrar world (a walled town with a gate, a steppe road, a camp, a walled capital
// with a palace and throne, and an island in the sea). Based on the Otrar sample (claude-animated-shorts, MIT).
// The worker (cartoon/worker) turns a Studio spec (lines + shot names) into the plan with frame times from the voice.
import * as THREE from "three";
import { Pen, bodyFront, bodySide, Outfit, Expr, FrontOpts, SideOpts, SKINS, fxContact, fxPuff } from "./toon";
import { camel, horseRider, sheep, lostTurban, mongolHat, burst } from "./animals";
import { BODY, geoCard } from "./cast";

export type V3 = [number, number, number];
export const CAMP: V3 = [160, 0, 120];
export const CAP: V3 = [-260, 0, 165];
export const ISLAND: V3 = [1100, 0, -500];
const PZ = CAP[2] - 6; // palace front line
const CX = CAP[0];

export const SHOT_TYPES = [
  "hook_gate", "gate_closeup", "caravan_road", "caravan_arrives", "arrest", "aftermath",
  "leader_camp", "riders_depart", "throne", "throne_close", "throne_visitors", "sent_back",
  "city_aerial", "herders", "charge", "siege", "gate_falls", "town_burning", "city_conquered", "alone_island", "custom",
] as const;
export type ShotType = (typeof SHOT_TYPES)[number];

export type Light = "day" | "golden";
export type ShotDef = {
  id: number; a: number; b: number; type: ShotType; light: Light; who?: string; other?: string; mood?: Expr;
  sunAz?: number; sunEl?: number; fog?: [number, number]; shadowR?: number; flagAt?: number; cInf: number;
  /** custom shots: the body of a function (api) => camera, written per video by the Studio model */
  code?: string; fn?: CustomFn | null; failed?: string;
};
export type CastDef = {
  look: "ruler" | "conqueror" | "noble" | "merchant" | "guard" | "warrior" | "envoy" | "commoner";
  color?: string; hat?: string; beard?: boolean; skin?: number;
};
export type PlanShot = { type: ShotType; a: number; b: number; who?: string; other?: string; mood?: Expr; light?: Light; code?: string; fallback?: ShotType };
export type Plan = {
  fps?: number; total: number; flash_at?: number; shots: PlanShot[];
  titles?: { a: number; b: number; text: string }[]; words?: { w: string; s: number; e: number }[];
  cast?: Record<string, CastDef>; army?: { hat?: string; colors?: string[]; caps?: string[] };
};

// per type: light, depth of field (cInf) and sun/shadow settings taken from the Otrar shots
const TYPE_DEF: Record<ShotType, Partial<ShotDef> & { cInf: number; light: Light }> = {
  hook_gate: { cInf: 14, sunAz: 140, light: "day" },
  gate_closeup: { cInf: 14, sunAz: 140, light: "day" },
  caravan_road: { cInf: 6, light: "day" },
  caravan_arrives: { cInf: 4, sunAz: 130, light: "day" },
  arrest: { cInf: 8, sunAz: 140, light: "day" },
  aftermath: { cInf: 10, light: "day" },
  leader_camp: { cInf: 12, light: "day" },
  riders_depart: { cInf: 6, light: "day" },
  throne: { cInf: 12, light: "day" },
  throne_close: { cInf: 14, light: "day" },
  throne_visitors: { cInf: 8, light: "day" },
  sent_back: { cInf: 12, light: "day" },
  city_aerial: { cInf: 0, shadowR: 170, light: "day" },
  herders: { cInf: 8, light: "day" },
  charge: { cInf: 6, shadowR: 70, light: "day" },
  siege: { cInf: 0, shadowR: 110, light: "day" },
  gate_falls: { cInf: 4, light: "day" },
  town_burning: { cInf: 0, shadowR: 160, light: "golden" },
  city_conquered: { cInf: 0, shadowR: 170, light: "golden" },
  alone_island: { cInf: 10, fog: [120, 1100], light: "golden" },
  custom: { cInf: 8, light: "day" },
};
// who stands in the shot when the plan names nobody
const DEFAULT_WHO: Partial<Record<ShotType, CastDef["look"]>> = {
  hook_gate: "noble", gate_closeup: "noble", caravan_arrives: "noble", arrest: "noble", leader_camp: "conqueror", riders_depart: "conqueror",
  throne: "ruler", throne_close: "ruler", throne_visitors: "ruler", sent_back: "ruler", alone_island: "ruler",
};

export let FPS = 30;
export let TOTAL = 300;
export let FLASH_AT = -100;
export let SHOTS: ShotDef[] = [];
export let TITLES: { a: number; b: number; text: string }[] = [];
export let WORDS: { w: string; s: number; e: number }[] = [];
/** shot ids from which the conquerors' flags fly over the town (gate_falls) and the capital (city_conquered) */
export let FLAGS_FROM = { otrar: 1e9, capital: 1e9 };
let CAST: Record<string, Outfit> = {};
let ARMY: { hat: string; colors: string[]; caps: string[] } = { hat: "mongol", colors: ["#3f6f8a", "#7a5a3a", "#2f5f9a", "#5a6a3a"], caps: ["#b8322c", "#2f5f9a", "#6a4a2a", "#b8322c"] };
let current: Plan | null = null;
const FALL_AT = new Map<number, number>();

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const ease = (x: number) => { const k = clamp01(x); return k * k * (3 - 2 * k); };
const L3 = (a: V3, b: V3, k: number): V3 => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
const hh = (i: number, s = 0) => { const v = Math.sin(i * 127.1 + s * 311.7) * 43758.5453; return v - Math.floor(v); };
const HEX = /^#[0-9a-fA-F]{6}$/;
const col = (c: string | undefined, d: string) => (c && HEX.test(c) ? c : d);

// ---------------- cast ----------------
const MSKIN = ["#f0c49a", "#e8b98a", "#f5c9a0", "#dcaa7a"];
const army = (v: number, beard = v % 2 === 0): Outfit => ({
  jacket: ARMY.colors[v % ARMY.colors.length], pants: "#3b3f52", boots: "#3a2a20", hat: ARMY.hat, cap: ARMY.caps[v % ARMY.caps.length],
  moustache: "#3a2a20", beard: beard ? "#3a2a20" : undefined, skin: MSKIN[v % 4], sash: "#e8b93a", ...(ARMY.hat === "helmet" ? { spear: true } : {}),
});
const merchant = (v: number): Outfit => ({ jacket: ["#c07a3a", "#3f6fb5", "#8c3b4a", "#5d7a3a", "#b5653f"][v % 5], pants: "#3b3f52", boots: "#5a3b2a",
  dress: ["#d9a441", "#4a7ac2", "#a84a5a", "#6d8a4a", "#c8784a"][v % 5], hat: "turban", turban: ["#f4efe2", "#e8c45a", "#f4efe2", "#9fd0e0", "#f4efe2"][v % 5],
  beard: v % 3 === 1 ? undefined : ["#3a2a20", "#5a4a3a", "#2a1e18"][v % 3], moustache: "#3a2a20", skin: SKINS[(v + 1) % 4] });
const guard = (v: number): Outfit => ({ jacket: "#8a2f2f", pants: "#3b3f52", boots: "#3a2a20", hat: "helmet", spear: true, belt: "#d9c08a", moustache: "#2a201a", skin: SKINS[(v + 2) % 4] });

const outfitOf = (d: CastDef, v = 0): Outfit => {
  const skin = d.skin !== undefined ? SKINS[Math.abs(Math.round(d.skin)) % 4] : undefined;
  let o: Outfit;
  switch (d.look) {
    case "ruler": o = { jacket: col(d.color, "#6a3fa0"), pants: "#3b3f52", boots: "#4a3426", dress: col(d.color, "#7b4bb5"), hat: "crown", beard: "#2a1e18", moustache: "#2a1e18", build: "stout", skin: SKINS[1], sash: "#e8b93a" }; break;
    case "conqueror": o = { jacket: col(d.color, "#2f5f9a"), pants: "#3b3f52", boots: "#3a2a20", hat: ARMY.hat, cap: "#c8902c", beard: "#5a4a3a", moustache: "#5a4a3a", sash: "#e8b93a", build: "stout", skin: "#f0c49a" }; break;
    case "noble": o = { jacket: col(d.color, "#2f7a6a"), pants: "#3b3f52", boots: "#4a3426", dress: col(d.color, "#2a6a5c"), hat: "turban", turban: "#f4efe2", beard: "#3a2a20", moustache: "#3a2a20", build: "stout", skin: SKINS[1] }; break;
    case "merchant": o = merchant(v); break;
    case "guard": o = guard(v); break;
    case "warrior": o = army(v); break;
    case "envoy": o = { ...army(v + 1), cap: "#2f5f9a" }; break;
    default: o = { jacket: col(d.color, "#8a6a3a"), pants: "#3b3f52", boots: "#5a3b2a", hat: "cap", cap: "#7a5a3a", moustache: v % 2 ? "#3a2a20" : undefined, skin: SKINS[(v + 1) % 4] };
  }
  if (d.color && HEX.test(d.color) && (d.look === "merchant" || d.look === "guard" || d.look === "warrior" || d.look === "envoy")) o = { ...o, jacket: d.color };
  if (d.hat) o = { ...o, hat: d.hat === "none" ? null : d.hat, ...(d.hat === "helmet" ? { spear: o.spear ?? false } : {}) };
  if (d.beard === false) o = { ...o, beard: undefined };
  if (d.beard === true && !o.beard) o = { ...o, beard: "#3a2a20" };
  if (skin) o = { ...o, skin };
  return o;
};
const who = (s: ShotDef, look?: CastDef["look"]): Outfit => {
  if (s.who && CAST[s.who]) return CAST[s.who];
  return outfitOf({ look: look ?? DEFAULT_WHO[s.type] ?? "noble" });
};
const others = (s: ShotDef, v: number, look: CastDef["look"], shaved = false): Outfit => {
  const base = s.other && CAST[s.other] ? CAST[s.other] : outfitOf({ look }, v);
  return shaved ? { ...base, beard: undefined, moustache: undefined } : base;
};

/** Load a plan (called before the world is built; same plan object = no work). */
export function initStory(plan: Plan) {
  if (current === plan) return;
  current = plan;
  FPS = plan.fps ?? 30;
  TOTAL = Math.max(30, Math.round(plan.total));
  FLASH_AT = plan.flash_at ?? -100;
  ARMY = {
    hat: plan.army?.hat ?? "mongol",
    colors: (plan.army?.colors ?? []).filter((c) => HEX.test(c)).length ? plan.army!.colors!.filter((c) => HEX.test(c)) : ["#3f6f8a", "#7a5a3a", "#2f5f9a", "#5a6a3a"],
    caps: (plan.army?.caps ?? []).filter((c) => HEX.test(c)).length ? plan.army!.caps!.filter((c) => HEX.test(c)) : ["#b8322c", "#2f5f9a", "#6a4a2a", "#b8322c"],
  };
  CAST = {};
  for (const [k, d] of Object.entries(plan.cast ?? {})) CAST[k] = outfitOf(d);
  SHOTS = plan.shots.map((p, i) => {
    const d = TYPE_DEF[p.type] ?? TYPE_DEF.city_aerial;
    const sd: ShotDef = { ...d, id: i + 1, a: Math.round(p.a), b: Math.round(p.b), type: p.type, light: p.light ?? d.light, who: p.who, other: p.other, mood: p.mood };
    if (p.type === "custom") {
      sd.code = p.code ?? "";
      sd.fn = compileCustom(sd.code);
      if (!sd.fn) { sd.type = p.fallback && p.fallback !== "custom" ? p.fallback : "city_aerial"; Object.assign(sd, { ...TYPE_DEF[sd.type], light: p.light ?? TYPE_DEF[sd.type].light }); }
    }
    return sd;
  });
  if (!SHOTS.length) SHOTS = [{ ...TYPE_DEF.city_aerial, id: 1, a: 0, b: TOTAL, type: "city_aerial" }];
  SHOTS[SHOTS.length - 1].b = Math.max(SHOTS[SHOTS.length - 1].b, TOTAL);
  FALL_AT.clear();
  const firstFall = SHOTS.find((s) => s.type === "gate_falls");
  const firstConq = SHOTS.find((s) => s.type === "city_conquered" || s.type === "town_burning");
  for (const s of SHOTS) if (s.type === "gate_falls") { s.flagAt = s.a + Math.round(0.55 * (s.b - s.a)); FALL_AT.set(s.id, s.a + Math.round(0.19 * (s.b - s.a))); }
  FLAGS_FROM = { otrar: firstFall?.id ?? firstConq?.id ?? 1e9, capital: SHOTS.find((s) => s.type === "city_conquered")?.id ?? 1e9 };
  TITLES = plan.titles ?? [];
  WORDS = plan.words ?? [];
}

export const shotAt = (f: number) => SHOTS.find((s) => f >= s.a && f < s.b) ?? SHOTS[SHOTS.length - 1];
export const layersAt = (f: number): { id: number; alpha: number }[] => [{ id: shotAt(f).id, alpha: 1 }];
export const dofAt = (f: number) => ({ cInf: shotAt(f).cInf, focus: undefined as undefined | ((f: number) => V3) });

export type Cam = { pos: V3; look: V3; fov: number; roll: number };
const kOf = (s: ShotDef, f: number) => clamp01((f - s.a) / Math.max(1, s.b - s.a));
const mv = (s: ShotDef, f: number, p0: V3, p1: V3, l0: V3, l1: V3, fov = 38, roll: [number, number] = [0, 0], e = true): Cam => {
  const k0 = kOf(s, f), k = e ? ease(k0) : k0;
  return { pos: L3(p0, p1, k), look: L3(l0, l1, k), fov, roll: roll[0] + (roll[1] - roll[0]) * k };
};

// the caravan road from the gate (s = 0) to the camp (s = 1)
const ROAD_ANG = Math.atan2(118, 150), RNX = -Math.sin(ROAD_ANG), RNZ = Math.cos(ROAD_ANG);
export const roadPt = (s: number, off = 0): V3 => {
  const wig = 6 * Math.sin(s * 7) + off;
  return [150 * s + wig * RNX, 0, -8 + 118 * s + wig * RNZ];
};
const roadDir = (s: number): [number, number] => { const a = roadPt(s + 0.002), b = roadPt(s - 0.002), l = Math.hypot(b[0] - a[0], b[2] - a[2]); return [(b[0] - a[0]) / l, (b[2] - a[2]) / l]; };
const ROAD_LEN = 190;
const caravanS = (s: ShotDef, f: number) => 0.47 - ((f - s.a) / FPS) * (1.4 / ROAD_LEN);

export const camAt = (id: number, f: number): Cam => {
  const s = SHOTS[id - 1];
  switch (s.type) {
    case "hook_gate": return mv(s, f, [0, 1.75, 2.8], [0, 1.72, -0.9], [0, 1.65, -5.2], [0, 1.78, -5.2], 38);
    case "gate_closeup": return mv(s, f, [0.5, 1.75, -1.4], [0.2, 1.78, -2.2], [0, 1.7, -5.5], [0, 1.82, -5.5], 36);
    case "caravan_road": {
      const sm = caravanS(s, f) + 0.035, T = roadPt(sm), [dx, dz] = roadDir(sm);
      return { pos: [T[0] - dx * 10 + RNX * 9.5, 2.8, T[2] - dz * 10 + RNZ * 9.5], look: [T[0] + dx * 7, 1.6, T[2] + dz * 7], fov: 40, roll: 0 };
    }
    case "caravan_arrives": return mv(s, f, [24, 5, 24], [19, 4.2, 18], [2, 3.2, -6], [1, 3.0, -6], 40);
    case "arrest": return mv(s, f, [2.2, 1.9, 4.5], [2.0, 1.85, 3.6], [1.2, 1.4, -3], [1.4, 1.4, -3], 40);
    case "aftermath": return mv(s, f, [7.5, 0.7, 11], [6.6, 0.75, 9.6], [4.5, 0.6, 2.5], [4.5, 0.6, 2.5], 36);
    case "leader_camp": return mv(s, f, [161.6, 1.9, 137.5], [160.5, 1.8, 134], [160, 1.7, 129], [160, 1.78, 129], 36);
    case "riders_depart": return mv(s, f, [167, 2.2, 143], [166, 2.4, 142], [150, 1.9, 135], [146, 1.9, 135], 38);
    case "throne": return mv(s, f, [CX + 1.2, 2.0, PZ + 10], [CX + 0.4, 1.95, PZ + 7.6], [CX, 1.7, PZ + 2.4], [CX, 1.8, PZ + 2.4], 36);
    case "throne_close": return mv(s, f, [CX + 0.5, 1.95, PZ + 5.8], [CX + 0.3, 1.92, PZ + 5.1], [CX, 1.92, PZ + 2.4], [CX, 1.92, PZ + 2.4], 34, [0, -0.14]);
    case "throne_visitors": return mv(s, f, [CX + 7.5, 2.6, PZ + 13], [CX + 6.5, 2.5, PZ + 12], [CX, 1.4, PZ + 5], [CX, 1.5, PZ + 5], 38);
    case "sent_back": return mv(s, f, [CX, 1.7, PZ + 17.5], [CX, 1.7, PZ + 16], [CX, 1.5, PZ + 9], [CX, 1.5, PZ + 9.5], 36);
    case "city_aerial": return mv(s, f, [CX + 55, 48, PZ + 105], [CX + 40, 40, PZ + 85], [CX, 10, PZ - 5], [CX, 12, PZ - 10], 40);
    case "herders": return mv(s, f, [42, 1.6, 172], [38.5, 1.6, 171], [30, 1.3, 161], [29, 1.3, 161], 38);
    case "charge": return mv(s, f, [18, 1.4, 45], [17, 1.6, 47], [0, 2.4, 80], [0, 2.6, 76], 42);
    case "siege": return mv(s, f, [42, 14, 42], [38, 13, 40], [0, 4, -15], [0, 4.5, -15], 40);
    case "gate_falls": return mv(s, f, [7, 3.2, 22], [6, 3.6, 19], [0, 5, -9], [0, 6, -9], 40);
    case "town_burning": return mv(s, f, [55, 30, 45], [48, 27, 38], [0, 6, -40], [0, 7, -40], 40);
    case "city_conquered": return mv(s, f, [CX + 60, 30, PZ + 95], [CX + 50, 36, PZ + 105], [CX, 12, PZ - 5], [CX, 14, PZ - 5], 40);
    case "custom": return runCustom(s, f, null) ?? { pos: [30, 20, 60], look: [0, 4, -10], fov: 40, roll: 0 };
    case "alone_island": {
      const k = kOf(s, f), e = k * k * k * (k * (6 * k - 15) + 10) * 0.9 + 0.1 * k;
      return { pos: L3([ISLAND[0] + 0.5, 1.75, ISLAND[2] + 3.4], [ISLAND[0] + 4, 16, ISLAND[2] + 34], e), look: L3([ISLAND[0], 1.75, ISLAND[2]], [ISLAND[0], 1, ISLAND[2]], e), fov: 38, roll: 0 };
    }
  }
  return { pos: [0, 2, 10], look: [0, 1, 0], fov: 40, roll: 0 };
};

// ---------------- placements ----------------
export type Place = { key: string; draw: (p: Pen) => void; geo: THREE.BufferGeometry; size: [number, number, number]; x: number; y: number; z: number; scale?: number; mirror?: boolean; yaw?: number; roll?: number };
export type FxPlace = { key: string; cw: number; ch: number; k?: number; draw: (p: Pen) => void; x: number; y: number; z: number; w: number; h: number; flat?: boolean; rot?: number; soft?: boolean };
export type CamInfo = { pos: THREE.Vector3; right: THREE.Vector3; sun: THREE.Vector3 };
export type Stage = { places: Place[]; fx: FxPlace[] };

const OUT_H = 1280;
const KS = [2.5, 1.5, 0.8, 0.4];
const kFor = (cam: CamInfo, x: number, y: number, z: number, hM: number, designH: number, fovDeg: number) => {
  const d = Math.max(0.5, cam.pos.distanceTo(new THREE.Vector3(x, y, z)));
  const px = (hM / (2 * d * Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2))) * OUT_H;
  const need = (px * 1.25) / designH;
  let k = KS[0];
  for (const c of KS) if (c >= need) k = c;
  return k;
};
const light2D = (cam: CamInfo, mirror: boolean) => {
  const sx = cam.sun.dot(cam.right) * (mirror ? -1 : 1), sy = -cam.sun.y;
  return Math.round(Math.atan2(sy, sx) / (Math.PI / 4)) * (Math.PI / 4);
};
const q = (v: number, n = 60) => Math.round(v * n) / n;
const fkey = (o: object) => JSON.stringify(o, (_k, v) => (typeof v === "number" ? q(v) : v));
const lidAt = (f: number, i: number) => {
  let s = Math.round(-60 * hh(i, 9));
  for (let n = 0; s <= f && n < 400; n++) { const k = f - s; if (k >= 0 && k < 4) return [0.5, 1, 1, 0.5][k]; s += Math.round(30 + 50 * hh(i * 31 + n, 13)); }
  return 0;
};
const CAMEL_SU = 0.0027, HORSE_SU = 0.0029, SHEEP_SU = 1.0 / 600;
const G_CAMEL = geoCard(1000 * CAMEL_SU, 1000 * CAMEL_SU, 25 / 1000);
const G_HORSE = geoCard(1000 * HORSE_SU, 1000 * HORSE_SU, 25 / 1000);
const G_SHEEP = geoCard(600 * SHEEP_SU, 600 * SHEEP_SU, 15 / 600);

type Ctx = { cam: CamInfo; f: number; fov: number; out: Stage };
const person = (c: Ctx, i: number, o: Outfit, x: number, y: number, z: number, opt: { side?: false; fo?: FrontOpts } | { side: true; dir: [number, number]; so?: SideOpts }, blob = true) => {
  const k = kFor(c.cam, x, y + 1.1, z, 2.16, 1000, c.fov);
  let mirror = false;
  if (opt.side) mirror = (opt as { dir: [number, number] }).dir[0] * c.cam.right.x + (opt as { dir: [number, number] }).dir[1] * c.cam.right.z < 0;
  const light = light2D(c.cam, mirror), seed = (i % 7) + 1, blink = lidAt(c.f, i);
  const okey = fkey(o);
  if (opt.side) {
    const so: SideOpts = { ...(opt as { so?: SideOpts }).so, light, seed, blink };
    c.out.places.push({ key: `S|${okey}|${fkey(so)}`, draw: (p) => bodySide(p, o, so), geo: BODY, size: [Math.round(600 * k), Math.round(1000 * k), k], x, y, z, mirror });
  } else {
    const fo: FrontOpts = { ...(opt as { fo?: FrontOpts }).fo, light, seed, blink };
    c.out.places.push({ key: `F|${okey}|${fkey(fo)}`, draw: (p) => bodyFront(p, o, fo), geo: BODY, size: [Math.round(600 * k), Math.round(1000 * k), k], x, y, z });
  }
  if (blob) contact(c, x, y, z, 1);
};
const contact = (c: Ctx, x: number, y: number, z: number, s: number) =>
  c.out.fx.push({ key: "blob|contact", cw: 128, ch: 128, draw: (p) => fxContact(p, "#9a8fb0"), x, y: y + 0.03, z, w: 0.62 * s, h: 0.48 * s, flat: true });
const camelAt = (c: Ctx, x: number, z: number, dir: [number, number], phase: number, stride: number, packs = true) => {
  const k = kFor(c.cam, x, 1.3, z, 2.7, 1000, c.fov), mirror = dir[0] * c.cam.right.x + dir[1] * c.cam.right.z < 0;
  const ph = q(phase % 1, 24);
  c.out.places.push({ key: `camel|${ph}|${stride}|${packs}`, draw: (p) => camel(p, ph, stride, packs), geo: G_CAMEL, size: [Math.round(1000 * k * 0.6), Math.round(1000 * k * 0.6), k * 0.6], x, y: 0, z, mirror });
  contact(c, x, 0, z, 2.6);
};
const riderAt = (c: Ctx, i: number, o: Outfit | null, x: number, z: number, dir: [number, number], phase: number, gallop: number, expr: Expr = "stern", banner?: string, coat?: string) => {
  const k = kFor(c.cam, x, 1.5, z, 2.9, 1000, c.fov) * 0.6, mirror = dir[0] * c.cam.right.x + dir[1] * c.cam.right.z < 0;
  const ph = q(phase % 1, 16), light = light2D(c.cam, mirror), seed = (i % 7) + 1;
  const cc = coat ?? ["#8a5634", "#5a3b2a", "#c8a070", "#3a2a24", "#a06a40"][i % 5];
  c.out.places.push({ key: `horse|${fkey(o ?? {})}|${ph}|${q(gallop, 4)}|${expr}|${light}|${seed}|${cc}|${banner}`, draw: (p) => horseRider(p, o, ph, gallop, expr, light, seed, cc, banner),
    geo: G_HORSE, size: [Math.round(1000 * k), Math.round(1000 * k), k], x, y: 0, z, mirror });
  contact(c, x, 0, z, 2.8);
};
const sheepAt = (c: Ctx, i: number, x: number, z: number, dir: [number, number], phase: number) => {
  const k = kFor(c.cam, x, 0.5, z, 1.0, 600, c.fov), mirror = dir[0] * c.cam.right.x + dir[1] * c.cam.right.z < 0;
  const ph = q(phase % 1, 12);
  c.out.places.push({ key: `sheep|${ph}|${i % 3}`, draw: (p) => sheep(p, ph, i % 3), geo: G_SHEEP, size: [Math.round(600 * k), Math.round(600 * k), k], x, y: 0, z, mirror });
  contact(c, x, 0, z, 1.0);
};
const puff = (c: Ctx, x: number, y: number, z: number, t: number, s = 1.6) =>
  c.out.fx.push({ key: `puff|${q(t, 12)}`, cw: 300, ch: 300, draw: (p) => fxPuff(p, q(t, 12)), x, y, z, w: s * 2, h: s * 2, soft: true });

// ---------------- the gate falls ----------------
export const gateFall = (id: number, f: number) => {
  const first = [...FALL_AT.keys()][0];
  if (first === undefined || id < first) return 0;
  const at = FALL_AT.get(id);
  if (at === undefined) return 1;
  const k = clamp01((f - at) / 16);
  return id === first ? k * k : 1;
};

/** mood for this shot: the plan's, else `a` in the first part of the shot and `b` after `split` */
const moodOf = (s: ShotDef, f: number, a: Expr, b: Expr = a, split = 0.6): Expr => s.mood ?? (kOf(s, f) < split ? a : b);

// ---------------- stage per shot ----------------
export const stage = (id: number, f: number, cam: CamInfo): Stage => {
  const out: Stage = { places: [], fx: [] };
  const s = SHOTS[id - 1];
  const c: Ctx = { cam, f, fov: camAt(id, f).fov, out };
  const t = f / FPS, k = kOf(s, f), sec = (f - s.a) / FPS;
  const main = (x: number, z: number, fo: FrontOpts) => person(c, 1, who(s), x, 0, z, { fo: { mode: "stand", ...fo } });
  const guards = (n = 2, step = 0) => {
    for (const [i, x, z] of [[11, -3.2, -7.4], [12, 3.2, -7.4], [13, -5.4, -7.9], [14, 5.4, -7.9]].slice(0, n) as [number, number, number][])
      person(c, i, guard(i), x, 0, z + step, { fo: { mode: "stand", expr: "stern" } });
  };
  const ruler = (expr: Expr, tilt = 0) => person(c, 3, who(s), CX, 0.95, PZ + 2.45, { fo: { mode: "sit", expr, headTilt: tilt } }, false);
  const halted = () => ([[6.5, 0, 1.6], [10.4, 0, 4.8], [14.4, 0, 7.6], [18.6, 0, 10.6], [22.5, 0, 13.8]] as V3[]).forEach((P, i) => camelAt(c, P[0], P[2], [-0.79, -0.62], 0.1 * i, 0, true));
  const merchants = (expr: Expr, near = false) =>
    ((near ? [[3.2, 0, -2.2], [4.5, 0, -3.0], [2.2, 0, -0.8], [5.4, 0, -1.4]] : [[3.4, 0, -0.6], [5.2, 0, 0.6], [8.0, 0, 2.8], [1.8, 0, 2.0]]) as V3[])
      .forEach((P, i) => person(c, 60 + i, merchant(i), P[0], 0, P[2], { fo: { mode: "stand", expr, facing: -1 } }));
  switch (s.type) {
    case "hook_gate": {
      const look = k < 0.3 ? 0 : k < 0.55 ? -1 : k < 0.75 ? 1 : 0;
      main(0, -5.2, { prop: "chest", expr: moodOf(s, f, "smile_closed", "grin", 0.13), look, headTilt: 4 * Math.sin(t * 3) });
      guards(2);
      if (k > 0.22) c.out.fx.push({ key: `spark|${Math.floor(f / 4) % 3}`, cw: 600, ch: 600, draw: (p) => burst(p, 0.4 + 0.3 * (Math.floor(f / 4) % 3), "#ffffff"), x: 0.35, y: 0.95, z: -4.9, w: 0.18, h: 0.18 });
      break;
    }
    case "gate_closeup": {
      halted();
      merchants("neutral");
      main(0, -5.4, { expr: moodOf(s, f, "shock", "lick", 0.35), look: 1, headTilt: k > 0.35 ? 5 : 0 });
      guards(2);
      break;
    }
    case "caravan_road": {
      const s0 = caravanS(s, f), ph = (t * 1.4) / 2.2;
      for (let i = 0; i < 7; i++) {
        const sx = s0 + (i * 5.2) / ROAD_LEN, P = roadPt(sx, 0.6), d = roadDir(sx);
        camelAt(c, P[0], P[2], d, ph + i * 0.37, 120, true);
      }
      for (let i = 0; i < 5; i++) {
        const sx = s0 + (i * 7 + 2) / ROAD_LEN, P = roadPt(sx, -1.6), d = roadDir(sx);
        person(c, 60 + i, merchant(i), P[0], 0, P[2], { side: true, dir: d, so: { mode: "march", phase: (t * 1.4) / 1.6 + i * 0.3, stride: 0.8, expr: i % 2 ? "whistle" : "smile_closed" } });
      }
      break;
    }
    case "caravan_arrives": {
      halted();
      merchants("smile_closed");
      main(0, -5.4, { expr: s.mood ?? "neutral" });
      guards(2);
      break;
    }
    case "arrest": {
      halted();
      merchants(k < 0.2 ? "nervous" : "shock", true);
      main(-0.8, -5.2, { expr: s.mood ?? "stern", prop: "point" });
      const g = ease((k - 0.13) / 0.75);
      for (const [i, x0, z0] of [[11, -3.4, -7.6], [12, -2.0, -8.2], [13, -4.6, -8.6]] as const) {
        const x = x0 + 4.6 * g, z = z0 + 3.2 * g;
        person(c, i, guard(i), x, 0, z, g > 0 && g < 1 ? { side: true, dir: [0.82, 0.57], so: { mode: "march", phase: (t * 1.6) / 1.6, stride: 0.8, expr: "stern" } } : { fo: { mode: "stand", expr: "stern" } });
      }
      break;
    }
    case "aftermath": {
      halted();
      c.out.fx.push({ key: "turban|a", cw: 320, ch: 200, draw: (p) => lostTurban(p), x: 4.4, y: 0.2, z: 4.2, w: 0.62, h: 0.39, rot: 0.15 });
      c.out.fx.push({ key: "turban|b", cw: 320, ch: 200, draw: (p) => lostTurban(p, "#e8c45a"), x: 5.4, y: 0.2, z: 3.0, w: 0.62, h: 0.39, rot: -0.2 });
      c.out.fx.push({ key: "turban|c", cw: 320, ch: 200, draw: (p) => lostTurban(p, "#9fd0e0"), x: 3.6, y: 0.2, z: 5.6, w: 0.62, h: 0.39, rot: 0.05 });
      puff(c, 3.5, 0.4, 4.5, (t * 0.5) % 1, 1.2);
      break;
    }
    case "leader_camp": {
      person(c, 2, who(s), 160, 0, 129, { fo: { mode: "stand", expr: moodOf(s, f, "neutral", "grin", 0.68), look: k > 0.43 && k < 0.67 ? -1 : 0 } });
      person(c, 21, army(0), 156.4, 0, 126.6, { fo: { mode: "stand", expr: "stern" } });
      person(c, 22, army(1), 163.8, 0, 126.2, { fo: { mode: "stand", expr: "stern" } });
      riderAt(c, 30, army(2), 150, 112, [1, 0], 0, 0, "neutral");
      break;
    }
    case "riders_depart": {
      person(c, 2, who(s), 161.2, 0, 136.6, { fo: { mode: "stand", expr: s.mood ?? "stern", facing: -1 } });
      for (let i = 0; i < 3; i++) riderAt(c, 70 + i, others(s, i, "envoy"), 153 - sec * 3.2 - i * 1.4, 131.4 + i * 2.6, [-1, 0.1], sec * 0.9 + i * 0.3, 0.25, "neutral");
      break;
    }
    case "throne": {
      ruler(s.mood ?? "smile");
      for (const [i, sd] of [[15, -1], [16, 1]] as const) person(c, i, guard(i), CX + sd * 3.4, 0.6, PZ + 3.2, { fo: { mode: "stand", expr: "stern" } });
      break;
    }
    case "throne_close": {
      ruler(moodOf(s, f, "smile", "grin", 0.45));
      for (const [i, sd] of [[15, -1], [16, 1]] as const) person(c, i, guard(i), CX + sd * 3.4, 0.6, PZ + 3.2, { fo: { mode: "stand", expr: "stern" } });
      break;
    }
    case "throne_visitors": {
      const laugh = (s.mood ?? (k < 0.35 ? "smile" : "laugh")) === "laugh";
      ruler(s.mood ?? (k < 0.35 ? "smile" : "laugh"), laugh ? 6 * Math.sin(t * 9) : 0);
      for (const [i, sd] of [[15, -1], [16, 1]] as const) person(c, i, guard(i), CX + sd * 3.4, 0.6, PZ + 3.2, { fo: { mode: "stand", expr: "stern" } });
      for (const [i, dx, dz] of [[41, 1.4, 7.4], [42, 3.1, 8.3]] as const) person(c, i, others(s, i, "envoy", true), CX + dx, 0, PZ + dz, { side: true, dir: [0, -1], so: { mode: "stand", expr: "nervous" } });
      if (!s.other || !CAST[s.other] || CAST[s.other].hat === "mongol") c.out.fx.push({ key: "hat|lost", cw: 300, ch: 240, draw: (p) => mongolHat(p), x: CX + 2.3, y: 0.25, z: PZ + 6.6, w: 0.6, h: 0.48 });
      break;
    }
    case "sent_back": {
      ruler(s.mood ?? "laugh", 6 * Math.sin(t * 9));
      for (const [i, dx] of [[41, -0.8], [42, 0.9]] as const) person(c, i, others(s, i, "envoy", true), CX + dx, 0, PZ + 9 + sec * 1.3, { fo: { mode: "stroll", phase: sec * 1.3, expr: "nervous", look: i === 41 ? -1 : 1 } });
      break;
    }
    case "city_aerial": break;
    case "herders": {
      riderAt(c, 80, army(0), 30.5 - sec * 0.6, 160.2, [-1, 0], sec * 0.4, 0, "smile_closed");
      riderAt(c, 81, army(3), 26 - sec * 0.6, 157.6, [-1, 0], sec * 0.4 + 0.5, 0, "whistle");
      for (let i = 0; i < 11; i++) {
        const x = 24 + 9 * hh(i, 1), z = 158 + 5 * hh(i, 2), walk = i % 3 === 0;
        sheepAt(c, i, x - (walk ? sec * 0.4 : 0), z, [i % 2 ? -1 : 1, 0], walk ? sec * 1.2 : 0);
      }
      break;
    }
    case "charge": {
      for (let i = 0; i < 26; i++) {
        const row = Math.floor(i / 6), cl = i % 6, x = -14 + cl * 5.2 + 1.8 * hh(i, 4) + (row % 2) * 2.4, z = 66 + row * 6.5 + 2 * hh(i, 5) - sec * 7;
        riderAt(c, 90 + i, army(i), x, z, [0, -1], sec * 2.2 + hh(i, 6), 1, i % 3 ? "stern" : "laugh", i % 7 === 0 ? "#1c1a1e" : undefined);
        if (i % 2 === 0) puff(c, x, 0.7, z + 2.2, (sec * 2 + hh(i, 7)) % 1, 2.2);
      }
      break;
    }
    case "siege": {
      for (let i = 0; i < 14; i++) {
        const d = i % 2 ? 1 : -1, x = (((-36 + 5.3 * i + 8 * hh(i, 1) + d * sec * 7) % 80) + 80) % 80 - 40, z = 2 + 12 * hh(i, 2);
        riderAt(c, 120 + i, army(i), x, z, [d, 0], sec * 2 + hh(i, 2), 1, "stern", i % 4 === 0 ? "#1c1a1e" : undefined);
      }
      break;
    }
    case "gate_falls": {
      const at = FALL_AT.get(s.id) ?? s.a;
      if (f > at) puff(c, 0, 1.5, -7.5, clamp01((f - at - 4) / 30), 5);
      if (f > at + 2 && f < at + 14) c.out.fx.push({ key: `burst|${f % 3}`, cw: 600, ch: 600, draw: (p) => burst(p, (f % 3) / 2, "#fff3b0"), x: 0, y: 2.2, z: -7, w: 6, h: 6 });
      for (let i = 0; i < 8; i++) {
        const x = -6 + (i % 4) * 4 + 1.5 * hh(i, 3), z = 16 + Math.floor(i / 4) * 5 - Math.max(0, sec - 0.9) * 10;
        riderAt(c, 140 + i, army(i), x, z, [0, -1], sec * 2 + hh(i, 1), f > at + 16 ? 1 : 0.2, "stern", i === 1 ? "#1c1a1e" : undefined);
      }
      break;
    }
    case "town_burning": break;
    case "city_conquered": {
      for (let i = 0; i < 6; i++) riderAt(c, 160 + i, army(i), CX - 10 + i * 4, PZ + 60 - sec * 4 + hh(i) * 3, [0, -1], sec * 1.2 + hh(i, 2), 0.4, "laugh", i % 2 ? "#1c1a1e" : undefined);
      break;
    }
    case "custom": runCustom(s, f, c); break;
    case "alone_island": {
      person(c, 3, who(s), ISLAND[0], 0.92, ISLAND[2], { fo: { mode: "sit", expr: s.mood ?? "dazed", headTilt: -6 } }, false);
      break;
    }
  }
  return out;
};

// ---------------- custom shots (code written per video) ----------------
/** Fixed spots in the world (metres, y up). Characters stand on y = 0 unless a spot says otherwise. */
export const SPOTS: Record<string, V3> = {
  town_gate: [0, 0, -8], town_inside: [0, 0, -21], town_wall_front: [20, 0, 4], road_mid: roadPt(0.5), camp: [CAMP[0], 0, CAMP[2] + 8], steppe: [30, 0, 160],
  palace_front: [CX, 0, PZ + 9], throne: [CX, 0.95, PZ + 2.45], capital_gate: [CX, 0, CAP[2] + 44], capital_inside: [CX + 20, 0, CAP[2] - 30], island: ISLAND,
};
export type CustomCam = { pos: V3; look: V3; fov?: number; roll?: number };
export type CustomFn = (api: Record<string, unknown>) => CustomCam | void;
const BANNED = /\b(fetch|XMLHttpRequest|WebSocket|import|require|process|eval|Function|globalThis|window|document|self|top|parent|localStorage|indexedDB|navigator|location|setTimeout|setInterval|Worker|constructor|__proto__|prototype)\b/;
export const checkCustomCode = (code: string): string | null => {
  if (typeof code !== "string" || !code.trim()) return "empty code";
  if (code.length > 6000) return "code longer than 6000 characters";
  const m = code.match(BANNED);
  if (m) return `"${m[1]}" is not allowed`;
  return null;
};
const compileCustom = (code: string): CustomFn | null => {
  if (checkCustomCode(code)) return null;
  try {
    // eslint-disable-next-line no-new-func
    return new Function("api", `"use strict"; const {f,k,sec,t,ease,lerp,mix,spots,road,cam,view,move,person,crowd,rider,riders,camel,camels,sheep,puff,burst,flash} = api;\n${code}`) as CustomFn;
  } catch {
    return null;
  }
};
const LOOKS = ["ruler", "conqueror", "noble", "merchant", "guard", "warrior", "envoy", "commoner"];
const outfitFor = (role: string, v: number): Outfit => (CAST[role] ? CAST[role] : outfitOf({ look: (LOOKS.includes(role) ? role : "commoner") as CastDef["look"] }, v));
const num = (x: unknown, d = 0) => (typeof x === "number" && Number.isFinite(x) ? x : d);
const v3 = (x: unknown, d: V3): V3 => (Array.isArray(x) && x.length === 3 ? [num(x[0], d[0]), num(x[1], d[1]), num(x[2], d[2])] : d);
const EXPRS: Expr[] = ["neutral", "stern", "grin", "laugh", "whistle", "nervous", "shock", "relief", "relief_open", "dazed", "pained", "smile", "smile_closed", "lick"];
const exprOf = (x: unknown, d: Expr): Expr => (EXPRS.includes(x as Expr) ? (x as Expr) : d);
let personN = 0;
/** Runs a custom shot: with c = null only the camera is wanted (cheap, no drawing). */
const runCustom = (s: ShotDef, f: number, c: Ctx | null): Cam | null => {
  if (!s.fn) return null;
  const k = kOf(s, f), sec = (f - s.a) / FPS, t = f / FPS;
  let camOut: Cam | null = null;
  personN = 0;
  const on = c !== null;
  const api = {
    f, k, sec, t, ease, lerp: (a: number, b: number, x: number) => a + (b - a) * x, mix: (a: V3, b: V3, x: number) => L3(v3(a, [0, 0, 0]), v3(b, [0, 0, 0]), x),
    spots: SPOTS, road: (x: number, off = 0) => roadPt(num(x, 0.5), num(off)),
    view: (name: string, dist = 9, h = 2.2, side = 0, fov = 38) => { const p = SPOTS[String(name)] || SPOTS.town_gate, d = Math.max(4, Math.min(name === "town_inside" ? 6 : 14, num(dist, 9))); camOut = { pos: [p[0] + num(side), p[1] + Math.max(1, Math.min(8, num(h, 2.2))), p[2] + d], look: [p[0], p[1] + 1.2, p[2]], fov: Math.max(15, Math.min(70, num(fov, 38))), roll: 0 }; },
    cam: (pos: V3, look: V3, fov = 38) => { camOut = { pos: v3(pos, [0, 2, 10]), look: v3(look, [0, 1, 0]), fov: Math.max(15, Math.min(70, num(fov, 38))), roll: 0 }; },
    move: (p0: V3, p1: V3, l0: V3, l1: V3, fov = 38) => { camOut = mv(s, f, v3(p0, [0, 2, 10]), v3(p1, [0, 2, 10]), v3(l0, [0, 1, 0]), v3(l1, [0, 1, 0]), Math.max(15, Math.min(70, num(fov, 38)))); },
    person: (role: string, x: number, z: number, o: { expr?: Expr; sit?: boolean; y?: number; walk?: [number, number]; prop?: "chest" | "point"; look?: number; facing?: -1 | 0 | 1 } = {}) => {
      if (!on || personN > 60) return;
      const i = 200 + personN++;
      const out = outfitFor(String(role), i), y = num(o.y, o.sit ? 0.95 : 0), expr = exprOf(o.expr, "neutral");
      if (o.walk && Array.isArray(o.walk)) {
        const L = Math.hypot(num(o.walk[0]), num(o.walk[1])) || 1, dir: [number, number] = [num(o.walk[0]) / L, num(o.walk[1], 1) / L];
        person(c!, i, out, num(x), y, num(z), { side: true, dir, so: { mode: "march", phase: (t * 1.4) / 1.6 + i * 0.3, stride: 0.8, expr } });
      } else person(c!, i, out, num(x), y, num(z), { fo: { mode: o.sit ? "sit" : "stand", expr, prop: o.prop === "chest" || o.prop === "point" ? o.prop : null, look: num(o.look), facing: o.facing } }, !o.sit);
    },
    crowd: (role: string, x: number, z: number, n = 6, spread = 4, expr: Expr = "neutral") => {
      for (let j = 0; j < Math.min(30, num(n, 6)); j++) api.person(role, num(x) + (hh(j, 3) - 0.5) * 2 * num(spread, 4), num(z) + (hh(j, 4) - 0.5) * 2 * num(spread, 4), { expr });
    },
    rider: (role: string, x: number, z: number, dir: [number, number] = [0, -1], gallop = 0, expr: Expr = "stern") => {
      if (!on || personN > 60) return;
      const i = 200 + personN++;
      riderAt(c!, i, role === "none" ? null : outfitFor(String(role), i), num(x), num(z), [num(dir?.[0]), num(dir?.[1], -1)], sec * (1 + num(gallop)) + hh(i, 2), Math.max(0, Math.min(1, num(gallop))), exprOf(expr, "stern"));
    },
    riders: (role: string, x: number, z: number, n = 8, dir: [number, number] = [0, -1], speed = 6) => {
      for (let j = 0; j < Math.min(30, num(n, 8)); j++) {
        const row = Math.floor(j / 5), cl = j % 5, d: [number, number] = [num(dir?.[0]), num(dir?.[1], -1)];
        api.rider(role, num(x) + (cl - 2) * 4 + hh(j, 4) * 1.5 + d[0] * sec * num(speed, 6), num(z) + row * 5 + d[1] * sec * num(speed, 6), d, 1, j % 3 ? "stern" : "laugh");
      }
    },
    camel: (x: number, z: number, dir: [number, number] = [-1, 0], walking = true) => { if (on) camelAt(c!, num(x), num(z), [num(dir?.[0], -1), num(dir?.[1])], walking ? (t * 1.4) / 2.2 : 0, walking ? 120 : 0, true); },
    camels: (x: number, z: number, n = 5, dir: [number, number] = [-1, 0], walking = true) => {
      const d: [number, number] = [num(dir?.[0], -1), num(dir?.[1])];
      for (let j = 0; j < Math.min(12, num(n, 5)); j++) api.camel(num(x) - d[0] * j * 4.5 + (walking ? d[0] * sec * 1.4 : 0), num(z) - d[1] * j * 4.5 + (walking ? d[1] * sec * 1.4 : 0), d, walking);
    },
    sheep: (x: number, z: number, n = 8, spread = 5) => { if (on) for (let j = 0; j < Math.min(30, num(n, 8)); j++) sheepAt(c!, j, num(x) + (hh(j, 1) - 0.5) * 2 * num(spread, 5), num(z) + (hh(j, 2) - 0.5) * num(spread, 5), [j % 2 ? -1 : 1, 0], j % 3 ? 0 : sec * 1.2); },
    puff: (x: number, y: number, z: number, size = 2) => { if (on) puff(c!, num(x), num(y), num(z), (sec * 0.8 + hh(num(x), 5)) % 1, num(size, 2)); },
    burst: (x: number, y: number, z: number, size = 3) => { if (on) c!.out.fx.push({ key: `burst|${f % 3}`, cw: 600, ch: 600, draw: (p) => burst(p, (f % 3) / 2, "#fff3b0"), x: num(x), y: num(y), z: num(z), w: num(size, 3), h: num(size, 3) }); },
    flash: () => {},
  };
  try {
    const r = s.fn(api);
    if (r && typeof r === "object" && "pos" in r) camOut = { pos: v3(r.pos, [0, 2, 10]), look: v3(r.look, [0, 1, 0]), fov: Math.max(15, Math.min(70, num(r.fov, 38))), roll: num(r.roll) };
  } catch (e) {
    s.failed = String((e as Error)?.message ?? e);
  }
  return camOut;
};
