// Cartoon short (flat characters in a 3D toon world), driven by a plan in inputProps (see story.ts). From the Otrar sample.
// One three.js world (world.ts) posed per frame from the story timeline (story.ts). Post chain (look-match pass):
//   InkPass (world ink lines, own pass) -> lens blur pre + main (thin-lens DOF per shot from dofAt) ->
//   [bloom (emissive only) + NEUTRAL tone mapping + colour grade] (one merged EffectPass), MSAA 4.
// Ink runs before the DOF so lines blur with what they belong to; bloom after the DOF so glows defocus with their
// source; the grade is display-referred, so it comes after tone mapping. Every pixel-sized parameter is specified at
// 1080x1920 and scaled with the output size, so stills at --scale 0.5 and the 1440x2560 final match.
// Place changes crossfade by stacking a second canvas for the fade frames; the hook ends on a 4-frame white flash.
import React, { useEffect, useMemo, useState } from "react";
import * as THREE from "three";
import { AbsoluteFill, continueRender, delayRender, getInputProps, staticFile, useCurrentFrame } from "remotion";
// headless (SwiftShader) fix: the EffectComposer adds its passes after the first advance(), so render once more
export const Kick: React.FC = () => { const f = useCurrentFrame(); const { advance } = useThree(); useEffect(() => { const h = delayRender("kick"); const r = requestAnimationFrame(() => { advance(performance.now()); requestAnimationFrame(() => continueRender(h)); }); return () => cancelAnimationFrame(r); }, [f, advance]); return null; };
import { ThreeCanvas } from "@remotion/three";
import { useThree } from "@react-three/fiber";
import { EffectComposer } from "@react-three/postprocessing";
import { BlendFunction, BloomEffect, ToneMappingEffect, ToneMappingMode } from "postprocessing";
import { World } from "./world";
import { InkPass, noInkFallback } from "./ink";
import { LensBlur, GrainEffect } from "./lensblur";
import { GradeEffect, GRADES, GRADE_STRENGTH, gradeFor } from "./grade";
import { FLASH_AT, SHOTS, TITLES, WORDS, layersAt, dofAt, initStory, Plan } from "./story";

// fonts shipped with the project (DejaVu, free licence): the same look on Windows and Linux, Azerbaijani/Turkish letters
const FONT_CSS = `@font-face{font-family:"ShortSans";src:url("${staticFile("fonts/DejaVuSans-Bold.ttf")}") format("truetype");font-weight:800}
@font-face{font-family:"ShortSerif";src:url("${staticFile("fonts/DejaVuSerif-Bold.ttf")}") format("truetype");font-weight:700}`;
if (typeof document !== "undefined" && !document.getElementById("short-fonts")) {
  const st = document.createElement("style"); st.id = "short-fonts"; st.textContent = FONT_CSS; document.head.appendChild(st);
  const h = delayRender("fonts");
  Promise.all([document.fonts.load('800 40px "ShortSans"'), document.fonts.load('700 40px "ShortSerif"')]).finally(() => continueRender(h));
}
/** inputProps `{ step: 2 }` with the 15 fps composition renders every 2nd frame ("on twos"); muxing doubles them back to 30 fps */
const STEP = (getInputProps() as { step?: number }).step ?? 1;
const useF = () => useCurrentFrame() * STEP;

/** A/B switches for test stills only (Remotion inputProps `{ post: { ink: false, ... } }`); everything is on by default. */
type PostToggles = { ink: boolean; lens: boolean; pre: boolean; bloom: boolean; grade: boolean; grain: boolean };
const toggles = (): PostToggles => ({ ink: true, lens: true, pre: true, bloom: true, grade: true, grain: false, ...((getInputProps() as { post?: Partial<PostToggles> }).post ?? {}) });

/** Bloom for emissive sources only (depth.md 6.4). Its MIP chain always starts at 540x960 (half of 1080x1920),
 *  whatever the output size, so the glow keeps the same size relative to the frame (e-fold ~30 px at 1080p,
 *  ~1.5 % of the frame height) at 540, 1080 and 1440 widths. ADD blend: HDR-safe (SCREEN darkens values > 1). */
const makeBloom = () => {
  const b = new BloomEffect({ blendFunction: BlendFunction.ADD, intensity: 0.5, luminanceThreshold: 1.0, luminanceSmoothing: 0.2, mipmapBlur: true, levels: 6, radius: 0.6 });
  const mip = b.mipmapBlurPass;
  const setSize = mip.setSize.bind(mip);
  mip.setSize = (w: number, h: number) => setSize(Math.round((1920 * w) / Math.max(h, 1)), 1920);
  return b;
};

const fwd = new THREE.Vector3(), fpt = new THREE.Vector3();


const Inner: React.FC<{ id: number }> = ({ id }) => {
  const f = useF();
  const { camera, scene } = useThree();
  const world = useMemo(() => new World(), []);
  const target = useMemo(() => new THREE.Vector3(), []);
  const on = useMemo(toggles, []);
  const fx = useMemo(() => ({
    ink: new InkPass(scene, camera as THREE.PerspectiveCamera),
    lens: new LensBlur({ maxCoC: 24, nearScale: 1.2 }),
    bloom: makeBloom(),
    tone: new ToneMappingEffect({ mode: ToneMappingMode.NEUTRAL }),
    grade: new GradeEffect(GRADES.day, GRADE_STRENGTH.day),
    grain: new GrainEffect({ amount: 0.025, cellPx: 1.5 }), // film grain, OFF by default (inputProps post.grain): the reference measures no grain and it quadruples the file size
  }), [camera, scene]);
  useEffect(() => () => fx.ink.dispose(), [fx]);
  const post = useMemo(() => (
    <EffectComposer multisampling={4}>
      {on.ink ? <primitive object={fx.ink} dispose={null} /> : null}
      {on.lens && on.pre ? <primitive object={fx.lens.pre} dispose={null} /> : null}
      {on.lens ? <primitive object={fx.lens.main} dispose={null} /> : null}
      {on.bloom ? <primitive object={fx.bloom} dispose={null} /> : null}
      <primitive object={fx.tone} dispose={null} />
      {on.grade ? <primitive object={fx.grade} dispose={null} /> : null}
      {on.grain ? <primitive object={fx.grain} dispose={null} /> : null}
    </EffectComposer>
  ), [fx, on]);
  const cam = camera as THREE.PerspectiveCamera;
  target.copy(world.update(id, f, cam, scene));
  noInkFallback(world.root);
  // thin-lens focus: distance along the view axis to the shot's focus point (default: the camera's look target)
  const d = dofAt(f);
  cam.getWorldDirection(fwd);
  if (d.focus) fpt.set(...d.focus(f)); else fpt.copy(target);
  fx.lens.focus = Math.max(0.3, fpt.sub(cam.position).dot(fwd));
  fx.lens.cInf = d.cInf;
  gradeFor(fx.grade, SHOTS[id - 1].light);
  fx.grain.seed = f; // deterministic per frame
  return (
    <>
      <primitive object={world.root} dispose={null} />
      {post}
    </>
  );
};

/** test stills only: inputProps `{ post: { dpr: 0.5 } }` forces the WebGL buffer size (R3F clamps dpr to >= 1 by default) */
const dprOverride = () => (getInputProps() as { post?: { dpr?: number } }).post?.dpr;
const ShotView: React.FC<{ id: number; alpha: number }> = ({ id, alpha }) => (
  <AbsoluteFill style={{ opacity: alpha }}>
    <ThreeCanvas width={1080} height={1920} {...(dprOverride() ? { dpr: dprOverride() } : {})} shadows gl={{ antialias: false, stencil: false, powerPreference: "high-performance", toneMappingExposure: 1.0 }}
      camera={{ fov: 40, near: 0.2, far: 1500 }}>
      <Inner id={id} />
      <Kick />
    </ThreeCanvas>
  </AbsoluteFill>
);

type W = { w: string; s: number; e: number };
// caption: 2-4 words at a time, grouped at punctuation / pauses
let groupsFor: W[] | null = null;
let GROUPS: { a: number; b: number; ws: W[] }[] = [];
const groups = () => {
  if (groupsFor === WORDS) return GROUPS;
  groupsFor = WORDS;
  GROUPS = makeGroups(WORDS);
  return GROUPS;
};
const makeGroups = (words: W[]): { a: number; b: number; ws: W[] }[] => {
  const out: { a: number; b: number; ws: W[] }[] = [];
  let cur: W[] = [];
  words.forEach((w, i) => {
    cur.push(w);
    const nx = words[i + 1], br = !nx || /[.,?!:]$/.test(w.w) || cur.length >= 3 || nx.s - w.e > 0.25;
    if (br) { out.push({ a: cur[0].s, b: cur[cur.length - 1].e, ws: cur }); cur = []; }
  });
  out.forEach((g, i) => { const nx = out[i + 1]; g.b = nx ? Math.min(nx.a, g.b + 0.5) : g.b + 0.6; });
  return out;
};
const Caption: React.FC<{ t: number }> = ({ t }) => {
  const g = groups().find((x) => t >= x.a && t < x.b);
  if (!g) return null;
  const pop = Math.min(1, (t - g.a) / 0.08);
  return (
    <AbsoluteFill style={{ justifyContent: "flex-end", alignItems: "center", paddingBottom: 380 }}>
      <div style={{ transform: `scale(${0.9 + 0.1 * pop})`, textAlign: "center", maxWidth: 940, fontFamily: "ShortSans, 'DejaVu Sans', sans-serif", fontWeight: 800, fontSize: 74, lineHeight: 1.12, letterSpacing: -1,
        color: "#ffffff", WebkitTextStroke: "10px #241726", paintOrder: "stroke fill", textShadow: "0 6px 0 rgba(36,23,38,0.55)" }}>
        {g.ws.map((w, i) => <span key={i} style={{ color: t >= w.s ? "#ffd84a" : "#ffffff" }}>{w.w.replace(/[,.]$/, "")} </span>)}
      </div>
    </AbsoluteFill>
  );
};
const Title: React.FC<{ f: number }> = ({ f }) => {
  const c = TITLES.find((x) => f >= x.a && f < x.b);
  if (!c) return null;
  const k = Math.min(1, (f - c.a) / 6), out = Math.min(1, (c.b - f) / 6);
  return (
    <AbsoluteFill style={{ alignItems: "center", paddingTop: 300 }}>
      <div style={{ opacity: Math.min(k, out), transform: `translateY(${(1 - k) * -30}px) rotate(-2deg)`, background: "#f4e4c1", border: "8px solid #241726", borderRadius: 18,
        padding: "14px 44px", fontFamily: "ShortSerif, 'DejaVu Serif', serif", fontWeight: 700, fontSize: 92, letterSpacing: 6, color: "#241726", boxShadow: "0 10px 0 rgba(36,23,38,0.5)" }}>
        {c.text}
      </div>
    </AbsoluteFill>
  );
};

export const CartoonShort: React.FC<{ plan: Plan }> = ({ plan }) => {
  initStory(plan);
  const f = useF();
  const flash = f >= FLASH_AT && f < FLASH_AT + 4 ? [1, 0.75, 0.45, 0.2][f - FLASH_AT] : 0;
  const nocap = (getInputProps() as { nocap?: boolean }).nocap;
  return (
    <AbsoluteFill style={{ background: "#cfe3f2" }}>
      {layersAt(f).map((l, i) => <ShotView key={i ? "over" : "base"} id={l.id} alpha={l.alpha} />)}
      {flash > 0 && <AbsoluteFill style={{ background: "#ffffff", opacity: flash }} />}
      {!nocap && <Title f={f} />}
      {!nocap && <Caption t={f / 30} />}
    </AbsoluteFill>
  );
};
