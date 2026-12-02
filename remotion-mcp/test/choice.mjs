// Which video model is picked for which need (cheapest that can do the job).
import assert from 'node:assert/strict';
import http from 'node:http';
const caps = { data: [
  { id: 'google/gemini-omni-1.2-flash', supported_resolutions: ['720p', '1080p', '4K', '360p'], supported_durations: [3,4,5,6,7,8,9,10,11,12,13,14,15], supported_frame_images: ['first_frame','last_frame'], supported_aspect_ratios: ['16:9','9:16'] },
  { id: 'x-ai/grok-imagine-video-1.5-lite', supported_resolutions: ['480p', '720p', '1080p'], supported_durations: [1,2,3,4,5,6,7,8,9,10,11,12,13,14,15], supported_frame_images: ['first_frame'] },
  { id: 'heygen/heygen-video-1', supported_resolutions: ['480p', '768p', '1080p', '2K'], supported_durations: Array.from({length: 26}, (_, i) => i + 5), supported_frame_images: ['first_frame'] },
  { id: 'google/veo-3.1-lite', supported_resolutions: ['720p', '1080p'], supported_durations: [4, 6, 8], supported_frame_images: ['first_frame', 'last_frame'] },
  { id: 'alibaba/wan-3.0', supported_resolutions: ['480p', '720p', '1080p'], supported_durations: Array.from({length: 29}, (_, i) => i + 2), supported_frame_images: [] },
] };
await new Promise((r) => http.createServer((q, s) => s.end(JSON.stringify(caps))).listen(4791, "127.0.0.1", r));
process.env.OPENROUTER_BASE_URL = 'http://127.0.0.1:4791';
process.env.VIDEO_MODELS = 'google/veo-3.1-lite,alibaba/wan-3.0,google/gemini-omni-1.2-flash,x-ai/grok-imagine-video-1.5-lite,heygen/heygen-video-1';
const m = await import(new URL('../media.js', import.meta.url).href);
const want = [
  [{}, 'x-ai/grok-imagine-video-1.5-lite'], // 480p $0.02/s
  [{ duration: 25 }, 'heygen/heygen-video-1'], // grok stops at 15 s; heygen 480p $0.02/s
  [{ firstFrame: true }, 'x-ai/grok-imagine-video-1.5-lite'],
  [{ resolution: '1080p', duration: 5 }, 'heygen/heygen-video-1'], // $0.075/s vs grok $0.14, gemini $0.104
  [{ resolution: '720p', duration: 8 }, 'x-ai/grok-imagine-video-1.5-lite'], // $0.03/s vs veo $0.05, gemini $0.0695
];
for (const [need, model] of want) assert.equal(await m.cheapestVideoModel(need), model, JSON.stringify(need));
console.log(`ALL ${want.length} MODEL CHOICE CHECKS PASSED`);
process.exit(0);
