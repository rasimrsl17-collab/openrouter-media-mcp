# How to write a Remotion video here

A project is a small React app. You write the files under `src/`; the server bundles and renders them.
Installed packages (nothing else can be imported): `remotion`, `react`, `@remotion/transitions`,
`@remotion/google-fonts`, `@remotion/media-utils`, `@remotion/shapes`, `@remotion/captions`.

## Required files
- `src/index.ts` — already created: `registerRoot(RemotionRoot)` from `./Root`. Leave it.
- `src/Root.tsx` — exports `RemotionRoot`, which returns one or more `<Composition>`:
  ```tsx
  import {Composition} from 'remotion';
  import {Main} from './Main';
  export const RemotionRoot = () => (
    <Composition id="Main" component={Main} width={1080} height={1920} fps={30} durationInFrames={30 * 20} />
  );
  ```
- Your scenes, e.g. `src/Main.tsx`, `src/scenes/Intro.tsx`.

## Core rules
- Everything is driven by the frame: `const frame = useCurrentFrame(); const {fps, width, height} = useVideoConfig();`
  Never use `setTimeout`, `setInterval`, CSS transitions/animations, or `Date.now()` — they do not render.
- Animate with `interpolate(frame, [0, 20], [0, 1], {extrapolateLeft: 'clamp', extrapolateRight: 'clamp'})`
  and `spring({frame, fps, config: {damping: 200}})`. Easing: `Easing.bezier(...)` from `remotion`.
- Place scenes on the timeline with `<Sequence from={30} durationInFrames={90}>` (inside, frame starts at 0)
  or `<Series>` / `<Series.Sequence durationInFrames={90}>` for back-to-back scenes.
  Transitions: `TransitionSeries` with `fade()`, `slide()`, `wipe()` from `@remotion/transitions/*`.
- Layout with `<AbsoluteFill>`; style with inline `style={{...}}` (no CSS files, no Tailwind).
- Media from links (https URLs):
  - pictures: `<Img src="https://..." />` (never `<img>`)
  - video: `<OffthreadVideo src="https://..." />` (`startFrom`, `endAt` in frames, `muted`)
  - sound: `<Audio src="https://..." volume={0.5} />`; for fades pass `volume={(f) => interpolate(...)}`
  - Duration of an audio/video link: `get_media_info` tool, then compute `durationInFrames` from it.
- Fonts: load only what you use, or the page makes 100+ requests:
  `import {loadFont} from '@remotion/google-fonts/Inter';`
  `const {fontFamily} = loadFont('normal', {weights: ['400', '800'], subsets: ['latin']});`
  Azerbaijani/Turkish letters (ə ğ ı ş ç ö ü) need `subsets: ['latin', 'latin-ext']`.
- Text must fit the frame: set `maxWidth`, wrap lines, size text relative to `width`.
- Keep every component pure and deterministic. Random values: `random('seed-1')` from `remotion`.
- Composition size: 1080x1920 (9:16), 1920x1080 (16:9), 1080x1080 (1:1). fps 30.

## AI media (paid from the user's credit)
- `generate_image` (pictures), `generate_video` (short clips with real motion, async → `job_status`),
  `generate_speech` (voice-over), `generate_music` (background score). Each returns a link for your code.
- Use code (Remotion) for text, titles, shapes, charts, transitions and moving still pictures (zoom, pan).
  Use AI pictures for things that must look real; AI video only where real motion matters (max 3 clips).
- Start AI clips early (they take minutes) and write the code while they run.
- Get exact lengths of voice/music/clips with `get_media_info`, then set `durationInFrames` from them.
- `credit_status` shows the remaining credit. If a tool says credit is not enough, tell the user and stop.

## Render speed (the server has no GPU: every frame is drawn by the CPU)
- Avoid `filter: blur()`, `backdrop-filter` and large `box-shadow`/`text-shadow` on big or full-screen layers: each costs a lot per frame. For a soft background use a `radial-gradient` instead of blurring; for depth of field blur only small elements, or use a static blurred image.
- Do not redraw noise/grain each frame (canvas or SVG `feTurbulence`); use one static grain image with low opacity, moved with `transform`.
- Animate with `transform` and `opacity` only; do not animate `width`, `height`, `top`, `left`, `filter`.
- Keep the layer count low: hide elements outside their scene with `<Sequence>` instead of keeping them at opacity 0.
- `render_video` with `draft: true` renders at half size (a quarter of the pixels; the gain shows only on heavy scenes): use it only when the user asks for a quick look; the final answer is a `draft: false` video.

## Work order
1. Make the AI media you need (pictures, clips, voice, music) → `create_project` → 2. `write_files` (Root.tsx + scenes) → 3. `check_project`; fix every error it reports
→ 4. `render_still` on 2–3 frames and look at them; fix layout problems → 5. `render_video`
→ 6. `job_status` until done → give the user the video link.
