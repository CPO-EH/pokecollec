// Budget IA : quota du jour (gratuit ou selon le pass), crédits achetés, plafonds globaux.
// Chaque demande « réserve » ses unités avant d'appeler Claude et les rend si l'appel échoue.
import { tx, one, getSettings, intSetting } from './db.js';
import { HttpError } from './http.js';
import { config } from './config.js';
import { readCard, readSlab, pregrade } from './identify.js';
import { getSecret } from './secrets.js';

export const UNITS = { card: 1, slab: 1, pregrade: 2 }; // le pré-grading envoie 4 images : il compte double
const today = () => new Date().toISOString().slice(0, 10);

const planActive = (u) => u.plan && u.plan !== 'free' && u.plan_until && u.plan_until > new Date();

/** Quota du jour d'un compte et d'où il vient. */
async function dailyQuota(q, u, settings) {
  if (u.ai_quota != null) return { quota: u.ai_quota, kind: 'custom' };
  if (planActive(u)) {
    const offer = await q.one('SELECT daily_quota FROM offers WHERE id = $1', [u.plan]);
    if (offer) return { quota: offer.daily_quota, kind: 'plan' };
  }
  return { quota: intSetting(settings, 'ai_free_daily'), kind: 'free' };
}

/** État IA d'un compte (affiché dans l'appli). */
export async function status(user) {
  const settings = await getSettings();
  const day = today();
  return tx(async (q) => {
    const u = await q.one('SELECT * FROM users WHERE id = $1', [user.id]);
    const usage = await q.one('SELECT count, credits FROM ai_usage WHERE user_id = $1 AND day = $2', [u.id, day]);
    const g = await q.one('SELECT free_units, total_units FROM ai_global WHERE day = $1', [day]);
    const { quota, kind } = await dailyQuota(q, u, settings);
    return {
      used: usage?.count ?? 0,
      limit: u.is_admin ? null : quota,
      kind: u.is_admin ? 'admin' : kind,
      credits: u.ai_credits,
      plan: planActive(u) ? u.plan : 'free',
      planUntil: planActive(u) ? u.plan_until.toISOString() : null,
      freePaused: kind === 'free' && (g?.free_units ?? 0) >= intSetting(settings, 'ai_free_global_daily'),
      enabled: !!(await getSecret('anthropic_key')),
    };
  });
}

/** Réserve `units` pour l'utilisateur, ou refuse avec un message clair. */
async function reserve(user, units) {
  const settings = await getSettings();
  const day = today();
  return tx(async (q) => {
    const u = await q.one('SELECT * FROM users WHERE id = $1 FOR UPDATE', [user.id]);
    await q.query('INSERT INTO ai_global (day) VALUES ($1) ON CONFLICT (day) DO NOTHING', [day]);
    const g = await q.one('SELECT * FROM ai_global WHERE day = $1 FOR UPDATE', [day]);
    const usage = await q.one('SELECT count FROM ai_usage WHERE user_id = $1 AND day = $2', [u.id, day]);
    const used = usage?.count ?? 0;

    let source;
    if (u.is_admin) source = 'admin';
    else {
      if (g.total_units + units > intSetting(settings, 'ai_total_global_daily')) {
        throw new HttpError(429, 'global_cap', 'L’IA est très demandée aujourd’hui : lecture classique jusqu’à demain.');
      }
      const { quota, kind } = await dailyQuota(q, u, settings);
      const freeFull = kind === 'free' && g.free_units + units > intSetting(settings, 'ai_free_global_daily');
      if (used + units <= quota && !freeFull) source = kind === 'free' ? 'free' : 'quota';
      else if (u.ai_credits >= units) source = 'credits';
      else if (freeFull) throw new HttpError(429, 'free_paused', 'Les scans IA gratuits du jour sont épuisés pour tout le monde. Lecture classique jusqu’à demain, ou prends un pack de scans.', { offers: true });
      else throw new HttpError(429, 'quota', `Tu as utilisé tes ${quota} scans IA du jour. Lecture classique jusqu’à demain, ou prends un pack de scans.`, { offers: true });
    }

    const fromCredits = source === 'credits' ? units : 0;
    const fromQuota = source === 'credits' ? 0 : units;
    if (fromCredits) await q.query('UPDATE users SET ai_credits = ai_credits - $2 WHERE id = $1', [u.id, fromCredits]);
    await q.query(
      `INSERT INTO ai_usage (user_id, day, count, credits) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, day) DO UPDATE SET count = ai_usage.count + $3, credits = ai_usage.credits + $4`,
      [u.id, day, fromQuota, fromCredits]);
    await q.query('UPDATE ai_global SET total_units = total_units + $2, free_units = free_units + $3 WHERE day = $1',
      [day, units, source === 'free' ? units : 0]);
    return { day, units, source, fromQuota, fromCredits };
  });
}

/** Rend les unités d'une demande qui a échoué. */
async function refund(user, r) {
  await tx(async (q) => {
    if (r.fromCredits) await q.query('UPDATE users SET ai_credits = ai_credits + $2 WHERE id = $1', [user.id, r.fromCredits]);
    await q.query('UPDATE ai_usage SET count = GREATEST(0, count - $3), credits = GREATEST(0, credits - $4) WHERE user_id = $1 AND day = $2',
      [user.id, r.day, r.fromQuota, r.fromCredits]);
    await q.query('UPDATE ai_global SET total_units = GREATEST(0, total_units - $2), free_units = GREATEST(0, free_units - $3) WHERE day = $1',
      [r.day, r.units, r.source === 'free' ? r.units : 0]);
  });
}

/** POST /identify : { mode: 'card' | 'slab' | 'pregrade', image | images }. */
export async function identify(user, { image, images, mode }) {
  const apiKey = await getSecret('anthropic_key');
  if (!apiKey) throw new HttpError(503, 'ai_off', 'IA non configurée sur ce serveur');
  const kind = mode === 'slab' ? 'slab' : mode === 'pregrade' ? 'pregrade' : 'card';
  const r = await reserve(user, UNITS[kind]);
  const env = { ANTHROPIC_API_KEY: apiKey };
  try {
    const result = kind === 'slab' ? await readSlab(env, image) : kind === 'pregrade' ? await pregrade(env, images) : await readCard(env, image);
    return { ...result, ai: await status(user) };
  } catch (err) {
    await refund(user, r).catch((e) => console.error('[ai] remboursement impossible', e.message));
    throw err;
  }
}

/** Statistiques pour l'administration. */
export async function globalToday() {
  const settings = await getSettings();
  const g = await one('SELECT free_units, total_units FROM ai_global WHERE day = $1', [today()]);
  return {
    freeUnits: g?.free_units ?? 0, totalUnits: g?.total_units ?? 0,
    freeCap: intSetting(settings, 'ai_free_global_daily'), totalCap: intSetting(settings, 'ai_total_global_daily'),
  };
}
