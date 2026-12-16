// Cartoon short world (from the Otrar sample): the whole place as one three.js scene, posed per frame from story.ts.
// Places (metres, y up): Otrar (walls x -30..30, z -70..-10, gate at x 0 on the front wall z -10), the Mongol camp
// around (160, 0, 120), the Shah's walled capital around (-260, 0, 165), the caravan road between them over the
// steppe, and a small island in the sea at (1100, 0, -500). Same look chain as the skill's bridge template:
// two-tone world materials (shade.ts), camera-relative sun frozen per shot, untoned sky + fog, lit flat cards.
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { ctex, stoneHD, waterNear, waterFar, cloudHD, rng } from "./paint";
import { Pen } from "./toon";
import { LIGHTS, LOOK, LightPreset } from "./lights";
import { TONE, CHAR, LFB, twoTone, untone } from "./shade";
import { NOINK } from "./ink";
import { Pool, Actor, Fx } from "./cast";
import { FPS, SHOTS, camAt, stage, gateFall, ShotDef, V3, ISLAND, CAMP, CAP, FLAGS_FROM } from "./story";

const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const mats = new Map<string, THREE.MeshLambertMaterial>();
const lam = (key: string, make: () => THREE.MeshLambertMaterialParameters) => {
  let m = mats.get(key);
  if (!m) { m = twoTone(new THREE.MeshLambertMaterial(make())); mats.set(key, m); }
  return m;
};
/** box with world-scaled uvs (texture every `tile` m) */
const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, tile = 4) => {
  const g = new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0);
  const uv = g.attributes.uv as THREE.BufferAttribute, n = g.attributes.normal as THREE.BufferAttribute, p = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < uv.count; i++) {
    const nx = Math.abs(n.getX(i)), ny = Math.abs(n.getY(i));
    const X = p.getX(i) + (x0 + x1) / 2, Y = p.getY(i) + (y0 + y1) / 2, Z = p.getZ(i) + (z0 + z1) / 2;
    if (ny > 0.5) uv.setXY(i, X / tile, Z / tile); else if (nx > 0.5) uv.setXY(i, Z / tile, Y / tile); else uv.setXY(i, X / tile, Y / tile);
  }
  g.translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
  return g;
};
const cyl = (x: number, z: number, r0: number, r1: number, y0: number, y1: number, seg = 20, tile = 4) => {
  const g = new THREE.CylinderGeometry(r1, r0, y1 - y0, seg, 1);
  const uv = g.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * (2 * Math.PI * r0) / tile, uv.getY(i) * (y1 - y0) / tile);
  g.translate(x, (y0 + y1) / 2, z);
  return g;
};
const dome = (x: number, y: number, z: number, r: number, k = 1.15) => {
  const g = new THREE.SphereGeometry(r, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2);
  g.scale(1, k, 1); g.translate(x, y, z);
  return g;
};
class Batch {
  private g = new Map<THREE.Material, THREE.BufferGeometry[]>();
  add(geo: THREE.BufferGeometry, mat: THREE.Material) {
    const x = geo.index ? geo.toNonIndexed() : geo;
    for (const k of Object.keys(x.attributes)) if (!["position", "normal", "uv"].includes(k)) x.deleteAttribute(k);
    const l = this.g.get(mat); if (l) l.push(x); else this.g.set(mat, [x]);
  }
  build(parent: THREE.Object3D, cast = true) {
    for (const [mat, list] of this.g) {
      const mesh = new THREE.Mesh(mergeGeometries(list, false), mat);
      mesh.castShadow = cast; mesh.receiveShadow = true; mesh.matrixAutoUpdate = false;
      parent.add(mesh);
    }
    this.g.clear();
  }
}

// ---------------- painted textures ----------------
const U = (r: () => number, a: number, b: number) => a + (b - a) * r();
const steppeTex = () => ctex("steppe", 1024, 1024, (g, r) => {
  g.fillStyle = "#b7b46a"; g.fillRect(0, 0, 1024, 1024);
  for (let i = 0; i < 40; i++) {
    const x = U(r, 0, 1024), y = U(r, 0, 1024), rad = U(r, 80, 260);
    const gr = g.createRadialGradient(x, y, 0, x, y, rad);
    const c = r() < 0.5 ? "150,168,82" : r() < 0.5 ? "212,196,120" : "168,150,92";
    gr.addColorStop(0, `rgba(${c},0.45)`); gr.addColorStop(1, `rgba(${c},0)`);
    g.fillStyle = gr; g.fillRect(x - rad, y - rad, 2 * rad, 2 * rad);
  }
  g.lineCap = "round";
  for (let i = 0; i < 1800; i++) {
    const x = U(r, 0, 1024), y = U(r, 0, 1024), h = U(r, 6, 15), l = U(r, -4, 4);
    g.strokeStyle = r() < 0.5 ? "rgba(120,130,60,0.5)" : "rgba(226,212,140,0.5)"; g.lineWidth = 2;
    g.beginPath(); g.moveTo(x - 3 + l, y - h); g.lineTo(x, y); g.lineTo(x + 3 + l, y - h * 0.8); g.stroke();
  }
});
const roadTex = () => ctex("road", 512, 512, (g, r) => {
  g.fillStyle = "#c8a878"; g.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 300; i++) { g.fillStyle = r() < 0.5 ? "rgba(150,120,80,0.35)" : "rgba(235,215,170,0.4)"; g.beginPath(); g.arc(U(r, 0, 512), U(r, 0, 512), U(r, 1, 4), 0, 7); g.fill(); }
});
const tileTex = () => ctex("tiles", 512, 512, (g) => {
  g.fillStyle = "#2f7fc0"; g.fillRect(0, 0, 512, 512);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    const cx = x * 64 + 32, cy = y * 64 + 32;
    g.fillStyle = (x + y) % 2 ? "#3ea6d8" : "#1f5f9e"; g.beginPath(); g.moveTo(cx, cy - 26); g.lineTo(cx + 26, cy); g.lineTo(cx, cy + 26); g.lineTo(cx - 26, cy); g.closePath(); g.fill();
    g.fillStyle = "#f2e6c4"; g.beginPath(); g.arc(cx, cy, 6, 0, 7); g.fill();
  }
});
const feltTex = () => ctex("felt", 512, 256, (g, r) => {
  g.fillStyle = "#f1ebdc"; g.fillRect(0, 0, 512, 256);
  g.strokeStyle = "rgba(150,120,90,0.35)"; g.lineWidth = 3;
  for (let i = 0; i < 16; i++) { g.beginPath(); g.moveTo(i * 32, 0); g.lineTo(i * 32 + 128, 256); g.stroke(); g.beginPath(); g.moveTo(i * 32 + 128, 0); g.lineTo(i * 32, 256); g.stroke(); }
  g.fillStyle = "#b8322c"; g.fillRect(0, 26, 512, 16); g.fillRect(0, 214, 512, 10);
  for (let i = 0; i < 200; i++) { g.fillStyle = "rgba(180,160,130,0.25)"; g.fillRect(U(r, 0, 512), U(r, 0, 256), 3, 3); }
});
const carpetTex = () => ctex("carpet", 256, 512, (g) => {
  g.fillStyle = "#a8222e"; g.fillRect(0, 0, 256, 512);
  g.strokeStyle = "#e8b93a"; g.lineWidth = 14; g.strokeRect(14, 14, 228, 484);
  g.strokeStyle = "#1f3f7a"; g.lineWidth = 8; g.strokeRect(34, 34, 188, 444);
  for (let i = 0; i < 5; i++) { g.fillStyle = i % 2 ? "#e8b93a" : "#f2e6c4"; g.beginPath(); g.moveTo(128, 80 + i * 85); g.lineTo(168, 120 + i * 85); g.lineTo(128, 160 + i * 85); g.lineTo(88, 120 + i * 85); g.closePath(); g.fill(); }
});
const discTex = () => ctex("sunDisc", 128, 128, (g) => {
  const gr = g.createRadialGradient(64, 64, 58, 64, 64, 64); gr.addColorStop(0, "rgba(255,255,255,1)"); gr.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
});
const haloTex = () => ctex("sunHalo", 256, 256, (g) => {
  const im = g.createImageData(256, 256);
  for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
    const u = Math.hypot(x - 127.5, y - 127.5) / 128;
    const a = (0.55 * Math.exp(-((u / 0.25) ** 2)) + 0.35 * Math.exp(-((u / 0.6) ** 2))) * (1 - Math.min(1, Math.max(0, (u - 0.8) / 0.2)));
    const i = (y * 256 + x) * 4; im.data[i] = im.data[i + 1] = im.data[i + 2] = 255; im.data[i + 3] = Math.round(255 * Math.min(1, a));
  }
  g.putImageData(im, 0, 0);
});
const smokeTex = () => ctex("smoke", 256, 256, (g) => {
  const p = new Pen(g);
  for (const [x, y, r, c] of [[90, 150, 60, "#6f6a72"], [150, 120, 70, "#837e88"], [170, 165, 55, "#6f6a72"], [120, 100, 50, "#958f99"]] as const) p.ell(x, y, r, r * 0.85, c, 0);
});
const tugTex = () => ctex("tug", 128, 256, (g) => {
  g.fillStyle = "#1c1a1e"; g.fillRect(0, 0, 128, 256);
  g.strokeStyle = "rgba(90,85,95,0.7)"; g.lineWidth = 3;
  for (let i = 0; i < 14; i++) { g.beginPath(); g.moveTo(i * 9 + 4, 0); g.lineTo(i * 9 + 8, 256); g.stroke(); }
});

// ---------------- walled town builder ----------------
type Wall = { x0: number; x1: number; z0: number; z1: number; h: number; gate: boolean };
const walledTown = (b: Batch, M: Record<string, THREE.Material>, W: Wall, seed: number, rich = false, avoid?: [number, number, number, number]) => {
  const { x0, x1, z0, z1, h } = W, t = 2.2;
  const r = rng(seed);
  // front wall (z = z1) with the gate gap, sides, back
  const segs: [number, number, number, number][] = [
    [x0, z1 - t, -3.2, z1], [3.2, z1 - t, x1, z1], [x0, z0, x1, z0 + t], [x0, z0, x0 + t, z1], [x1 - t, z0, x1, z1],
  ];
  for (const [a, c, d, e] of segs) {
    b.add(box(a, 0, c, d, h, e), M.mud);
    // merlons along the top
    const along = d - a > e - c, L = along ? d - a : e - c;
    for (let s = 0.6; s < L - 0.6; s += 2.0) {
      const mx = along ? a + s : (a + d) / 2, mz = along ? (c + e) / 2 : c + s, hw = 0.55;
      b.add(box(mx - (along ? hw : t / 2 - 0.1), h, mz - (along ? t / 2 - 0.1 : hw), mx + (along ? hw : t / 2 - 0.1), h + 1.1, mz + (along ? t / 2 - 0.1 : hw)), M.mud);
    }
    b.add(box(a - 0.15, 0, c - 0.15, d + 0.15, 1.2, e + 0.15), M.mudDark);
  }
  // corner towers + a few wall towers
  for (const [x, z] of [[x0, z0], [x1, z0], [x0, z1], [x1, z1], [x0, (z0 + z1) / 2], [x1, (z0 + z1) / 2], [(x0 + x1) / 2, z0], [x0 * 0.5, z1], [x1 * 0.5 + 0.5 * x0 * 0, z1]]) {
    if (Math.abs(x - (x0 + x1) / 2) < 1 && z === z1) continue;
    b.add(cyl(x, z, 3.6, 3.2, 0, h + 3), M.mud);
    b.add(cyl(x, z, 3.7, 3.7, h + 3, h + 4.1, 20), M.mud);
    for (let k = 0; k < 10; k++) { const a = (k / 10) * Math.PI * 2; b.add(box(x + 3.2 * Math.cos(a) - 0.45, h + 4.1, z + 3.2 * Math.sin(a) - 0.45, x + 3.2 * Math.cos(a) + 0.45, h + 5.1, z + 3.2 * Math.sin(a) + 0.45, 2), M.mud); }
  }
  // gate towers + arch lintel
  const gx = (x0 + x1) / 2;
  for (const s of [-1, 1]) {
    b.add(box(gx + s * 3.2 - (s > 0 ? 0 : 4.4), 0, z1 - 3.5, gx + s * 3.2 + (s > 0 ? 4.4 : 0), h + 4, z1 + 1.6), M.mud);
    for (let k = 0; k < 3; k++) { const mx = gx + s * (3.9 + k * 1.5); b.add(box(mx - 0.5, h + 4, z1 + 0.5, mx + 0.5, h + 5.1, z1 + 1.6), M.mud); }
  }
  b.add(box(gx - 3.2, 6.4, z1 - 3.5, gx + 3.2, h + 4, z1 + 1.6), M.mud);
  b.add(box(gx - 3.4, 6.1, z1 + 1.6, gx + 3.4, 6.6, z1 + 1.9), M.wood);
  // houses inside: flat-roof boxes with parapets, a domed mosque + minaret
  for (let i = 0; i < 46; i++) {
    const x = U(r, x0 + 5, x1 - 5), z = U(r, z0 + 5, z1 - 6), w = U(r, 3, 6), d = U(r, 3, 6), hh = U(r, 3, 6.5);
    if (Math.abs(x - gx) < 6 && z > z1 - 14) continue;
    if (avoid && x > avoid[0] - w / 2 && x < avoid[2] + w / 2 && z > avoid[1] - d / 2 && z < avoid[3] + d / 2) continue;
    b.add(box(x - w / 2, 0, z - d / 2, x + w / 2, hh, z + d / 2), r() < 0.5 ? M.mud : M.plaster);
    b.add(box(x - w / 2 - 0.1, hh, z - d / 2 - 0.1, x + w / 2 + 0.1, hh + 0.4, z + d / 2 + 0.1), M.mudDark);
  }
  if (rich) return;
  const mx = gx + 6, mz = (z0 + z1) / 2 - 4;
  b.add(box(mx - 7, 0, mz - 7, mx + 7, 9, mz + 7), M.plaster);
  b.add(cyl(mx, mz, 6.2, 6.2, 9, 11.5, 24), M.tile);
  b.add(dome(mx, 11.5, mz, 6.2, 1.2), M.tileDome);
  b.add(cyl(mx, mz, 0.25, 0.1, 18.9, 21, 6), M.gold);
  const nx = gx - 12, nz = mz + 6;
  b.add(cyl(nx, nz, 1.6, 1.2, 0, 24, 16), M.plaster);
  b.add(cyl(nx, nz, 1.9, 1.9, 20, 21.2, 16), M.tile);
  b.add(cyl(nx, nz, 1.3, 1.1, 21.2, 25, 16), M.tile);
  b.add(dome(nx, 25, nz, 1.3, 1.3), M.tileDome);
};

const yurt = (b: Batch, M: Record<string, THREE.Material>, x: number, z: number, r: number, khan = false) => {
  const h = r * 0.55;
  b.add(cyl(x, z, r, r, 0, h, 28, 2), M.felt);
  const roof = new THREE.ConeGeometry(r * 1.04, r * 0.6, 28, 1, true); roof.translate(x, h + r * 0.3, z);
  b.add(roof, M.feltRoof);
  b.add(cyl(x, z, r * 0.18, r * 0.18, h + r * 0.58, h + r * 0.66, 12), khan ? M.gold : M.wood);
  // door facing +z
  b.add(box(x - 0.55, 0, z + r - 0.05, x + 0.55, 1.6, z + r + 0.12), khan ? M.red : M.wood);
};

// ---------------- the world ----------------
export class World {
  root = new THREE.Group();
  private pool = new Pool();
  private actors: Actor[] = [];
  private fxs: Fx[] = [];
  private sun: THREE.DirectionalLight; private hemi: THREE.HemisphereLight;
  private sky: THREE.Mesh; private skyMat: THREE.ShaderMaterial;
  private fog = new THREE.Fog("#bccbec", 60, 700);
  private sunDisc: THREE.Sprite; private sunHalo: THREE.Sprite;
  private sunCache = new Map<number, THREE.Vector3>();
  private clouds: THREE.Mesh[] = [];
  private cloudMaps: Record<"day" | "golden", THREE.Texture[]>;
  private WU: Record<string, THREE.IUniform>;
  private doors: THREE.Group[] = [];
  private flags: THREE.Object3D[] = [];
  private smoke: { m: THREE.Mesh; mat: THREE.MeshLambertMaterial; top: V3; k: number; id0: number }[] = [];
  private frustum = new THREE.Frustum(); private m4 = new THREE.Matrix4(); private sph = new THREE.Sphere(); private v = new THREE.Vector3();

  constructor() {
    const R = this.root;
    // ---- sky, sun, clouds ----
    this.skyMat = new THREE.ShaderMaterial({
      uniforms: { c0: { value: new THREE.Color() }, c1: { value: new THREE.Color() }, c2: { value: new THREE.Color() }, c3: { value: new THREE.Color() }, c4: { value: new THREE.Color() }, e: { value: new THREE.Vector4() } },
      vertexShader: "varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
      fragmentShader: `uniform vec3 c0, c1, c2, c3, c4; uniform vec4 e; varying vec3 vP;
        void main(){ float el = asin(clamp(normalize(vP).y, -1.0, 1.0));
          vec3 c = mix(c0, c1, smoothstep(0.0, e.x, el)); c = mix(c, c2, smoothstep(e.x, e.y, el));
          c = mix(c, c3, smoothstep(e.y, e.z, el)); c = mix(c, c4, smoothstep(e.z, e.w, el)); gl_FragColor = vec4(c, 1.0); }`,
      side: THREE.BackSide, depthWrite: false, fog: false,
    });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(1400, 32, 16), this.skyMat);
    this.sky.renderOrder = -1; this.sky.frustumCulled = false; this.sky.layers.set(NOINK); R.add(this.sky);
    this.sunDisc = new THREE.Sprite(new THREE.SpriteMaterial({ map: discTex(), color: new THREE.Color(6.0, 4.4, 2.4), fog: false, depthWrite: false }));
    this.sunHalo = new THREE.Sprite(new THREE.SpriteMaterial({ map: haloTex(), color: new THREE.Color(1, 1, 1), fog: false, depthWrite: false, transparent: true, blending: THREE.AdditiveBlending }));
    this.sunDisc.renderOrder = -0.5; this.sunHalo.renderOrder = 5;
    for (const m of [this.sunDisc, this.sunHalo]) { m.frustumCulled = false; m.layers.set(NOINK); R.add(m); }
    this.hemi = new THREE.HemisphereLight("#cfe6ff", "#6c5c8c", 1.1);
    this.sun = new THREE.DirectionalLight("#fff0d6", 2.6);
    this.sun.castShadow = true; this.sun.shadow.mapSize.set(2048, 2048);
    R.add(this.hemi, this.sun, this.sun.target);
    this.cloudMaps = { day: [0, 1, 2, 3].map((k) => cloudHD(k, LOOK.day.cloud)), golden: [0, 1, 2, 3].map((k) => cloudHD(k, LOOK.golden.cloud)) };
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2 + 0.3, d = 900 + (i % 3) * 80;
      const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: this.cloudMaps.day[i % 4], color: new THREE.Color(1.1, 1.1, 1.1), transparent: true, depthWrite: false, fog: false }));
      const w = 200 + (i % 4) * 50;
      m.position.set(Math.cos(a) * d, 150 + (i % 4) * 50, Math.sin(a) * d); m.scale.set(w, w / 2, 1); m.layers.set(NOINK);
      this.clouds.push(m); R.add(m);
    }
    // ---- materials ----
    const st = steppeTex(); st.repeat.set(1 / 8, 1 / 8);
    const M: Record<string, THREE.Material> = {
      steppe: lam("steppe", () => ({ map: st })),
      road: lam("road", () => ({ map: roadTex() })),
      mud: lam("mud", () => ({ map: stoneHD("mudHD", ["#d8b886", "#ccab78", "#e0c294", "#c7a473"], "#a98a62") })),
      mudDark: lam("mudDark", () => ({ map: stoneHD("mudHD", ["#d8b886", "#ccab78", "#e0c294", "#c7a473"], "#a98a62"), color: "#c9b190" })),
      plaster: lam("plaster", () => ({ color: "#ecdcbc" })),
      tile: lam("tile", () => ({ map: tileTex() })),
      tileDome: lam("tileDome", () => ({ color: "#2f8fd0" })),
      gold: lam("gold", () => ({ color: "#e8b93a" })),
      wood: lam("wood", () => ({ color: "#8a5a34" })),
      red: lam("red", () => ({ color: "#b8322c" })),
      felt: lam("felt", () => ({ map: feltTex() })),
      feltRoof: lam("feltRoof", () => ({ color: "#e9dfca", side: THREE.DoubleSide })),
      carpet: lam("carpet", () => ({ map: carpetTex() })),
      sand: lam("sand", () => ({ color: "#e6cf98" })),
      rock: lam("rock", () => ({ color: "#9a8f86" })),
      mount: lam("mount", () => ({ color: "#a59ab5" })),
      bush: lam("bush", () => ({ color: "#7d8a48" })),
      pave: lam("pave", () => ({ map: stoneHD("paveHD", ["#efe2c8", "#e6d6b8", "#f3e8d2", "#dccaa8"], "#bfa982") })),
    };
    const b = new Batch();
    // ground: steppe disc (radius 700) over the sea plane
    const gr = new THREE.CircleGeometry(700, 96); gr.rotateX(-Math.PI / 2);
    const guv = gr.attributes.uv as THREE.BufferAttribute, gp = gr.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < guv.count; i++) guv.setXY(i, gp.getX(i), gp.getZ(i));
    b.add(gr, M.steppe);
    // caravan road from the camp to the gate
    const road = new THREE.PlaneGeometry(6, 1, 1, 60); road.rotateX(-Math.PI / 2);
    const rp = road.attributes.position as THREE.BufferAttribute, ruv = road.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < rp.count; i++) {
      const s = rp.getZ(i) + 0.5, x = rp.getX(i); // s 0..1 along the road
      const cx = 0 + (150 - 0) * s, cz = -8 + (110 + 8) * s, wig = 6 * Math.sin(s * 7);
      const ang = Math.atan2(118, 150), nx = -Math.sin(ang), nz = Math.cos(ang);
      rp.setXYZ(i, cx + wig * nx + x * nx * 1.2, 0.03, cz + wig * nz + x * nz * 1.2);
      ruv.setXY(i, x / 4, s * 190 / 4);
    }
    road.computeVertexNormals();
    b.add(road, M.road);
    // Otrar
    walledTown(b, M, { x0: -30, x1: 30, z0: -70, z1: -10, h: 7, gate: true }, 7);
    // the capital (walls + palace iwan, minarets, big dome, throne terrace)
    const [cx, , cz] = CAP;
    walledTown(b, M, { x0: cx - 45, x1: cx + 45, z0: cz - 70, z1: cz + 40, h: 9, gate: true }, 11, true, [cx - 22, cz - 32, cx + 22, cz + 40]);
    const pz = cz - 6; // palace front line
    b.add(box(cx - 16, 0, pz - 10, cx + 16, 20, pz), M.plaster);
    b.add(box(cx - 9, 0, pz - 0.2, cx + 9, 18, pz + 0.6), M.tile);
    b.add(box(cx - 6, 0, pz + 0.1, cx + 6, 13, pz + 0.7), lam("iwan", () => ({ color: "#1f4f86" })));
    const arch = new THREE.CylinderGeometry(6, 6, 0.6, 24, 1, false, 0, Math.PI); arch.rotateZ(Math.PI / 2); arch.rotateY(Math.PI / 2);
    arch.translate(cx, 13, pz + 0.4); b.add(arch, lam("iwan", () => ({ color: "#1f4f86" })));
    for (const s of [-1, 1]) {
      b.add(cyl(cx + s * 13, pz + 1, 1.6, 1.3, 0, 32, 16), M.tile);
      b.add(cyl(cx + s * 13, pz + 1, 2.0, 2.0, 28, 29.2, 16), M.gold);
      b.add(dome(cx + s * 13, 32, pz + 1, 1.4, 1.3), M.tileDome);
    }
    b.add(cyl(cx, pz - 14, 10, 10, 14, 24, 32), M.tile);
    b.add(dome(cx, 24, pz - 14, 10, 1.25), M.tileDome);
    b.add(cyl(cx, pz - 14, 0.4, 0.1, 36.5, 40, 6), M.gold);
    // throne terrace in front of the iwan, carpet toward +z
    b.add(box(cx - 5, 0, pz + 0.7, cx + 5, 0.6, pz + 5.5), M.pave);
    const cp = new THREE.PlaneGeometry(4, 12); cp.rotateX(-Math.PI / 2); cp.translate(cx, 0.05, pz + 11.6); b.add(cp, M.carpet);
    const cp2 = new THREE.PlaneGeometry(3, 2.2); cp2.rotateX(-Math.PI / 2); cp2.translate(cx, 0.62, pz + 4.3); b.add(cp2, M.carpet);
    b.add(box(cx - 1.3, 0.6, pz + 1.6, cx + 1.3, 0.95, pz + 3.2, 2), M.gold);
    b.add(box(cx - 1.3, 0.6, pz + 1.2, cx + 1.3, 4.2, pz + 1.7, 2), M.gold);
    b.add(box(cx - 1.0, 0.95, pz + 1.7, cx + 1.0, 1.05, pz + 3.0, 2), M.red);
    for (const s of [-1, 1]) b.add(cyl(cx + s * 1.3, pz + 1.45, 0.22, 0.22, 4.2, 4.6, 10), M.gold);
    // courtyard paving
    const pv = new THREE.PlaneGeometry(40, 30); pv.rotateX(-Math.PI / 2); pv.translate(cx, 0.02, pz + 14);
    const pu = pv.attributes.uv as THREE.BufferAttribute; for (let i = 0; i < pu.count; i++) pu.setXY(i, pu.getX(i) * 10, pu.getY(i) * 7.5);
    b.add(pv, M.pave);
    // Mongol camp: yurts around the khan's big yurt
    const [kx, , kz] = CAMP;
    yurt(b, M, kx, kz, 5, true);
    const rr = rng(5);
    for (let i = 0; i < 22; i++) {
      const a = (i / 22) * Math.PI * 2 + 0.4, d = 16 + (i % 3) * 9 + U(rr, -2, 2);
      const x = kx + d * Math.cos(a), z = kz + d * Math.sin(a) - 8;
      if (z > kz + 4 && Math.abs(x - kx) < 9) continue;
      yurt(b, M, x, z, U(rr, 2.6, 3.4));
    }
    // tug standards by the khan's yurt (poles + black horsetail cones)
    const tugM = lam("tug", () => ({ map: tugTex() }));
    const tug = (x: number, z: number, h = 7.5) => {
      b.add(cyl(x, z, 0.08, 0.07, 0, h, 6), M.wood);
      const c = new THREE.ConeGeometry(0.55, 1.6, 12, 1, true); c.translate(x, h - 1.4, z); b.add(c, tugM);
      b.add(cyl(x, z, 0.55, 0.12, h - 0.6, h - 0.4, 12), M.gold);
      const tip = new THREE.ConeGeometry(0.12, 0.6, 6); tip.translate(x, h + 0.3, z); b.add(tip, M.gold);
    };
    for (const [dx, dz] of [[-4, 7.5], [4, 7.5], [-7, 4], [7, 4]]) tug(kx + dx, kz + dz);
    // distant mountains ring
    const mr = rng(9);
    for (let i = 0; i < 40; i++) {
      const a = (i / 40) * Math.PI * 2, d = U(mr, 520, 640), h = U(mr, 50, 120);
      const c = new THREE.ConeGeometry(U(mr, 70, 130), h, 7, 1); c.translate(Math.cos(a) * d, h / 2 - 4, Math.sin(a) * d);
      b.add(c, M.mount);
    }
    // steppe shrubs (low lumpy cones), avoiding the towns and the camp
    const sr = rng(3);
    for (let i = 0; i < 700; i++) {
      const x = U(sr, -250, 260), z = U(sr, -120, 260);
      if (x > -36 && x < 36 && z > -76 && z < 2) continue;
      if (Math.hypot(x - kx, z - kz) < 40) continue;
      if (x > cx - 52 && x < cx + 52 && z > cz - 76 && z < cz + 60) continue;
      const s = U(sr, 0.4, 1.1), c = new THREE.IcosahedronGeometry(s, 0); c.scale(1.2, 0.6, 1.2); c.translate(x, s * 0.3, z);
      b.add(c, M.bush);
    }
    // the island: a sand mound with rocks and one bent palm-less shrub
    const [ix, , iz] = ISLAND;
    const isl = new THREE.SphereGeometry(9, 32, 12, 0, Math.PI * 2, 0, Math.PI / 2); isl.scale(1, 0.14, 1); isl.translate(ix, -0.3, iz); b.add(isl, M.sand);
    for (const [dx, dz, s] of [[-4, -3, 1.2], [5, -1, 0.9], [2, 4, 0.7], [-2, -6, 0.8]]) { const r = new THREE.DodecahedronGeometry(s, 0); r.translate(ix + dx, 0.3, iz + dz); b.add(r, M.rock); }
    b.build(R);
    // sea: a big untextured plane under the steppe disc, with the river shader's colour logic
    this.WU = {
      wNearC: { value: new THREE.Color() }, wMidC: { value: new THREE.Color() }, wFarC: { value: new THREE.Color() },
      wCrest: { value: new THREE.Color() }, wTrough: { value: new THREE.Color() }, wGlint: { value: new THREE.Color() },
      wShade: { value: new THREE.Vector3(0.5, 0.56, 0.72) }, wNearTex: { value: waterNear() }, wFarTex: { value: waterFar() }, wTime: { value: 0 },
    };
    for (const t of [this.WU.wNearTex.value, this.WU.wFarTex.value] as THREE.Texture[]) { t.colorSpace = THREE.NoColorSpace; t.needsUpdate = true; }
    const waterM = new THREE.MeshLambertMaterial({ color: 0xffffff });
    waterM.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, this.WU);
      sh.vertexShader = sh.vertexShader.replace("#include <common>", "#include <common>\nvarying vec3 vWP;")
        .replace("#include <project_vertex>", "#include <project_vertex>\nvWP = (modelMatrix * vec4(transformed, 1.0)).xyz;");
      sh.fragmentShader = sh.fragmentShader.replace("#include <common>", WATER_DECL).replace("#include <map_fragment>", WATER_COL)
        .replace("#include <lights_fragment_begin>", "float sunVis = 1.0;\n" + LFB)
        .replace("#include <lights_fragment_end>", "#include <lights_fragment_end>\n  reflectedLight.directDiffuse = diffuseColor.rgb * mix(wShade, vec3(1.0), sunVis);\n  reflectedLight.indirectDiffuse = vec3(0.0);");
    };
    waterM.customProgramCacheKey = () => "sea1";
    const sea = new THREE.Mesh(new THREE.PlaneGeometry(6000, 6000).rotateX(-Math.PI / 2).translate(0, -0.25, 0), waterM);
    sea.receiveShadow = true; R.add(sea);
    // dynamic: Otrar gate doors (hinged on their outer edges), Mongol standards on the walls (shown late), smoke
    for (const s of [-1, 1]) {
      const g = new THREE.Group(); g.position.set(s * 3.2, 0, -9.6);
      const d = new THREE.Mesh(box(s > 0 ? -3.2 : 0, 0, -0.2, s > 0 ? 0 : 3.2, 6.2, 0.2, 2), lam("door", () => ({ color: "#7a4a28" })));
      d.castShadow = true; d.receiveShadow = true; g.add(d);
      for (const y of [1.2, 3.1, 5.0]) { const st2 = new THREE.Mesh(box(s > 0 ? -3.1 : 0.1, y, 0.18, s > 0 ? -0.1 : 3.1, y + 0.3, 0.3, 2), M.rock); g.add(st2); }
      this.doors.push(g); R.add(g);
    }
    const flagAt = (x: number, y: number, z: number, from: number) => {
      const g = new THREE.Group();
      const pole = new THREE.Mesh(cyl(0, 0, 0.09, 0.07, 0, 6, 6), M.wood);
      const tail = new THREE.Mesh(new THREE.ConeGeometry(0.5, 1.5, 10, 1, true).translate(0, 4.6, 0), tugM);
      const top = new THREE.Mesh(new THREE.ConeGeometry(0.12, 0.6, 6).translate(0, 6.3, 0), M.gold);
      g.add(pole, tail, top); g.position.set(x, y, z); g.userData.from = from; g.traverse((o) => { o.castShadow = true; });
      this.flags.push(g); R.add(g);
    };
    for (const [x, y, z] of [[0, 11.1, -8.4], [-30, 11.1, -10], [30, 11.1, -10], [-15, 8.1, -10], [15, 8.1, -10]] as V3[]) flagAt(x, y, z, FLAGS_FROM.otrar);
    for (const [dx, y, dz] of [[0, 13.1, 41.6], [-45, 13.1, 40], [45, 13.1, 40], [-13, 33.5, -5], [13, 33.5, -5], [0, 1.2, 14]] as V3[]) flagAt(cx + dx, y, cz + dz, FLAGS_FROM.capital);
    const smokeT = smokeTex();
    for (const [top, n, id0] of [[[8, 4, -30], 7, FLAGS_FROM.otrar], [[-14, 4, -50], 6, FLAGS_FROM.otrar], [[cx + 20, 5, cz - 30], 7, FLAGS_FROM.capital], [[cx - 25, 5, cz - 10], 7, FLAGS_FROM.capital], [[cx + 5, 6, cz + 20], 6, FLAGS_FROM.capital]] as const)
      for (let k = 0; k < n; k++) {
        const mat = new THREE.MeshLambertMaterial({ map: smokeT, transparent: true, depthWrite: false });
        const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), mat); m.layers.set(NOINK);
        this.smoke.push({ m, mat, top: top as unknown as V3, k: k / n, id0 }); R.add(m);
      }
  }

  private shotSun(id: number, s: ShotDef, L: LightPreset) {
    let v = this.sunCache.get(id);
    if (v) return v;
    let fx = 0, fz = 0;
    for (let f = s.a; f < s.b; f += 3) { const c = camAt(id, f), x = c.look[0] - c.pos[0], z = c.look[2] - c.pos[2], n = Math.hypot(x, z) || 1; fx += x / n; fz += z / n; }
    const n = Math.hypot(fx, fz) || 1; fx /= n; fz /= n;
    const az = THREE.MathUtils.degToRad(s.sunAz ?? L.az), el = THREE.MathUtils.degToRad(s.sunEl ?? L.el);
    const hx = fx * Math.cos(az) - fz * Math.sin(az), hz = fz * Math.cos(az) + fx * Math.sin(az);
    v = new THREE.Vector3(hx * Math.cos(el), Math.sin(el), hz * Math.cos(el)).normalize();
    this.sunCache.set(id, v);
    return v;
  }
  private actor(i: number) { while (this.actors.length <= i) this.actors.push(new Actor(this.root)); return this.actors[i]; }
  private fx(i: number) { while (this.fxs.length <= i) this.fxs.push(new Fx(this.root)); return this.fxs[i]; }

  update(id: number, f: number, cam: THREE.PerspectiveCamera, scene: THREE.Scene) {
    const t = f / FPS, s = SHOTS[id - 1], L = LIGHTS[s.light], K = LOOK[s.light];
    const c = camAt(id, f);
    cam.position.set(...c.pos); cam.up.set(0, 1, 0); cam.lookAt(...c.look); cam.rotateZ(c.roll);
    cam.fov = c.fov; cam.near = 0.15; cam.far = 2000; cam.updateProjectionMatrix(); cam.updateMatrixWorld();
    cam.layers.enable(NOINK);
    const focus = V(...c.look), dist = cam.position.distanceTo(focus);
    const sunDir = this.shotSun(id, s, L);
    this.hemi.color.set(L.sky); this.hemi.groundColor.set(L.ground); this.hemi.intensity = L.hemiI;
    this.sun.color.set(L.sunCol); this.sun.intensity = L.sunI;
    const Rr = THREE.MathUtils.clamp(dist * 1.2 + 8, 12, s.shadowR ?? 90);
    this.sun.position.copy(focus).addScaledVector(sunDir, 300); this.sun.target.position.copy(focus);
    const sc = this.sun.shadow.camera;
    sc.left = -Rr; sc.right = Rr; sc.top = Rr; sc.bottom = -Rr; sc.near = 20; sc.far = 650; sc.updateProjectionMatrix();
    this.sun.shadow.bias = L.bias; this.sun.shadow.normalBias = L.normalBias * (Rr / 12);
    TONE.uLitCol.value.set(...L.lit); TONE.uShadeCol.value.set(...L.shade); TONE.uShadeLift.value.set(...L.lift);
    TONE.uLambert.value = L.lambert; TONE.uSideK.value = L.sideK; TONE.uTerm.value = L.term; TONE.uBounce.value.set(...K.bounce); TONE.uSat.value = K.sat;
    CHAR.uCharTint.value.set(...L.charTint); CHAR.uCharShade.value = L.charShade; CHAR.uGrad.value = L.charGrad;
    CHAR.uBodyGrad.value = L.bodyGrad; CHAR.uSideTint.value.set(...L.sideTint);
    const su = this.skyMat.uniforms;
    K.sky.c.forEach((h, i) => untone(h, su["c" + i].value));
    const e = K.sky.e.map((deg) => THREE.MathUtils.degToRad(deg));
    su.e.value.set(e[1], e[2], e[3], e[4]);
    this.sky.position.copy(cam.position);
    untone(L.fog, this.fog.color); this.fog.near = s.fog?.[0] ?? 80; this.fog.far = s.fog?.[1] ?? 750;
    scene.fog = this.fog; scene.background = null;
    const showSun = s.light === "golden";
    this.sunDisc.visible = this.sunHalo.visible = showSun;
    if (showSun) {
      this.sunDisc.position.copy(cam.position).addScaledVector(sunDir, 1200);
      this.sunDisc.scale.setScalar(2 * 1200 * Math.tan(THREE.MathUtils.degToRad(1.7)));
      this.sunHalo.position.copy(this.sunDisc.position); this.sunHalo.scale.setScalar(2 * 1200 * Math.tan(THREE.MathUtils.degToRad(24)));
      (this.sunHalo.material as THREE.SpriteMaterial).color.set(L.sunDisc).multiplyScalar(1.3);
    }
    for (let i = 0; i < this.clouds.length; i++) {
      const m = this.clouds[i]; m.position.x += 0; m.lookAt(cam.position.x, m.position.y, cam.position.z);
      (m.material as THREE.MeshBasicMaterial).map = this.cloudMaps[s.light][i % 4];
    }
    const W = this.WU, wc = K.water;
    untone(wc.near, W.wNearC.value); untone(wc.mid, W.wMidC.value); untone(wc.far, W.wFarC.value);
    untone(wc.crest, W.wCrest.value); untone(wc.trough, W.wTrough.value); untone(wc.glint, W.wGlint.value);
    W.wShade.value.set(...wc.shade); W.wTime.value = t;
    // gate doors: closed, then (shot 10c) the left door falls outward
    const fall = gateFall(id, f);
    this.doors[0].rotation.set(fall * 1.45, 0, 0); this.doors[1].rotation.set(fall * 1.3, 0, 0);
    for (const fl of this.flags) fl.visible = id >= fl.userData.from && !(id === fl.userData.from && f < (s.flagAt ?? 0));
    for (const sm of this.smoke) {
      sm.m.visible = id >= sm.id0;
      if (!sm.m.visible) continue;
      const u = (t * 0.09 + sm.k) % 1, sz = 4 + u * 14;
      sm.m.position.set(sm.top[0] - u * 10, sm.top[1] + u * 26, sm.top[2] + u * 4);
      sm.m.scale.set(sz, sz, 1); sm.m.quaternion.copy(cam.quaternion);
      sm.mat.opacity = 0.8 * (1 - u) ** 1.2;
    }
    // ---- cast + effects from the story ----
    const right = V(0, 0, 0).setFromMatrixColumn(cam.matrixWorld, 0);
    const stg = stage(id, f, { pos: cam.position.clone(), right, sun: sunDir });
    this.frustum.setFromProjectionMatrix(this.m4.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    let ai = 0;
    const used: Actor[] = [];
    for (const p of stg.places) {
      const sc2 = p.scale ?? 1;
      if (!this.frustum.intersectsSphere(this.sph.set(this.v.set(p.x, p.y + 1.2 * sc2, p.z), 4 * sc2))) continue;
      const a = this.actor(ai++);
      a.r = this.pool.req(p.key, p.size[0], p.size[1], p.size[2], p.draw);
      a.mesh.geometry = p.geo;
      a.mesh.visible = true;
      a.mesh.position.set(p.x, p.y, p.z);
      a.mesh.rotation.set(0, p.yaw ?? Math.atan2(cam.position.x - p.x, cam.position.z - p.z), p.roll ?? 0);
      a.mesh.scale.set(p.mirror ? -sc2 : sc2, sc2, sc2);
      a.mesh.castShadow = L.actorShadow;
      used.push(a);
    }
    for (let i = ai; i < this.actors.length; i++) this.actors[i].mesh.visible = false;
    let fi = 0;
    const fused: Fx[] = [];
    for (const p of stg.fx) {
      if (!this.frustum.intersectsSphere(this.sph.set(this.v.set(p.x, p.y, p.z), Math.max(p.w, p.h)))) continue;
      const e2 = this.fx(fi++);
      e2.r = this.pool.req(p.key, p.cw, p.ch, p.k ?? 1, p.draw);
      e2.use(!!p.soft);
      e2.mesh.visible = true;
      e2.mesh.position.set(p.x, p.y, p.z);
      if (p.flat) e2.mesh.rotation.set(-Math.PI / 2, 0, p.rot ?? 0);
      else { e2.mesh.quaternion.copy(cam.quaternion); e2.mesh.rotateZ(p.rot ?? 0); }
      e2.mesh.scale.set(p.w, p.h, 1);
      fused.push(e2);
    }
    for (let i = fi; i < this.fxs.length; i++) this.fxs[i].mesh.visible = false;
    this.pool.flush();
    for (const a of used) a.bind();
    for (const e2 of fused) e2.bind();
    return focus;
  }
}

const WATER_DECL = `#include <common>
varying vec3 vWP;
uniform vec3 wNearC, wMidC, wFarC, wCrest, wTrough, wGlint, wShade;
uniform sampler2D wNearTex, wFarTex;
uniform float wTime;`;
const WATER_COL = `
  vec3 wV = vWP - cameraPosition;
  float wd = length(wV);
  float wDep = asin(clamp(-wV.y / wd, 0.0, 1.0));
  float wf = 1.0 - smoothstep(0.0, 0.42, wDep);
  vec3 wc = mix(mix(wNearC, wMidC, smoothstep(0.0, 0.55, wf)), wFarC, smoothstep(0.55, 1.0, wf));
  vec2 wp = vWP.xz + vec2(0.35 * wTime, 0.0);
  vec4 mk = mix(texture2D(wNearTex, wp / 8.0), texture2D(wFarTex, wp / 40.0 + 0.37), smoothstep(25.0, 90.0, wd));
  wc = mix(wc, wTrough, mk.g * 0.6);
  wc = mix(wc, wCrest, mk.r * 0.7);
  wc = mix(wc, wGlint, mk.b * (0.3 + 0.5 * wf));
  diffuseColor.rgb = wc;`;
