// All settings come from environment variables (see .env.example).

function list(name, fallback) {
  const raw = process.env[name] ?? fallback;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function int(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${raw}"`);
  return Math.trunc(n);
}

function num(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return n;
}

export const config = {
  port: int('PORT', 3400),
  openrouterKey: process.env.OPENROUTER_API_KEY || '',
  // Override only for local testing against a mock server.
  openrouterBaseUrl: (process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/$/, ''),

  // Shared secret LibreChat sends in the X-API-Key header (see librechat.yaml).
  sharedSecret: process.env.MCP_SHARED_SECRET || '',
  allowNoAuth: process.env.ALLOW_NO_AUTH === 'true',

  // Public HTTPS address where /media/* of this server is reachable from users' browsers.
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
  mediaDir: process.env.MEDIA_DIR || '/data/media',
  stateDir: process.env.STATE_DIR || '/data/state',
  mediaTtlDays: int('MEDIA_TTL_DAYS', 30),

  // Admin-fixed model allowlists. The first entry is the default.
  imageModels: list('ALLOWED_IMAGE_MODELS', 'google/gemini-3.1-flash-image,bytedance-seed/seedream-5-0-flash'),
  videoModels: list('ALLOWED_VIDEO_MODELS', 'google/veo-3.1-lite,bytedance/seedance-2.0-fast'),
  ttsModels: list('ALLOWED_TTS_MODELS', 'microsoft/mai-voice-2.1'),
  defaultTtsVoice: process.env.DEFAULT_TTS_VOICE || 'en-US-Harper:MAI-Voice-2.1',

  // Per-user daily limits (UTC day). 0 disables the tool.
  limitImagesPerDay: int('LIMIT_IMAGES_PER_DAY', 150),
  limitVideosPerDay: int('LIMIT_VIDEOS_PER_DAY', 20),
  limitTtsPerDay: int('LIMIT_TTS_PER_DAY', 80),

  // Cost caps.
  maxImagesPerCall: int('MAX_IMAGES_PER_CALL', 2),
  maxVideoSeconds: int('MAX_VIDEO_SECONDS', 8),
  allowedVideoResolutions: list('ALLOWED_VIDEO_RESOLUTIONS', '480p,720p'),
  maxTtsChars: int('MAX_TTS_CHARS', 3000),

  // ---- Credit check (LiteLLM customer budgets) ----
  // The user's remaining credit = max_budget - spend (both from LiteLLM /customer/info,
  // customer id = X-User-ID) - what this server already charged for media.
  litellmUrl: (process.env.LITELLM_URL || '').replace(/\/$/, ''),
  litellmCustomerKey: process.env.LITELLM_CUSTOMER_KEY || '', // key allowed ONLY to call /customer/info
  // lower the customer's LiteLLM max_budget by media spend, so chat and media share one balance
  litellmSyncSpend: process.env.LITELLM_SYNC_MEDIA_SPEND !== 'false',
  budgetDisabled: process.env.BUDGET_DISABLED === 'true', // never use in production
  costMarkup: num('COST_MARKUP', 1), // charged = OpenRouter cost x markup
  // Used only to refuse a call up front, and as the charge when OpenRouter reports no cost (speech).
  estimateImageUsd: num('ESTIMATE_IMAGE_USD', 0.08), // per image
  estimateVideoUsdPerSecond: num('ESTIMATE_VIDEO_USD_PER_SECOND', 0.08),
  estimateTtsUsdPer1kChars: num('ESTIMATE_TTS_USD_PER_1K_CHARS', 0.03),
  topupUrl: process.env.TOPUP_URL || '',

  // Video polling inside one tool call. Keep below LibreChat's MCP `timeout`.
  videoMaxWaitSeconds: int('VIDEO_MAX_WAIT_SECONDS', 240),
  videoPollSeconds: int('VIDEO_POLL_SECONDS', 6),

  // ---- Creator Studio: assemble_short (ffmpeg) ----
  limitShortsPerDay: int('LIMIT_SHORTS_PER_DAY', 5), // 0 disables assemble_short
  maxShortSeconds: int('MAX_SHORT_SECONDS', 90),
  maxConcurrentRenders: int('MAX_CONCURRENT_RENDERS', 1), // ffmpeg is CPU-heavy on a small VPS
  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
  captionFont: process.env.CAPTION_FONT || 'DejaVu Sans',
  // speech-to-text (word-timed captions + long-video transcripts); ~$0.11 per audio hour on OpenRouter
  sttModel: process.env.STT_MODEL || 'openai/whisper-large-v3',
  // royalty-free background tracks you own the rights to (*.mp3 / *.m4a); file name = track name
  musicDir: process.env.MUSIC_DIR || '/data/music',

  // ---- Creator Studio: long video -> clips ----
  limitSourceMinutesPerDay: int('LIMIT_SOURCE_MINUTES_PER_DAY', 120), // 0 disables transcribe_video/cut_clips
  maxSourceMinutes: int('MAX_SOURCE_MINUTES', 90),
  maxSourceMb: int('MAX_SOURCE_MB', 1500),
  sourceTtlHours: int('SOURCE_TTL_HOURS', 48),
  clipUsdPerMinute: num('CLIP_USD_PER_MINUTE', 0.01), // charged per source-video minute (x COST_MARKUP)
  limitClipsPerDay: int('LIMIT_CLIPS_PER_DAY', 30),
  maxClipsPerCall: int('MAX_CLIPS_PER_CALL', 3), // keeps each call under LibreChat's MCP timeout
  sourceWaitSeconds: int('SOURCE_WAIT_SECONDS', 200),
  allowPrivateSourceUrls: process.env.ALLOW_PRIVATE_SOURCE_URLS === 'true', // tests only

  // ---- music generation (OpenRouter audio-output models, e.g. Google Lyria 3) ----
  // first = 30 s clips, second = full songs; empty list disables generate_music
  musicModels: list('ALLOWED_MUSIC_MODELS', 'google/lyria-3-clip-preview,google/lyria-3-pro-preview'),
  limitMusicPerDay: int('LIMIT_MUSIC_PER_DAY', 10),
  estimateMusicUsd: num('ESTIMATE_MUSIC_USD', 0.08), // per track; Lyria clip $0.04, full song $0.08

  // ---- import_media: the user's own images / audio / video from a link ----
  limitImportsPerDay: int('LIMIT_IMPORTS_PER_DAY', 30), // 0 disables import_media
  maxImportMb: int('MAX_IMPORT_MB', 300),

  // ---- Creator Studio: long horizontal videos (assemble_long) + thumbnails ----
  limitLongVideosPerDay: int('LIMIT_LONG_VIDEOS_PER_DAY', 2), // 0 disables assemble_long
  maxLongMinutes: int('MAX_LONG_MINUTES', 20),
  longWaitSeconds: int('LONG_WAIT_SECONDS', 240), // how long one tool call waits for a render
  longFps: int('LONG_FPS', 25),
  limitAnimationsPerDay: int('LIMIT_ANIMATIONS_PER_DAY', 150), // animate_scene (CPU only)
  limitStoriesPerDay: int('LIMIT_STORIES_PER_DAY', 5), // make_story_video (0 = off)
  limitThumbnailsPerDay: int('LIMIT_THUMBNAILS_PER_DAY', 30), // 0 disables make_thumbnail
  // free stock video (Pexels); the tool is off without a key
  pexelsApiKey: (process.env.PEXELS_API_KEY || '').trim(),
  pexelsApiUrl: process.env.PEXELS_API_URL || 'https://api.pexels.com',
  limitStockPerDay: int('LIMIT_STOCK_PER_DAY', 60),

  // ---- Creator Studio: publishing through Post for Me (empty key = social tools disabled) ----
  postForMeKey: process.env.POSTFORME_API_KEY || '',
  postForMeBaseUrl: (process.env.POSTFORME_BASE_URL || 'https://api.postforme.dev/v1').replace(/\/$/, ''),
  // Post for Me platform ids. Bluesky is left out on purpose: it needs an app password, not an OAuth link.
  socialPlatforms: list('SOCIAL_PLATFORMS', 'youtube,tiktok,instagram,facebook,x,linkedin,threads,pinterest'),
  limitPostsPerDay: int('LIMIT_POSTS_PER_DAY', 10),
  // Charged per account a post goes to (Post for Me bills $10 per 1,000 successful account-posts).
  socialPostFeeUsd: num('SOCIAL_POST_FEE_USD', 0),
  socialWaitSeconds: int('SOCIAL_WAIT_SECONDS', 200), // social_publish waits this long for the final result

  // LibreChat rejects MCP images above 10 MB (MCP_IMAGE_DATA_MAX_BYTES); stay safely below.
  // How generated images are shown in chat:
  //  "link"   (default) a small HTML card that loads the picture from /media/ — nothing big enters the chat
  //           history, so long conversations stay fast and the model's context does not fill up;
  //  "inline" the picture itself (shrunk to PREVIEW_MAX_SIDE / PREVIEW_MAX_BYTES) as MCP image content,
  //           so vision models can look at it — every picture then stays in the conversation's context.
  imagePreview: (process.env.IMAGE_PREVIEW || 'link').trim().toLowerCase(),
  // --- rig service --- (optional skeleton animation, see deploy/RIG-SERVICE.md)
  // Revideo render service (render-service/): animated scenes as real puppets; empty = built-in renderer
  revideoUrl: (process.env.REVIDEO_URL || '').trim().replace(/\/+$/, ''),
  revideoToken: (process.env.REVIDEO_TOKEN || '').trim(),
  rigServiceUrl: (process.env.RIG_SERVICE_URL || '').trim().replace(/\/+$/, ''),
  previewMaxBytes: int('PREVIEW_MAX_BYTES', 200 * 1024),
  previewMaxSide: int('PREVIEW_MAX_SIDE', 1024),
};

export function validateConfig() {
  const problems = [];
  if (!config.openrouterKey) problems.push('OPENROUTER_API_KEY is not set');
  if (!config.sharedSecret && !config.allowNoAuth) {
    problems.push('MCP_SHARED_SECRET is not set (set ALLOW_NO_AUTH=true only for local tests)');
  }
  if (!config.publicBaseUrl) {
    problems.push('PUBLIC_BASE_URL is not set (needed to show videos/audio in the browser)');
  } else if (!config.publicBaseUrl.startsWith('https://') && !config.allowNoAuth) {
    problems.push('PUBLIC_BASE_URL must be https:// (browsers block http media on an https site)');
  }
  if (!config.budgetDisabled && (!config.litellmUrl || !config.litellmCustomerKey)) {
    problems.push(
      'LITELLM_URL and LITELLM_CUSTOMER_KEY are not set (credit check). Set BUDGET_DISABLED=true only for local tests',
    );
  }
  if (!config.imageModels.length && !config.videoModels.length && !config.ttsModels.length) {
    problems.push('No models allowed at all');
  }
  return problems;
}
