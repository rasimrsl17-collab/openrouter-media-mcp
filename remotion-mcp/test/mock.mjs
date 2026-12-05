// Fake OpenRouter (:4777) and LiteLLM (:4778) for tests. Real png/mp3/mp4 bytes made with ffmpeg.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import express from 'express';

const A = '/tmp/rm-mock';
fs.mkdirSync(A, { recursive: true });
const make = (f, args) => fs.existsSync(`${A}/${f}`) || execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args, `${A}/${f}`]);
make('img.png', ['-f', 'lavfi', '-i', 'gradients=s=720x1280:c0=0x204060:c1=0xd0a070:duration=1', '-frames:v', '1']);
make('tone.mp3', ['-f', 'lavfi', '-i', 'sine=f=330:d=3', '-ac', '2']);
make('clip.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=720x1280:d=4:r=30', '-pix_fmt', 'yuv420p']);
const IMG = fs.readFileSync(`${A}/img.png`).toString('base64');
const MP3 = fs.readFileSync(`${A}/tone.mp3`);
const MP4 = fs.readFileSync(`${A}/clip.mp4`);

export const seen = [];
export const frames = []; // complete first-frame data URLs sent with videos
// ---- OpenRouter
const or = express();
or.use(express.json({ limit: '20mb' }));
or.use((req, res, next) => (req.get('authorization') === 'Bearer or-key' ? next() : res.status(401).json({ error: { message: 'bad key' } })));
or.post('/images', (req, res) => {
  seen.push({ api: 'or', path: '/images', body: req.body });
  if (req.body.prompt.includes('BROKEN')) return res.json({ data: [{ b64_json: Buffer.from('<html>error</html>').toString('base64') }], usage: { cost: 0.03 } });
  res.json({ data: [{ b64_json: IMG, media_type: 'image/png' }], usage: { cost: 0.03 } });
});
// speech-to-text like OpenRouter: base64 mp3 in, verbose_json out with word + segment times (one word per 0.5 s)
or.post('/audio/transcriptions', (req, res) => {
  const b = req.body;
  seen.push({ api: 'or', path: '/audio/transcriptions', body: { model: b.model, format: b.input_audio?.format, language: b.language, granularities: b.timestamp_granularities } });
  if (b.input_audio?.format !== 'mp3' || !b.input_audio?.data) return res.status(400).json({ error: { message: 'input_audio required' } });
  const f = `${A}/stt-${Date.now()}-${Math.random()}.mp3`;
  fs.writeFileSync(f, Buffer.from(b.input_audio.data, 'base64'));
  const secs = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());
  fs.rmSync(f);
  const words = [];
  for (let s = 0.2, i = 0; s + 0.4 <= secs; s += 0.5, i++) words.push({ word: i % 4 === 3 ? `söz${i}.` : `söz${i}`, start: +s.toFixed(2), end: +(s + 0.4).toFixed(2) });
  const segments = [];
  for (let i = 0; i < words.length; i += 4) segments.push({ start: words[i].start, end: words[Math.min(i + 3, words.length - 1)].end, text: words.slice(i, i + 4).map((w) => w.word).join(' ') });
  res.json({ text: words.map((w) => w.word).join(' '), language: b.language || 'az', duration: secs, words, segments, usage: { cost: +(secs * 0.000008).toFixed(8), seconds: secs } });
});
const videos = new Map();
or.get('/videos/models', (_q, res) => res.json({ data: [{ id: 'google/veo-3.1-lite', supported_durations: [4, 6, 8], supported_resolutions: ['720p'], supported_frame_images: ['first_frame'] }] }));
or.post('/videos', (req, res) => {
  seen.push({ api: 'or', path: '/videos', body: { ...req.body, frame_images: req.body.frame_images?.map((f) => ({ ...f, image_url: { url: f.image_url.url.slice(0, 30) } })) } });
  if (req.body.frame_images) frames.push(req.body.frame_images[0].image_url.url);
  const id = 'vid' + videos.size;
  videos.set(id, Date.now());
  res.json({ id, status: 'pending' });
});
or.get('/videos/:id', (req, res) => res.json(Date.now() - videos.get(req.params.id) > 6000 ? { id: req.params.id, status: 'completed', usage: { cost: 0.4 } } : { id: req.params.id, status: 'in_progress' }));
or.get('/videos/:id/content', (_q, res) => res.type('video/mp4').send(MP4));
or.post('/chat/completions', (req, res) => {
  seen.push({ api: 'or', path: '/chat/completions', body: req.body });
  res.type('text/event-stream');
  if (req.body.messages[0].content.includes('NEVER_AUDIO')) return res.end(`data: ${JSON.stringify({ error: { message: 'Provider returned error: 500 INTERNAL' } })}\n\n`);
  const b64 = MP3.toString('base64');
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { audio: { data: b64 } } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [], usage: { cost: 0.05 } })}\n\n`);
  res.end('data: [DONE]\n\n');
});
or.get('/models', (_q, res) => res.json({ data: [{ id: 'google/gemini-3.8-flash-tts', supported_voices: ['Kore', 'Puck'] }] }));
or.get('/generation', (req, res) => (req.query.id === 'gen-tts-1' ? res.json({ data: { id: 'gen-tts-1', total_cost: 0.0021 } }) : res.status(404).json({ error: 'no' })));
or.post('/audio/speech', (req, res) => {
  seen.push({ api: 'or', path: '/audio/speech', body: req.body });
  if (req.body.model.startsWith('google/gemini') && req.body.response_format === 'mp3')
    return res.status(400).json({ error: { message: 'response_format "mp3" is not supported by this provider. Supported: pcm, wav.' } });
  if (!req.body.voice) return res.status(400).json({ error: { message: 'voice is required for this model' } });
  // like the real Gemini TTS: an unknown voice only gives a generic message
  if (req.body.model.startsWith('google/gemini') && !['Kore', 'Puck'].includes(req.body.voice))
    return res.status(400).json({ error: { message: 'Request contains an invalid argument.' } });
  if (req.body.input.length > 1500) return res.status(400).json({ error: { message: 'Request contains an invalid argument.' } });
  res.set('x-generation-id', 'gen-tts-1').type('audio/mpeg').send(MP3);
});

// ---- LiteLLM
export const customers = new Map(); // id -> { spend, max_budget } or { spend, budget_id } (a shared budget row)
export const budgets = new Map(); // budget_id -> { max_budget, budget_duration }
export const updates = [];
const ll = express();
ll.use(express.json({ limit: '20mb' }));
const admin = (req, res, next) => (req.get('authorization') === 'Bearer admin-key' ? next() : res.status(401).json({ error: 'no' }));
const mediaKey = (req, res, next) => (req.get('authorization') === 'Bearer media-key' ? next() : res.status(401).json({ error: { message: 'bad media key' } }));
// like LiteLLM: a customer's max_budget lives in a budget row, which several customers may share
const row = (c) => (c.budget_id ? { budget_id: c.budget_id, ...budgets.get(c.budget_id) } : { budget_id: null, max_budget: c.max_budget });
export const maxOf = (id) => row(customers.get(id)).max_budget;
const info = (id, c) => ({ user_id: id, spend: c.spend, blocked: false, models: c.models || [], budget_id: c.budget_id || null, litellm_budget_table: row(c) });
ll.get('/customer/info', admin, (req, res) => {
  const c = customers.get(req.query.end_user_id);
  if (!c) return res.status(400).json({ error: 'not found' });
  res.json(info(req.query.end_user_id, c));
});
ll.get('/customer/list', admin, (_q, res) => res.json([...customers].map(([id, c]) => info(id, c))));
ll.post('/budget/new', admin, (req, res) => {
  const id = 'b-' + (budgets.size + 1);
  budgets.set(id, { max_budget: req.body.max_budget, budget_duration: req.body.budget_duration ?? null });
  res.json({ budget_id: id, max_budget: req.body.max_budget });
});
ll.post('/customer/update', admin, (req, res) => {
  const c = customers.get(req.body.user_id);
  if (!c) return res.status(404).json({ error: 'not found' });
  if (req.body.budget_id) {
    c.budget_id = req.body.budget_id;
    delete c.max_budget;
  } else if (typeof req.body.max_budget === 'number') {
    updates.push({ id: req.body.user_id, from: maxOf(req.body.user_id), to: req.body.max_budget });
    if (c.budget_id) budgets.get(c.budget_id).max_budget = req.body.max_budget; // the shared row changes for everyone
    else c.max_budget = req.body.max_budget;
  }
  res.json({ ok: true });
});
function spend(user, usd) {
  const c = customers.get(user);
  if (!c) return 'no customer';
  if (c.spend + usd > maxOf(user)) return 'Budget has been exceeded';
  c.spend = +(c.spend + usd).toFixed(6);
  return null;
}
ll.post('/v1/images/generations', mediaKey, (req, res) => {
  seen.push({ api: 'litellm', path: '/v1/images/generations', body: req.body });
  // like the real LiteLLM with OpenRouter pictures: `user` is refused
  if (req.body.user) return res.status(400).json({ error: { message: "litellm.UnsupportedParamsError: `user` is not supported by openrouter" } });
  res.set('x-litellm-response-cost', '0.007').json({ data: [{ b64_json: IMG }], usage: { cost: 0.007 } });
});
ll.post('/v1/chat/completions', mediaKey, (req, res) => {
  seen.push({ api: 'litellm', path: '/v1/chat/completions', body: req.body });
  // with `user` LiteLLM would charge the customer too (a second charge): the MCP must not send it
  if (req.body.user) {
    const err = spend(req.body.user, 0.04);
    if (err) return res.status(400).json({ error: { message: err } });
  }
  const p = req.body.messages[0].content;
  // the ways a music answer can come without sound, or in an unusual shape
  if (p.includes('REFUSE')) return res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'I cannot imitate that artist.' }, finish_reason: 'content_filter' }] })}\n\n`);
  if (p.includes('SILENT') || p.includes('NEVER_AUDIO')) return res.type('text/event-stream').end('data: [DONE]\n\n');
  if (p.includes('PLAINJSON')) return res.json({ choices: [{ message: { audio: { data: MP3.toString('base64') } }, finish_reason: 'stop' }], usage: { cost: 0.04 } });
  if (p.includes('NOLINEEND')) return res.type('text/event-stream').end(`data: ${JSON.stringify({ choices: [{ delta: { audio: { data: MP3.toString('base64') } } }] })}`);
  res.type('text/event-stream');
  const b64 = MP3.toString('base64');
  for (let i = 0; i < b64.length; i += 4000) res.write(`data: ${JSON.stringify({ choices: [{ delta: { audio: { data: b64.slice(i, i + 4000) } } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [], usage: { cost: 0.04 } })}\n\n`);
  res.end('data: [DONE]\n\n');
});

export const start = () =>
  Promise.all([new Promise((r) => or.listen(4777, r)), new Promise((r) => ll.listen(4778, r))]);
