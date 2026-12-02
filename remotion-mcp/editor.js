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

export const FORMATS = {
  '9:16': { w: 1080, h: 1920 },
  '16:9': { w: 1920, h: 1080 },
  '1:1': { w: 1080, h: 1080 },
  '4:5': { w: 1080, h: 1350 },
};

export class EditError extends Error {}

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
export async function makeVideo({ scenes, format = '9:16', fade = true, music, musicVolume, voice, voiceVolume = 1, voiceStart = 0, out, work, onProgress = () => {}, signal }) {
  const { w: W, h: H } = FORMATS[format] || FORMATS['9:16'];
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
      v.push('format=yuv420p');
      const a = ['aresample=48000', 'aformat=channel_layouts=stereo', `apad`, `atrim=0:${seconds}`];
      if (f) a.push(`afade=t=in:st=0:d=${f}`, `afade=t=out:st=${(seconds - f).toFixed(3)}:d=${f}`);
      args.push(
        '-filter_complex', `[0:v]${v.join(',')}[v];[${hasAudio ? '0:a' : '1:a'}]${a.join(',')}[a]`,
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
