#!/usr/bin/env bash
# Read-only: checks every key and service the studio MCP uses for AI media (prints no keys), plus its recent errors.
set -u
NAME="${NAME:-remotion-mcp}"
docker exec -i "$NAME" node - <<'JS'
const e = process.env;
const t = (ms) => AbortSignal.timeout(ms);
const show = (label, ok, info) => console.log(`${ok ? 'OK  ' : 'FAIL'} ${label}${info ? ' — ' + info : ''}`);
const mask = (k) => (k ? `${k.slice(0, 6)}…(${k.length})` : 'BOŞ');
(async () => {
  console.log('OPENROUTER_API_KEY', mask(e.OPENROUTER_API_KEY), '| LITELLM_MEDIA_KEY', mask(e.LITELLM_MEDIA_KEY), '| LITELLM_ADMIN_KEY', mask(e.LITELLM_ADMIN_KEY), '| LITELLM_URL', e.LITELLM_URL || 'BOŞ');
  // OpenRouter key (video, speech, direct pictures)
  try {
    const r = await fetch('https://openrouter.ai/api/v1/key', { headers: { Authorization: `Bearer ${e.OPENROUTER_API_KEY}` }, signal: t(20000) });
    const j = await r.json().catch(() => ({}));
    show('OpenRouter açarı', r.ok, r.ok ? `limit qalığı: ${j?.data?.limit_remaining ?? 'limitsiz'}, istifadə: $${j?.data?.usage}` : `HTTP ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  } catch (err) { show('OpenRouter açarı', false, err.message); }
  try {
    const r = await fetch('https://openrouter.ai/api/v1/credits', { headers: { Authorization: `Bearer ${e.OPENROUTER_API_KEY}` }, signal: t(20000) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) show('OpenRouter balansı', j.data.total_credits - j.data.total_usage > 0.5, `$${(j.data.total_credits - j.data.total_usage).toFixed(2)} qalıb`);
    else show('OpenRouter balansı', false, `HTTP ${r.status} (bu açar balansı göstərə bilmir — normal ola bilər)`);
  } catch (err) { show('OpenRouter balansı', false, err.message); }
  // LiteLLM
  const lite = (p, key, opt = {}) => fetch(e.LITELLM_URL.replace(/\/$/, '') + p, { ...opt, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, signal: t(60000) });
  try {
    const r = await fetch(e.LITELLM_URL.replace(/\/$/, '') + '/health/liveliness', { signal: t(10000) });
    show('LiteLLM serveri', r.ok, `HTTP ${r.status}`);
  } catch (err) { show('LiteLLM serveri', false, err.message); }
  try {
    const r = await lite('/key/info', e.LITELLM_MEDIA_KEY);
    const j = await r.json().catch(() => ({}));
    const i = j.info || {};
    show('LiteLLM media açarı', r.ok, r.ok ? `xərc $${i.spend} / limit $${i.max_budget}, modellər: ${(i.models || []).join(', ')}` : `HTTP ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  } catch (err) { show('LiteLLM media açarı', false, err.message); }
  try {
    const r = await lite('/customer/list', e.LITELLM_ADMIN_KEY);
    show('LiteLLM admin açarı (balanslar)', r.ok, `HTTP ${r.status}`);
  } catch (err) { show('LiteLLM admin açarı', false, err.message); }
  // one real cheap picture through LiteLLM
  const model = (e.IMAGE_MODELS_LITELLM || 'recraft-v4.1-flash-v2').split(',')[0].trim();
  try {
    const r = await lite('/v1/images/generations', e.LITELLM_MEDIA_KEY, { method: 'POST', body: JSON.stringify({ model, prompt: 'a red apple on a white table', n: 1 }) });
    const j = await r.json().catch(() => ({}));
    show(`Şəkil testi (${model})`, r.ok && !!j?.data?.[0], r.ok ? 'şəkil gəldi' : `HTTP ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  } catch (err) { show('Şəkil testi', false, err.message); }
  console.log('Modellər: video', e.VIDEO_MODELS || e.ALLOWED_VIDEO_MODELS || 'BOŞ', '| səs', e.TTS_MODELS || 'BOŞ', '| musiqi', e.MUSIC_MODELS_LITELLM || 'BOŞ', 'via', e.MUSIC_VIA || 'litellm');
})();
JS
echo "--- son xətalar (loglar) ---"
docker logs --since 3h "$NAME" 2>&1 | grep -iE "error|fail|refus|credit|401|403|429|5[0-9][0-9]" | tail -25
