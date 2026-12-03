// Official OpenRouter prices (USD) of the models this server may call, as published on openrouter.ai (2026-12-02).
// Used for: the amount held before a paid call, and the charge when OpenRouter reports no cost for a call.
// When OpenRouter reports the real cost (usage.cost / generation total_cost), that real cost is charged instead.

export const PRICES = {
  // per picture
  image: {
    'recraft-v4.1-flash-v2': 0.007,
    'seedream-5-0-flash': 0.018,
    // by output size: 768: 0.008, 1K: 0.009, 1.5K: 0.011, 2K: 0.014, 4K: 0.036. Held at 2K (we do not ask for 4K)
    'black-forest-labs/flux-3-image-klein': 0.014,
    // flux.2-klein-4b: no per-picture price published (only a per-token price); the general estimate is used
  },
  // per second of video, by resolution (with audio where the price depends on it); extra = per input picture
  video: {
    'heygen/heygen-video-1': { '480p': 0.02, '768p': 0.035, '1080p': 0.075, '2K': 0.075, refPerSecond: { '480p': 0.025, '768p': 0.05, '1080p': 0.08, '2K': 0.095 }, extraImage: 0.04 },
    'x-ai/grok-imagine-video-1.5-lite': { '480p': 0.02, '720p': 0.03, '1080p': 0.14, extraImage: 0.01 },
    'bytedance/seedance-2.0-mini': { '480p': 0.03363, '720p': 0.0756, '1080p': 0.1701, '4K': 0.6804 },
    'google/veo-3.1-lite': { '720p': 0.05, '1080p': 0.08 },
    'alibaba/wan-3.0': { '480p': 0.0476, '720p': 0.098, '1080p': 0.196 },
    // OpenRouter pricing_skus, with audio (the model always makes audio)
    'google/gemini-omni-1.2-flash': { '360p': 0.023172, '720p': 0.069504, '1080p': 0.104256, '4K': 0.208512 },
  },
  // per song
  music: { 'lyria-3-clip-preview': 0.04, 'lyria-3-pro-preview': 0.08, 'google/lyria-3-clip-preview': 0.04, 'google/lyria-3-pro-preview': 0.08 },
  // speech: Gemini 3.8 Flash TTS is $0.50 / 1M input tokens and $9 / 1M output (audio) tokens; the real cost of each
  // call is read from OpenRouter (generation lookup); this per-1000-characters figure is only the amount held first
  speechHoldPer1kChars: { 'google/gemini-3.8-flash-tts': 0.05 },
  // speech-to-text, per second of audio (openrouter.ai/openai/whisper-large-v3: $0.000008/s = $0.029 an hour)
  sttPerSecond: { 'openai/whisper-large-v3': 0.000008 },
};

/** Price per second for a video model at a resolution (null if not published). */
export function videoPerSecond(model, resolution, { reference = false } = {}) {
  const p = PRICES.video[model];
  if (!p) return null;
  const table = reference && p.refPerSecond ? p.refPerSecond : p;
  return typeof table[resolution] === 'number' ? table[resolution] : null;
}
