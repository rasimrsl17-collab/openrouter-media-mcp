#!/usr/bin/env bash
# Read-only: exact OpenRouter prices (from OpenRouter's own API, unchanged) of every model the studio MCP may call.
NAME="${NAME:-remotion-mcp}"
docker exec -i "$NAME" node - <<'JS'
const e = process.env;
const list = (k, d) => (e[k] || d || '').split(',').map((s) => s.trim()).filter(Boolean);
const want = {
  'Şəkil (LiteLLM)': list('IMAGE_MODELS_LITELLM', 'recraft-v4.1-flash-v2,flux.2-klein-4b,seedream-5-0-flash'),
  'Şəkil (birbaşa)': list('IMAGE_MODELS_DIRECT', 'black-forest-labs/flux-3-image-klein'),
  'Səs': list('TTS_MODELS', 'elevenlabs/eleven-v4-turbo'),
  'Musiqi': list('MUSIC_MODELS_LITELLM', 'lyria-3-pro-preview,lyria-3-clip-preview'),
};
const video = list('VIDEO_MODELS', e.ALLOWED_VIDEO_MODELS);
(async () => {
  const H = { Authorization: `Bearer ${e.OPENROUTER_API_KEY}` };
  const all = (await (await fetch('https://openrouter.ai/api/v1/models?output_modalities=all', { headers: H })).json()).data || [];
  for (const [label, ids] of Object.entries(want)) {
    console.log(`\n== ${label}`);
    for (const id of ids) {
      const short = id.split('/').pop();
      const hits = all.filter((m) => m.id === id || m.id.endsWith('/' + short));
      if (!hits.length) console.log(`${id}: OpenRouter siyahısında TAPILMADI`);
      for (const m of hits) console.log(`${id} -> ${m.id}: ${JSON.stringify(m.pricing)}`);
    }
  }
  const vids = (await (await fetch('https://openrouter.ai/api/v1/videos/models', { headers: H })).json()).data || [];
  console.log('\n== Video (qiymət saniyə başına, USD; "cents_" olanlar sentdir)');
  for (const id of video) {
    const m = vids.find((v) => v.id === id);
    console.log(m ? `${id}: ${JSON.stringify(m.pricing_skus || m.pricing)}` : `${id}: TAPILMADI`);
  }
})().catch((err) => console.log('ERR', err.message));
JS
