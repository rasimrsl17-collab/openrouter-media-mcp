// Otrar short: our own flat cartoon animals and props in the same ink style as toon.ts (side views facing
// screen-right; cards are mirrored in 3D for the other direction). Design spaces:
//   camel 1000 x 1000 (feet y 975, 1000 units = 2.6 m), horse + rider 1000 x 1000 (1000 = 2.7 m),
//   sheep 600 x 600 (600 = 1.0 m), fallen turban / silver pile / text cards on their own small canvases.
import { Pen, INK, mul, mix, bodySide, Outfit, Expr } from "./toon";

type P2 = [number, number];
const two = Math.PI * 2;
const ellipse = (cx: number, cy: number, rx: number, ry: number, n = 48, bump?: (x: number, top: boolean) => number): P2[] => {
  const out: P2[] = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * two, x = cx + rx * Math.cos(t);
    let y = cy + ry * Math.sin(t);
    if (bump) y += bump(x, Math.sin(t) < 0);
    out.push([x, y]);
  }
  return out;
};
const LIGHT = (-120 * Math.PI) / 180;
const SH: [number, number, number] = [0.72, 0.7, 0.8];

/** one leg: hip -> knee -> foot with a hoof/pad, gait phase 0..1, stride s (units) */
const leg = (p: Pen, hip: P2, len: number, ph: number, s: number, col: string, w: number, pad: string) => {
  const c = ((ph % 1) + 1) % 1;
  let fx: number, fy: number;
  if (c < 0.5) { fx = hip[0] + s / 2 - s * (c / 0.5); fy = hip[1] + len; }
  else { const k = (c - 0.5) / 0.5; fx = hip[0] - s / 2 + s * k; fy = hip[1] + len - 0.18 * len * Math.sin(Math.PI * k); }
  const knee: P2 = [(hip[0] + fx) / 2 + 0.06 * len, (hip[1] + fy) / 2];
  p.line([hip, knee, [fx, fy]], col, w);
  p.ell(fx + w * 0.25, fy, w * 0.75, w * 0.45, pad, 6);
};

/** camel with packs. phase = walk cycle 0..1 (0 = standing still if stride 0). packs: silver / silk loads */
export const camel = (p: Pen, phase: number, stride: number, packs = true, look = 0) => {
  const col = "#d3a066", dark = mul(col, SH), far = mix(col, INK, 0.3);
  // far legs
  leg(p, [345, 540], 405, phase + 0.5, stride, far, 34, "#5a4030");
  leg(p, [615, 540], 405, phase, stride, far, 34, "#5a4030");
  // tail
  p.line([[255, 470], [235, 560], [240, 610]], dark, 16);
  // body + hump
  const body = ellipse(470, 470, 235, 108, 64, (x, top) => (top ? -120 * Math.exp(-(((x - 450) / 105) ** 2)) : 0));
  p.gradFill(body, col, dark, LIGHT);
  p.poly(body, null, 12);
  // neck + head (bob with the walk)
  const bob = stride ? 10 * Math.sin(two * phase * 2) : 0;
  const nk: P2[] = [[650, 450], [760, 520 + bob * 0.5], [800, 330 + bob]];
  p.line(nk, col, 78);
  p.stroke(nk, 62, col);
  const hx = 840, hy = 300 + bob;
  const head = ellipse(hx, hy, 78, 42, 40).map(([x, y]) => [x, y + (x > hx ? 0.25 * (x - hx) : 0)] as P2);
  p.gradFill(head, col, dark, LIGHT);
  p.poly(head, null, 11);
  p.ell(hx - 52, hy - 40, 12, 22, dark, 8, 0, 360, -20);
  p.dot(hx + 8 + look * 4, hy - 12, 9);
  p.arc(hx + 8, hy - 26, 16, 8, 200, 330, 6);
  p.stroke([[hx + 50, hy + 30], [hx + 76, hy + 34]], 6);
  // packs: saddle blanket, two bulging sacks with silver, a silk bolt on top
  if (packs) {
    p.poly([[350, 360], [560, 360], [585, 520], [330, 520]], "#a8323a", 10);
    p.clip([[350, 360], [560, 360], [585, 520], [330, 520]], () => { for (let i = 0; i < 6; i++) p.stroke([[340, 380 + i * 26], [580, 380 + i * 26]], 6, i % 2 ? "#e8b93a" : "#2f5f9a"); });
    p.poly([[350, 360], [560, 360], [585, 520], [330, 520]], null, 10);
    const sack = ellipse(455, 560, 95, 70, 40);
    p.gradFill(sack, "#c9b48a", mul("#c9b48a", SH), LIGHT);
    p.poly(sack, null, 10);
    for (const [x, y] of [[420, 505], [455, 498], [490, 506], [438, 520], [474, 520]] as P2[]) p.ell(x, y, 17, 8, "#e6e9ec", 5);
    p.stroke([[380, 520], [530, 520]], 8, "#7a5a3a");
    const roll: P2[] = [[360, 300], [560, 300], [560, 345], [360, 345]];
    p.poly(roll, "#3f86c9", 10);
    p.clip(roll, () => { for (let i = 0; i < 5; i++) p.stroke([[380 + i * 40, 300], [395 + i * 40, 345]], 7, "#f2d36b"); });
    p.poly(roll, null, 10);
    p.ell(560, 322, 14, 23, "#2f6fae", 8);
  }
  // near legs
  leg(p, [375, 545], 400, phase, stride, col, 38, "#5a4030");
  leg(p, [640, 545], 400, phase + 0.5, stride, col, 38, "#5a4030");
};

/** galloping or walking horse with a rider drawn by toon.bodySide (upper body only) */
export const horseRider = (p: Pen, rider: Outfit | null, phase: number, gallop: number, expr: Expr = "stern", light = LIGHT, seed = 3, coat = "#8a5634", banner?: string) => {
  const col = coat, dark = mul(col, SH), far = mix(col, INK, 0.32), mane = "#2d2320";
  const g = p.g;
  const lift = gallop * 26 * Math.sin(two * phase * 2), stride = 120 + 160 * gallop;
  const by = 560 - lift;
  // far legs
  leg(p, [330, by + 40], 360, phase + 0.45, stride, far, 30, "#2d2320");
  leg(p, [620, by + 40], 360, phase + 0.05, stride, far, 30, "#2d2320");
  // tail
  p.line([[255, by - 50], [200, by + 10 + 40 * gallop], [190, by + 120 - 60 * gallop]], mane, 30);
  // rider (clipped above the saddle), drawn behind the horse body
  if (rider) {
    g.save();
    g.beginPath(); g.rect(0, 0, 1000, by - 30); g.clip();
    const k = 0.95, tx = 470 - 300 * k, ty = by - 85 - 643 * k;
    g.translate(tx, ty); g.scale(k, k);
    bodySide(p, rider, { mode: "stand", expr, light, seed, blink: 0 });
    g.restore();
    if (banner) { // standard pole held behind the rider
      p.band([[430, by - 40], [400, by - 640]], "#6a4a2a", 9, 3, "round");
      p.poly([[400, by - 640], [420, by - 600], [380, by - 600]], "#c9ccd2", 4);
      const tas: P2[] = [[395, by - 600], [420, by - 600], [450, by - 470], [365, by - 470]];
      p.poly(tas, banner, 8);
      p.clip(tas, () => { for (let i = 0; i < 6; i++) p.stroke([[380 + i * 14, by - 590], [372 + i * 16, by - 470]], 3, mul(banner, [0.6, 0.6, 0.65])); });
    }
  }
  // body
  const body = ellipse(470, by, 225, 92, 56);
  p.gradFill(body, col, dark, LIGHT);
  p.poly(body, null, 12);
  // saddle cloth + rider's near thigh/shin over the flank
  p.poly([[390, by - 92], [560, by - 92], [575, by - 10], [380, by - 10]], "#2f5f9a", 9);
  p.stroke([[388, by - 50], [570, by - 50]], 7, "#e8b93a");
  if (rider) {
    const pants = mix(rider.pants, INK, 0.55);
    p.line([[480, by - 85], [540, by - 20], [515, by + 60]], pants, 34);
    p.line([[515, by + 60], [550, by + 66]], rider.boots, 26);
  }
  // neck + head
  const nb = gallop * 14 * Math.sin(two * phase * 2 + 1);
  p.line([[630, by - 40], [700, by - 150], [745, by - 240 + nb]], col, 92);
  p.stroke([[630, by - 40], [700, by - 150], [745, by - 240 + nb]], 74, col);
  const hx = 800, hy = by - 235 + nb;
  const head = ellipse(0, 0, 86, 40, 40).map(([x, y]) => {
    const a = 0.65, xx = x + (x > 0 ? 0 : 0), yy = y * (x > 20 ? 0.8 : 1);
    return [hx + xx * Math.cos(a) - yy * Math.sin(a), hy + xx * Math.sin(a) + yy * Math.cos(a)] as P2;
  });
  p.gradFill(head, col, dark, LIGHT);
  p.poly(head, null, 11);
  p.poly([[hx - 40, hy - 40], [hx - 30, hy - 82], [hx - 14, hy - 42]], col, 9);
  p.dot(hx - 8, hy - 14, 8);
  p.line([[hx - 50, hy - 34], [690, by - 165], [640, by - 70]], mane, 22);
  p.stroke([[hx - 30, hy + 10], [560, by - 70]], 4, "#3a2a20");
  // near legs
  leg(p, [360, by + 45], 355, phase, stride, col, 34, "#2d2320");
  leg(p, [640, by + 45], 355, phase + 0.55, stride, col, 34, "#2d2320");
};

/** sheep on a 600 x 600 canvas facing right, feet at 585 */
export const sheep = (p: Pen, phase: number, seed = 1) => {
  const wool = "#f3efe6", sh = mul(wool, [0.82, 0.8, 0.9]);
  for (const [x, ph] of [[230, 0.5], [380, 0]] as const) leg(p, [x, 400], 160, phase + ph, 30, "#3a3236", 20, "#2a2226");
  const puffs: [number, number, number][] = [];
  for (let i = 0; i < 9; i++) { const t = (i / 9) * two; puffs.push([300 + 150 * Math.cos(t), 330 + 85 * Math.sin(t), 62 + 10 * ((i * 7 + seed) % 3)]); }
  for (const [x, y, r] of puffs) p.ell(x, y, r, r, sh, 20);
  for (const [x, y, r] of puffs) p.ell(x, y, r, r, wool, 0);
  p.ell(300, 340, 150, 85, wool, 0);
  p.ell(285, 360, 120, 50, mix(wool, "#c9c2d8", 0.25), 0);
  for (const [x, ph] of [[260, 0], [410, 0.5]] as const) leg(p, [x, 405], 160, phase + ph, 30, "#3a3236", 22, "#2a2226");
  const head = ellipse(470, 280, 55, 40, 32);
  p.poly(head, "#3a3236", 10);
  p.ell(440, 252, 26, 14, "#3a3236", 8, 0, 360, -25);
  p.dot(488, 270, 7, "#ffffff"); p.dot(490, 271, 4);
};

/** a turban lying on the ground (flat card), 320 x 200 */
export const lostTurban = (p: Pen, col = "#efe6d2") => {
  const t = ellipse(160, 110, 120, 60, 40);
  p.gradFill(t, col, mul(col, SH), LIGHT);
  p.clip(t, () => { for (let i = 0; i < 4; i++) p.arc(160, 110, 110 - i * 22, 52 - i * 11, 0, 360, 5, mul(col, [0.75, 0.72, 0.74])); });
  p.poly(t, null, 10);
};

/** silver chest on the ground, 420 x 360 */
export const silverChest = (p: Pen) => {
  for (let i = 0; i < 11; i++) p.ell(90 + (i % 6) * 48 + (i > 5 ? 24 : 0), 120 - (i > 5 ? 22 : 0), 30, 14, "#e4e7ea", 6);
  p.poly([[60, 130], [360, 130], [350, 330], [70, 330]], "#8a5a34", 10);
  p.band([[60, 160], [360, 160]], "#e8b93a", 14, 4);
  p.ell(210, 220, 20, 24, "#e8b93a", 6);
};

/** big year / place caption card, 900 x 360: cream parchment tag with ink lettering */
export const titleCard = (p: Pen, text: string, sub = "") => {
  const g = p.g;
  p.poly([[40, 60], [860, 40], [880, 300], [30, 320]], "#f4e6c4", 14);
  g.fillStyle = INK; g.textAlign = "center"; g.textBaseline = "middle";
  g.font = `900 ${sub ? 150 : 180}px Georgia, 'DejaVu Serif', serif`;
  g.fillText(text, 455, sub ? 150 : 185);
  if (sub) { g.font = "700 64px Georgia, 'DejaVu Serif', serif"; g.fillText(sub, 455, 260); }
};

/** cartoon flash burst / impact star, 600 x 600 */
export const burst = (p: Pen, t: number, col = "#fff3b0") => {
  const n = 12, pts: P2[] = [];
  for (let i = 0; i < 2 * n; i++) { const a = (i / (2 * n)) * two, r = (i % 2 ? 120 : 260) * (0.6 + 0.4 * t); pts.push([300 + r * Math.cos(a), 300 + r * Math.sin(a)]); }
  p.poly(pts, col, 10);
};

/** a Mongol hat lying on the ground (front-on card), 300 x 240 */
export const mongolHat = (p: Pen, col = "#2f5f9a") => {
  p.poly([[60, 170], [130, 40], [150, 34], [170, 40], [240, 170]], col, 10);
  p.poly([[30, 160], [270, 160], [262, 215], [38, 215]], "#7a5232", 10);
  p.ell(150, 30, 14, 14, "#e8b93a", 6);
};
