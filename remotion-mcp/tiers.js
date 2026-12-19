// Studio limits by credit pack. The billing app says which pack a user has (the highest active one).
// BILLING_TIER_URL + BILLING_TIER_KEY not set = tiers off: everyone gets the env limits (old behaviour).

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const URL_ = env('BILLING_TIER_URL', '');
const KEY = env('BILLING_TIER_KEY', '');
const TOPUP = env('TOPUP_URL', '');

export const NAMES = { trial: 'Free trial', mini: 'Studio Mini ($1)', starter: 'Starter ($10)', pro: 'Pro ($30)', business: 'Business ($100)' };
const ORDER = ['mini', 'starter', 'pro', 'business'];

// per day: edit (videos + clips), stock (searches), sfx (effects added), source (minutes of long video loaded)
// posts: posts_per_day on at most post_days_week days of a week (Mon-Sun), counted on the day the post goes out
// per video: video_seconds (longest edited video), source_minutes (longest long video for clips)
export const TIERS = {
  // $1 pack (2026-12-19): Studio agent only, no AI media at all (budget.js refuses every paid kind), 1-minute videos
  mini: { edit: 10, posts_per_day: 0, post_days_week: 0, stock: 20, sfx: 20, source: 0, video_seconds: 60, source_minutes: 0, hd: false, schedule: false, priority: false, ai_media: false },
  starter: { edit: 10, posts_per_day: 0, post_days_week: 0, stock: 20, sfx: 20, source: 60, video_seconds: 300, source_minutes: 30, hd: false, schedule: false, priority: false },
  pro: { edit: 30, posts_per_day: 1, post_days_week: 3, stock: 90, sfx: 90, source: 180, video_seconds: 900, source_minutes: 60, hd: true, schedule: true, priority: false },
  business: { edit: 60, posts_per_day: 3, post_days_week: 7, stock: 300, sfx: 300, source: 360, video_seconds: 1800, source_minutes: 90, hd: true, schedule: true, priority: true },
};

export const enabled = () => Boolean(URL_ && KEY);

const cache = new Map(); // uid -> { tier, at }
const FRESH_MS = 5 * 60 * 1000;

/** The user's pack: mini | starter | pro | business (no pack = starter). Cached 5 min; billing down = last known or starter. */
export async function tierOf(uid) {
  if (!enabled()) return null;
  const c = cache.get(uid);
  if (c && Date.now() - c.at < FRESH_MS) return c.tier;
  try {
    const u = new URL(URL_);
    u.searchParams.set('uid', uid);
    const r = await fetch(u, { headers: { 'X-Studio-Key': KEY }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`billing ${r.status}`);
    const j = await r.json();
    const tier = TIERS[j.tier] ? j.tier : 'starter';
    cache.set(uid, { tier, at: Date.now() });
    return tier;
  } catch (err) {
    console.error('[tier]', err.message);
    const tier = c?.tier || 'starter';
    cache.set(uid, { tier, at: Date.now() - FRESH_MS + 60_000 }); // ask billing again in a minute
    return tier;
  }
}

/** First pack above `tier` where test(limits) is true, or null. */
export function nextWith(tier, test) {
  for (const t of ORDER.slice(ORDER.indexOf(tier) + 1)) if (test(TIERS[t])) return t;
  return null;
}

/** Text for the agent when a limit of the pack is reached: what the next pack gives + the pricing link. */
export function upsell(tier, what, test) {
  const n = nextWith(tier, test);
  if (!n) return '';
  return ` The ${NAMES[n]} pack has ${what(TIERS[n])}.` +
    ` In one short line tell the user this and give the link${TOPUP ? ` ${TOPUP}` : ' to the pricing page'} (no prices).`;
}
