// One animated cartoon scene. Everything comes from the "spec" variable sent by the MCP server.
//
// Characters are paper puppets: the MCP server cuts each drawing into head, torso, left leg and
// right leg (with soft edges). Here the legs rotate from the hip, the head follows the body a little
// late (overlapping action), the body bobs, squashes and stretches, and the camera moves with
// parallax. Optional extra drawings: walking steps (swapped like a classic cartoon) and an
// open-mouth head (driven by lip sync).

import {Circle, Img, Node, makeScene2D} from '@revideo/2d';
import {createRef, tween, useScene} from '@revideo/core';

const W = 1080;
const H = 1920;
const CW = Math.round(W * 1.15); // the world is larger than the frame so the camera can move
const CH = Math.round(H * 1.15);
const GROUND = 0.84;
const FPS = 30;

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const easeOut = (t: number) => 1 - (1 - t) ** 3;
const easeIn = (t: number) => t * t * t;
const smooth = (t: number) => t * t * (3 - 2 * t);

interface CharSpec {
  motion: string;
  start: number;
  x: number; // foot point, world px
  w: number;
  h: number;
  hip: number; // px from the top of the drawing
  legTop: number; // where the leg pictures start (above the hip, hidden under the torso)
  legLW: number;
  legRW: number;
  legLX: number; // centre of each leg picture, relative to the centre of the drawing
  legRX: number;
  headBottom: number;
  torsoTop: number;
  torsoBottom: number;
  parts: {head: string; torso: string; legL: string; legR: string; talkHead?: string};
  steps: {file: string; w: number}[];
  mouth?: string; // per frame '1' = open
}
interface Spec {
  seconds: number;
  camera: string;
  impactAt: number[];
  base: string;
  bg: string;
  chars: CharSpec[];
}

interface Pose {
  x: number;
  lift: number;
  angle: number;
  sx: number;
  sy: number;
  visible: boolean;
  gait: number;
  legs: number;
  head: number;
  talking: boolean;
}

/** Where a character is (foot point), how it is turned and squashed, at its local time t. */
function pose(motion: string, t: number, dur: number, baseX: number, h: number): Pose {
  let x = baseX;
  let lift = 0;
  let angle = 0;
  let sx = 1;
  let sy = 1;
  let scale = 1;
  const visible = t >= 0;
  let gait = 0;
  let talking = false;
  const breathe = () => {
    sy *= 1 + 0.012 * Math.sin((2 * Math.PI * t) / 2.2);
    angle += 1.2 * Math.sin((2 * Math.PI * t) / 3.1);
  };
  const stride = (freq: number, bob: number, tilt: number) => {
    gait = freq;
    lift += Math.abs(Math.sin(Math.PI * freq * t)) * bob * h;
    angle += tilt * Math.sin(Math.PI * freq * t);
  };
  const off = 0.62 * CW;
  switch (motion) {
    case 'talk':
      talking = true;
      breathe();
      lift += Math.abs(Math.sin(2 * Math.PI * 2.4 * t)) * 0.008 * h;
      angle += 1.2 * Math.sin(2 * Math.PI * 1.2 * t);
      break;
    case 'walk_in_from_left':
    case 'walk_in_from_right': {
      const dir = motion.endsWith('left') ? -1 : 1;
      const T = Math.min(2.4, dur * 0.65);
      const p = clamp(t / T, 0, 1);
      x = baseX + dir * off * (1 - easeOut(p));
      if (p < 1) stride(2.2, 0.03, 2);
      else breathe();
      break;
    }
    case 'walk_out_to_left':
    case 'walk_out_to_right': {
      const dir = motion.endsWith('left') ? -1 : 1;
      const T = Math.min(2.6, dur * 0.8);
      const s = Math.max(0, dur - T - 0.2);
      const p = clamp((t - s) / T, 0, 1);
      x = baseX + dir * off * easeIn(p);
      if (p > 0) stride(2.2, 0.03, 2);
      else breathe();
      break;
    }
    case 'run_left_to_right':
    case 'run_right_to_left': {
      const dir = motion === 'run_left_to_right' ? 1 : -1;
      const p = clamp(t / dur, 0, 1);
      x = CW / 2 + dir * (p - 0.5) * (CW + 0.9 * h);
      stride(3.6, 0.06, 2);
      angle += dir * 8;
      break;
    }
    case 'fly_left_to_right':
    case 'fly_right_to_left': {
      const dir = motion === 'fly_left_to_right' ? 1 : -1;
      const p = clamp(t / dur, 0, 1);
      x = CW / 2 + dir * (p - 0.5) * (CW + 0.9 * h);
      lift += 0.3 * CH + 0.03 * CH * Math.sin(2 * Math.PI * 0.8 * t);
      angle += dir * 6 + 3 * Math.sin(2 * Math.PI * 0.8 * t);
      break;
    }
    case 'jump': {
      const t0 = 0.35;
      const T = 0.75;
      if (t > t0 - 0.15 && t < t0) sy *= 0.9; // anticipation: crouch
      const p = (t - t0) / T;
      if (p >= 0 && p <= 1) {
        lift += 4 * p * (1 - p) * 0.3 * h;
        sy *= 1.06; // stretch in the air
      } else if (p > 1 && p < 1.25) sy *= 0.93; // landing squash
      else breathe();
      break;
    }
    case 'fall': {
      const p = clamp((t - 0.4) / 0.38, 0, 1);
      if (p === 0) breathe();
      angle += 86 * easeIn(p);
      break;
    }
    case 'tremble':
      x += 0.007 * CW * Math.sin(2 * Math.PI * 11 * t);
      angle += 1.5 * Math.sin(2 * Math.PI * 9 * t);
      break;
    case 'pop_in': {
      const p = clamp(t / 0.38, 0, 1);
      scale = p < 1 ? Math.max(0.01, easeOut(p) * (1 + 0.12 * Math.sin(Math.PI * p))) : 1;
      if (p >= 1) breathe();
      break;
    }
    case 'float':
      lift += 0.05 * h + 0.03 * h * Math.sin((2 * Math.PI * t) / 2);
      angle += 2.5 * Math.sin((2 * Math.PI * t) / 2.6);
      break;
    default:
      breathe();
  }
  const legs = gait ? Math.sin(Math.PI * gait * t) : 0;
  let head = 0;
  if (gait) head = Math.sin(Math.PI * gait * t - 0.9);
  else if (talking) head = 0.7 * Math.sin(2 * Math.PI * 1.7 * t) * Math.sin(2 * Math.PI * 0.45 * t);
  else head = 0.25 * Math.sin((2 * Math.PI * t) / 2.6);
  return {x, lift, angle, sx: sx * scale, sy: sy * scale, visible, gait, legs, head, talking};
}

/** Camera: zoom and view centre in world px. */
function camera(kind: string, t: number, dur: number, shakes: number[]) {
  const p = smooth(clamp(t / dur, 0, 1));
  let zoom = 1;
  let cx = CW / 2;
  let cy = CH / 2;
  const room = (CW - W) / 2 - 4;
  if (kind === 'push_in') zoom = 1 + 0.12 * p;
  else if (kind === 'pull_out') zoom = 1.12 - 0.12 * p;
  else if (kind === 'pan_left') cx = CW / 2 + room * (1 - 2 * p);
  else if (kind === 'pan_right') cx = CW / 2 - room * (1 - 2 * p);
  else zoom = 1 + 0.035 * p;
  const vw = W / zoom;
  const vh = H / zoom;
  if (zoom > 1) cy = CH / 2 - (CH - vh) * 0.08;
  for (const s of shakes) {
    const f = Math.round((t - s) * FPS);
    if (f >= 0 && f < 7) {
      const amp = 22 * (1 - f / 7);
      cx += (f % 2 ? -1 : 1) * amp;
      cy += (f % 2 ? 1 : -1) * amp * 0.6;
    }
  }
  cx = clamp(cx, vw / 2, CW - vw / 2);
  cy = clamp(cy, vh / 2, CH - vh / 2);
  return {zoom, cx, cy};
}

export default makeScene2D('scene', function* (view) {
  const spec = useScene().variables.get('spec', null as unknown as Spec)() as Spec;
  const src = (f: string) => spec.base + f;
  const groundY = GROUND * CH;
  // world coordinates: (0,0) is the top-left of the CW x CH world
  const wx = (x: number) => x - CW / 2;
  const wy = (y: number) => y - CH / 2;

  const world = createRef<Node>();
  view.add(
    <Node ref={world}>
      <Img src={src(spec.bg)} width={CW} height={CH} />
    </Node>,
  );

  const cast = spec.chars.map((c) => {
    const r = {
      shadow: createRef<Circle>(),
      body: createRef<Node>(),
      rig: createRef<Node>(),
      legL: createRef<Img>(),
      legR: createRef<Img>(),
      torso: createRef<Img>(),
      head: createRef<Img>(),
      talkHead: createRef<Img>(),
      steps: c.steps.map(() => createRef<Img>()),
    };
    const legH = c.h - c.legTop;
    // rotate around the hip, not the top of the leg picture
    const legPivot = -1 + (2 * (c.hip - c.legTop)) / legH;
    world().add(
      <Circle ref={r.shadow} width={c.w * 0.85} height={c.w * 0.12} fill={'rgba(0,0,0,0.28)'} />,
    );
    world().add(
      <Node ref={r.body}>
        <Node ref={r.rig}>
          <Img ref={r.legR} src={src(c.parts.legR)} width={c.legRW} height={legH} offset={[0, legPivot]} x={c.legRX} y={-(c.h - c.hip)} />
          <Img ref={r.legL} src={src(c.parts.legL)} width={c.legLW} height={legH} offset={[0, legPivot]} x={c.legLX} y={-(c.h - c.hip)} />
          <Img
            ref={r.torso}
            src={src(c.parts.torso)}
            width={c.w}
            height={c.torsoBottom - c.torsoTop}
            offset={[0, 1]}
            y={-(c.h - c.torsoBottom)}
          />
          <Img ref={r.head} src={src(c.parts.head)} width={c.w} height={c.headBottom} offset={[0, 1]} y={-(c.h - c.headBottom)} />
          {c.parts.talkHead ? (
            <Img
              ref={r.talkHead}
              src={src(c.parts.talkHead)}
              width={c.w}
              height={c.headBottom}
              offset={[0, 1]}
              y={-(c.h - c.headBottom)}
              opacity={0}
            />
          ) : null}
        </Node>
        {c.steps.map((s, i) => (
          <Img ref={r.steps[i]} src={src(s.file)} width={s.w} height={c.h} offset={[0, 1]} opacity={0} />
        ))}
      </Node>,
    );
    return {c, r};
  });

  const update = (t: number) => {
    const cam = camera(spec.camera, t, spec.seconds, spec.impactAt);
    world().scale(cam.zoom);
    world().position([-(cam.cx - CW / 2) * cam.zoom, -(cam.cy - CH / 2) * cam.zoom]);
    // parallax: characters are closer than the background, so they slide a bit more
    const par = -(cam.cx - CW / 2) * 0.3;
    const frame = Math.round(t * FPS);

    for (const {c, r} of cast) {
      const lt = t - (c.start || 0);
      const ps = pose(c.motion, lt, spec.seconds - (c.start || 0), c.x, c.h);
      const fade = clamp(lt / 0.12, 0, 1);
      r.body().opacity(ps.visible ? fade : 0);
      r.shadow().opacity(ps.visible ? fade * clamp(1 - ps.lift / (0.6 * c.h), 0.25, 1) : 0);

      const footX = wx(ps.x + par);
      r.shadow().position([footX, wy(groundY) + c.w * 0.02]);
      r.shadow().scale(clamp(1 - ps.lift / (1.2 * c.h), 0.4, 1));
      r.body().position([footX, wy(groundY - ps.lift)]);
      r.body().rotation(ps.angle);
      r.body().scale([ps.sx, ps.sy]);

      // walking with step drawings: swap whole drawings like a classic cartoon
      let step = -1;
      if (ps.gait && c.steps.length) {
        const i = Math.floor(lt * ps.gait * 2) % (c.steps.length + 1);
        step = i - 1;
      }
      r.rig().opacity(step < 0 ? 1 : 0);
      r.steps.forEach((s, i) => s().opacity(i === step ? 1 : 0));

      // legs swing from the hip (only without step drawings)
      const legAmp = ps.gait && !c.steps.length ? (ps.gait > 3 ? 34 : 24) : 0;
      r.legL().rotation(legAmp * ps.legs);
      r.legR().rotation(-legAmp * ps.legs);
      // the torso leans into the stride, the head follows late
      r.torso().rotation(ps.gait ? 2.5 * ps.legs : 0);
      const headRot = ps.head * (ps.gait ? 4 : 3);
      r.head().rotation(headRot);

      // lip sync: open-mouth head on the spoken syllables
      if (c.parts.talkHead) {
        const open = ps.talking && (c.mouth ? c.mouth[frame] === '1' : Math.floor(lt * 7) % 2 === 1);
        r.talkHead().rotation(headRot);
        r.talkHead().opacity(open ? 1 : 0);
        r.head().opacity(open ? 0 : 1);
      }
    }
  };

  update(0);
  yield* tween(spec.seconds, (p) => update(p * spec.seconds));
});
