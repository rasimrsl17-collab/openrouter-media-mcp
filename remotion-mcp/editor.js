// Video editing with FFmpeg (no browser): scenes from the user's own pictures / AI clips / plain colours, text on
// screen, fade to black between scenes, background music looped to the full length, voice-over.
// Three steps, each a plain ffmpeg run:
//   1. every scene -> a small mp4 with the same size, frame rate and audio format
//   2. join them without re-encoding (concat demuxer, -c copy)
//   3. lay the music and the voice over it (video copied, only audio encoded)

import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const FFMPEG = process.env.FFMPEG_BIN || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_BIN || 'ffprobe';
const FONT = process.env.EDIT_FONT || '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
const FPS = 30;

/** Output size: FORMATS is 1080p; '720p' (the default) is 2/3 of it — about 1.8x faster to render. */
export function frameSize(format = '9:16', quality = '720p') {
  const f = FORMATS[format] || FORMATS['9:16'];
  if (quality === '1080p') return { w: f.w, h: f.h };
  const even = (x) => Math.round(x / 2) * 2;
  return { w: even((f.w * 2) / 3), h: even((f.h * 2) / 3) };
}
export const FORMATS = {
  '9:16': { w: 1080, h: 1920 },
  '16:9': { w: 1920, h: 1080 },
  '1:1': { w: 1080, h: 1080 },
  '4:5': { w: 1080, h: 1350 },
};

export class EditError extends Error {}

// sound effects in ./sfx (CC0 / made with ffmpeg): played at the start of a scene (riser: ends with the scene)
const SFX_DIR = process.env.SFX_DIR || path.join(path.dirname(new URL(import.meta.url).pathname), 'sfx');
/** name -> file: "whoosh" (sfx/whoosh.ogg) and "ui/click1" (sfx/ui/click1.ogg) — every .ogg found at start. */
export const SFX_FILES = (() => {
  const out = {};
  try {
    for (const e of fs.readdirSync(SFX_DIR, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.ogg')) out[e.name.slice(0, -4)] = path.join(SFX_DIR, e.name);
      else if (e.isDirectory())
        for (const f of fs.readdirSync(path.join(SFX_DIR, e.name)).sort())
          if (f.endsWith('.ogg')) out[`${e.name}/${f.slice(0, -4)}`] = path.join(SFX_DIR, e.name, f);
    }
  } catch {}
  return out;
})();
export const SFX = Object.keys(SFX_FILES);

/** Duration (s), size and audio presence of a local media file. */
export async function probe(file) {
  const { stdout } = await promisify(execFile)(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', file], {
    timeout: 60_000,
    maxBuffer: 1 << 20,
  });
  const j = JSON.parse(stdout);
  const v = (j.streams || []).find((s) => s.codec_type === 'video');
  return {
    seconds: j.format?.duration ? Number(Number(j.format.duration).toFixed(3)) : null,
    has_audio: (j.streams || []).some((s) => s.codec_type === 'audio'),
    width: v?.width ?? null,
    height: v?.height ?? null,
  };
}

function ff(args, { signal, timeoutMs = 30 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    const kill = () => p.kill('SIGKILL');
    const t = setTimeout(kill, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    p.on('error', (e) => reject(new EditError(`ffmpeg could not start: ${e.message}`)));
    p.on('close', (code) => {
      clearTimeout(t);
      signal?.removeEventListener('abort', kill);
      if (code === 0) resolve();
      else reject(new EditError(signal?.aborted ? 'cancelled' : `ffmpeg failed: ${err.trim().split('\n').slice(-3).join(' ') || `exit ${code}`}`));
    });
  });
}

/** rename, or copy + delete when the two paths are on different disks (EXDEV: temp dir vs data volume). */
function moveFile(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to);
    fs.rmSync(from, { force: true });
  }
}

const isImage = (f) => /\.(png|jpe?g|webp)$/i.test(f);
const isVideo = (f) => /\.(mp4|mov|webm)$/i.test(f);

// ---------------------------------------------------------------- word-by-word captions (ASS subtitles, libass)

const FONT_DIR = path.dirname(FONT);
const assTime = (sec) => {
  const cs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
const assText = (s) => String(s).replace(/[\\{}]/g, '').replace(/\r?\n/g, '\\N').trim();
const YELLOW = '&H0000E5FF&'; // ASS colours are &HBBGGRR&
const WHITE = '&H00FFFFFF&';

/** Words -> short on-screen groups (at most 3 words / 1.2 s, a new group after punctuation). */
export function chunkWords(words) {
  const chunks = [];
  let cur = [];
  for (const w of words) {
    const text = String(w.word ?? '').trim();
    if (!text || !(w.end >= w.start)) continue;
    cur.push({ text, start: w.start, end: Math.max(w.end, w.start + 0.05) });
    if (cur.length >= 3 || cur[cur.length - 1].end - cur[0].start >= 1.2 || /[.!?,;:…]$/.test(text)) {
      chunks.push(cur);
      cur = [];
    }
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

/** ASS file: word groups with the spoken word in yellow; optional title box at the top for the whole time. */
export function buildAss({ W, H, words = [], title, duration }) {
  const k = Math.min(W, H) / 1080;
  const fs1 = Math.round(84 * k);
  const head = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Word,DejaVu Sans,${fs1},&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,${Math.round(7 * k)},${Math.round(3 * k)},2,${Math.round(70 * k)},${Math.round(70 * k)},${Math.round(H * 0.27)},1`,
    `Style: Title,DejaVu Sans,${Math.round(66 * k)},&H00FFFFFF,&H00FFFFFF,&H00000000,&HA0000000,-1,0,0,0,100,100,0,0,3,${Math.round(16 * k)},0,8,${Math.round(70 * k)},${Math.round(70 * k)},${Math.round(H * 0.08)},1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const lines = [];
  if (title && title.trim()) lines.push(`Dialogue: 1,${assTime(0)},${assTime(duration)},Title,,0,0,0,,${assText(title)}`);
  for (const chunk of chunkWords(words)) {
    const end = chunk[chunk.length - 1].end + 0.15;
    chunk.forEach((w, i) => {
      const to = i < chunk.length - 1 ? chunk[i + 1].start : end;
      if (to <= w.start) return;
      const text = chunk.map((x, j) => (j === i ? `{\\c${YELLOW}}${assText(x.text)}{\\c${WHITE}}` : assText(x.text))).join(' ');
      lines.push(`Dialogue: 0,${assTime(w.start)},${assTime(Math.min(to, duration))},Word,,0,0,0,,${text}`);
    });
  }
  return head.concat(lines).join('\n') + '\n';
}
const subtitleFilter = (file) => `subtitles=filename='${file}':fontsdir='${FONT_DIR}'`;

/** Breaks text into lines that fit the width (drawtext does not wrap). */
function wrap(text, maxChars) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line && (line + ' ' + word).length > maxChars) {
        out.push(line);
        line = word;
      } else line = line ? `${line} ${word}` : word;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * scenes: [{ file?, color?, seconds, start, text, text_position, zoom, keep_audio }] (files already checked to be
 * the user's own). Returns the output file. onProgress(0..100).
 */
export async function makeVideo({ scenes, format = '9:16', quality = '720p', fade = true, music, musicVolume, voice, voiceVolume = 1, voiceStart = 0, words, out, work, onProgress = () => {}, signal }) {
  const { w: W, h: H } = frameSize(format, quality);
  fs.mkdirSync(work, { recursive: true });
  const fontSize = Math.round(Math.min(W, H) / 16);
  const maxChars = Math.max(10, Math.floor((W * 0.86) / (fontSize * 0.58)));
  const parts = [];
  let total = 0;
  try {
    for (let i = 0; i < scenes.length; i++) {
      const s = scenes[i];
      const seconds = s.seconds;
      const part = path.join(work, `s${String(i).padStart(4, '0')}.mp4`);
      const args = [];
      let hasAudio = false;
      if (s.file && isImage(s.file)) {
        args.push('-loop', '1', '-framerate', String(FPS), '-t', String(seconds), '-i', s.file);
      } else if (s.file && isVideo(s.file)) {
        args.push('-ss', String(s.start || 0), '-t', String(seconds), '-i', s.file);
        hasAudio = s.keep_audio !== false && s.info?.has_audio;
      } else {
        args.push('-f', 'lavfi', '-t', String(seconds), '-i', `color=c=${(s.color || '#000000').replace('#', '0x')}:s=${W}x${H}:r=${FPS}`);
      }
      if (!hasAudio) args.push('-f', 'lavfi', '-t', String(seconds), '-i', 'anullsrc=r=48000:cl=stereo');
      let sfxIdx = -1;
      if (s.sfx && SFX_FILES[s.sfx]) {
        sfxIdx = hasAudio ? 1 : 2;
        args.push('-i', SFX_FILES[s.sfx]);
      }

      const v = [];
      if (s.file) {
        // fill the frame (crop what is outside); pictures get a slow zoom unless zoom: false
        const zoom = isImage(s.file) && s.zoom !== false;
        const k = zoom ? 1.12 : 1;
        v.push(`scale=${Math.round(W * k)}:${Math.round(H * k)}:force_original_aspect_ratio=increase`);
        v.push(zoom ? `crop=${W}:${H}:x='(iw-${W})*t/${seconds}':y='(ih-${H})/2'` : `crop=${W}:${H}`);
      }
      v.push(`fps=${FPS}`, 'setsar=1');
      if (s.text) {
        const tf = path.join(work, `t${i}.txt`);
        fs.writeFileSync(tf, wrap(s.text, maxChars));
        const y = { top: `h*0.08`, center: `(h-text_h)/2`, bottom: `h*0.80-text_h` }[s.text_position || 'bottom'];
        v.push(
          `drawtext=fontfile='${FONT}':textfile='${tf}':expansion=none:fontsize=${fontSize}:fontcolor=white:line_spacing=${Math.round(fontSize * 0.25)}` +
            `:box=1:boxcolor=black@0.45:boxborderw=${Math.round(fontSize * 0.35)}:x=(w-text_w)/2:y=${y}`,
        );
      }
      const f = fade ? Math.min(0.4, seconds / 4) : 0;
      if (f) v.push(`fade=t=in:st=0:d=${f}`, `fade=t=out:st=${(seconds - f).toFixed(3)}:d=${f}`);
      if (words?.length) {
        // captions of the voice-over words spoken during this scene (times relative to the scene)
        const mine = words
          .filter((w) => w.start + voiceStart >= total && w.start + voiceStart < total + seconds)
          .map((w) => ({ word: w.word, start: w.start + voiceStart - total, end: Math.min(seconds, w.end + voiceStart - total) }));
        if (mine.length) {
          const af = path.join(work, `c${i}.ass`);
          fs.writeFileSync(af, buildAss({ W, H, words: mine, duration: seconds }));
          v.push(subtitleFilter(af));
        }
      }
      v.push('format=yuv420p');
      const a = ['aresample=48000', 'aformat=channel_layouts=stereo', `apad`, `atrim=0:${seconds}`];
      if (f) a.push(`afade=t=in:st=0:d=${f}`, `afade=t=out:st=${(seconds - f).toFixed(3)}:d=${f}`);
      let ag = `[${hasAudio ? '0:a' : '1:a'}]${a.join(',')}[a]`;
      if (sfxIdx >= 0) {
        const at = s.sfx === 'riser' ? Math.max(0, seconds - 2) : 0;
        const ms = Math.round(at * 1000);
        ag = `[${hasAudio ? '0:a' : '1:a'}]${a.join(',')}[a0];[${sfxIdx}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${ms}|${ms},volume=0.9[sx];` +
          `[a0][sx]amix=inputs=2:normalize=0:duration=first[a]`;
      }
      args.push(
        '-filter_complex', `[0:v]${v.join(',')}[v];${ag}`,
        '-map', '[v]', '-map', '[a]', '-t', String(seconds), '-r', String(FPS),
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
        part,
      );
      await ff(args, { signal });
      parts.push(part);
      total += seconds;
      onProgress(Math.round(((i + 1) / scenes.length) * 85));
    }

    // 2. join (same codec settings in every part: no re-encode)
    const list = path.join(work, 'list.txt');
    fs.writeFileSync(list, parts.map((p) => `file '${p}'`).join('\n'));
    const joined = path.join(work, 'joined.mp4');
    await ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined], { signal });
    onProgress(90);

    // 3. music (looped to the full length, fading out) and voice over the scene sound
    if (!music && !voice) moveFile(joined, out);
    else {
      const args = ['-i', joined];
      const mix = ['[0:a]volume=1[a0]'];
      const ins = ['[a0]'];
      let n = 1;
      if (music) {
        args.push('-stream_loop', '-1', '-i', music);
        const mv = musicVolume ?? (voice ? 0.25 : 0.8);
        const fo = Math.min(2, total / 4);
        mix.push(`[${n}:a]aresample=48000,atrim=0:${total},volume=${mv},afade=t=out:st=${(total - fo).toFixed(3)}:d=${fo}[m]`);
        ins.push('[m]');
        n++;
      }
      if (voice) {
        args.push('-i', voice);
        const ms = Math.round(voiceStart * 1000);
        mix.push(`[${n}:a]aresample=48000,adelay=${ms}|${ms},volume=${voiceVolume}[vo]`);
        ins.push('[vo]');
        n++;
      }
      mix.push(`${ins.join('')}amix=inputs=${ins.length}:normalize=0:duration=first,alimiter=limit=0.95[aout]`);
      args.push('-filter_complex', mix.join(';'), '-map', '0:v', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', String(total), '-movflags', '+faststart', out);
      await ff(args, { signal });
    }
    onProgress(100);
    return { file: out, seconds: +total.toFixed(2), width: W, height: H };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/**
 * One short clip from a long video: [start, end] cut, made to fit `format` (framing 'center' = crop the middle,
 * 'fit' = whole picture over a blurred copy), word-by-word captions from the transcript words (times of the
 * long video), an optional title box at the top and optional background music under the original sound.
 */
export async function cutClip({ source, start, end, format = '9:16', quality = '720p', framing = 'center', words = [], title, music, musicVolume = 0.12, out, work, signal }) {
  const { w: W, h: H } = frameSize(format, quality);
  const dur = +(end - start).toFixed(2);
  fs.mkdirSync(work, { recursive: true });
  try {
    const info = await probe(source);
    const args = ['-ss', start.toFixed(2), '-t', dur.toFixed(2), '-i', source];
    if (music) args.push('-stream_loop', '-1', '-i', music);
    let g =
      framing === 'fit'
        ? `[0:v]split=2[bg][fg];[bg]scale=${Math.round(W / 8)}:${Math.round(H / 8)}:force_original_aspect_ratio=increase,crop=${Math.round(W / 8)}:${Math.round(H / 8)},boxblur=6:2,` +
          `eq=brightness=-0.08,scale=${W}:${H}[bgb];[fg]scale=${W}:${H}:force_original_aspect_ratio=decrease[fgs];[bgb][fgs]overlay=(W-w)/2:(H-h)/2`
        : `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
    g += `,setsar=1,fps=${FPS}`;
    const mine = words
      .filter((w) => w.start >= start - 0.05 && w.end <= end + 0.05)
      .map((w) => ({ word: w.word, start: Math.max(0, w.start - start), end: Math.min(dur, w.end - start) }));
    if (mine.length || title) {
      const af = path.join(work, 'captions.ass');
      fs.writeFileSync(af, buildAss({ W, H, words: mine, title, duration: dur }));
      g += `,${subtitleFilter(af)}`;
    }
    g += ',format=yuv420p[v]';
    const fo = Math.min(1, dur / 6);
    const src = info.has_audio ? '[0:a]aresample=48000,aformat=channel_layouts=stereo' : null;
    if (music) {
      g += `;[1:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${dur},volume=${musicVolume}[m]`;
      g += src ? `;${src}[s];[s][m]amix=inputs=2:normalize=0:duration=first` : `;[m]anull`;
    } else g += src ? `;${src}` : `;anullsrc=r=48000:cl=stereo,atrim=0:${dur}`;
    g += `,afade=t=out:st=${(dur - fo).toFixed(2)}:d=${fo.toFixed(2)},alimiter=limit=0.95[a]`;
    const tmp = path.join(work, 'clip.mp4');
    args.push('-filter_complex', g, '-map', '[v]', '-map', '[a]', '-t', String(dur), '-r', String(FPS),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-movflags', '+faststart', tmp);
    await ff(args, { signal });
    moveFile(tmp, out);
    return { file: out, seconds: dur, width: W, height: H };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/**
 * YouTube thumbnail: 1280x720 JPEG (under 2 MB) from a picture or a video frame, with big outlined text.
 * position: where the text goes; color: text colour (#rrggbb).
 */
export async function makeThumbnail({ file, at = 1, text, position = 'left', color = '#FFE600', out, work, signal }) {
  const W = 1280;
  const H = 720;
  fs.mkdirSync(work, { recursive: true });
  try {
    const args = isVideo(file) ? ['-ss', String(at), '-i', file] : ['-i', file];
    const src = await probe(file).catch(() => ({}));
    let base;
    if (src.width && src.height && src.width / src.height < 1.2) {
      // a vertical/square picture would be cut to a blurry strip: whole picture on the side, blurred copy behind
      const fx = { left: 'main_w-overlay_w-40', right: '40', center: '(main_w-overlay_w)/2', bottom: '(main_w-overlay_w)/2' }[position];
      base = `[0:v]split=2[a][b];[a]scale=${W / 8}:${H / 8}:force_original_aspect_ratio=increase,crop=${W / 8}:${H / 8},boxblur=4:2,eq=brightness=-0.12,scale=${W}:${H}[bg];` +
        `[b]scale=-2:${H}[fg];[bg][fg]overlay=x=${fx}:y=0,setsar=1`;
    } else base = `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1`;
    const v = [];
    if (text) {
      const size = text.length <= 18 ? 118 : text.length <= 34 ? 96 : 78;
      const lines = wrap(text, position === 'center' ? 16 : 12);
      const tf = path.join(work, 't.txt');
      fs.writeFileSync(tf, lines);
      // darker side behind the text so it reads on any picture
      const shade = { left: `drawbox=x=0:y=0:w=${W * 0.62}:h=${H}:color=black@0.45:t=fill`, right: `drawbox=x=${W * 0.38}:y=0:w=${W * 0.62}:h=${H}:color=black@0.45:t=fill`,
        center: `drawbox=x=0:y=${H * 0.25}:w=${W}:h=${H * 0.5}:color=black@0.45:t=fill`, bottom: `drawbox=x=0:y=${H * 0.55}:w=${W}:h=${H * 0.45}:color=black@0.5:t=fill` }[position];
      const x = { left: 'w*0.05', right: 'w*0.95-text_w', center: '(w-text_w)/2', bottom: '(w-text_w)/2' }[position];
      const y = { left: '(h-text_h)/2', right: '(h-text_h)/2', center: '(h-text_h)/2', bottom: 'h*0.92-text_h' }[position];
      v.push(shade, `drawtext=fontfile='${FONT}':textfile='${tf}':expansion=none:fontsize=${size}:fontcolor=${color.replace('#', '0x')}:borderw=${Math.round(size / 12)}:bordercolor=black:line_spacing=${Math.round(size * 0.12)}:x=${x}:y=${y}`);
    }
    for (const q of [2, 4, 7]) {
      await ff([...args, '-frames:v', '1', '-filter_complex', [base, ...v].join(',') + '[o]', '-map', '[o]', '-q:v', String(q), out], { signal });
      if (fs.statSync(out).size < 2_000_000) break;
    }
    return { file: out, width: W, height: H };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** Repeats a piece of music up to `seconds` with a soft crossfade at each join, fading out at the end. */
export async function extendAudio({ file, seconds, out, crossfade = 2, signal }) {
  const info = await probe(file);
  if (!info.seconds || !info.has_audio) throw new EditError('That file has no sound.');
  const len = info.seconds;
  const copies = Math.min(200, Math.ceil((seconds - crossfade) / Math.max(1, len - crossfade)) + 1);
  if (copies <= 1) {
    await ff(['-i', file, '-af', `atrim=0:${seconds},afade=t=out:st=${Math.max(0, seconds - 3)}:d=3`, '-c:a', 'libmp3lame', '-b:a', '192k', out], { signal });
    return { file: out, seconds };
  }
  const cf = Math.min(crossfade, len / 3);
  const args = [];
  for (let i = 0; i < copies; i++) args.push('-i', file);
  let chain = '';
  let last = '[0:a]';
  for (let i = 1; i < copies; i++) {
    const o = i === copies - 1 ? '[j]' : `[x${i}]`;
    chain += `${last}[${i}:a]acrossfade=d=${cf}:c1=tri:c2=tri${o};`;
    last = o;
  }
  chain += `[j]atrim=0:${seconds},afade=t=out:st=${Math.max(0, seconds - 3)}:d=3[a]`;
  await ff([...args, '-filter_complex', chain, '-map', '[a]', '-c:a', 'libmp3lame', '-b:a', '192k', out], { signal });
  return { file: out, seconds };
}
