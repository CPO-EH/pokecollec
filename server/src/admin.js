// Administration (réservé aux administrateurs) : réglages, statistiques, comptes, offres.
import { query, one, tx, getSettings, putSettings, intSetting } from './db.js';
import { HttpError } from './http.js';
import * as auth from './auth.js';
import { globalToday } from './ai.js';
import { grant, offers } from './billing.js';
import { deleteUserData } from './sync.js';
import Anthropic from '@anthropic-ai/sdk';
import * as secrets from './secrets.js';
import * as mail from './mail.js';
import { config } from './config.js';

const COST_PER_UNIT_EUR = 0.0003; // ordre de grandeur Claude Haiku 5.5 pour une photo de carte
const iso = (d) => (d ? new Date(d).toISOString() : null);

export function requireAdmin(user) {
  if (!user.isAdmin) throw new HttpError(403, 'forbidden', 'Réservé à l’administrateur');
}

async function findUser(username) {
  const u = await one('SELECT * FROM users WHERE lower(username) = lower($1)', [String(username ?? '')]);
  if (!u) throw new HttpError(404, 'not_found', 'Compte introuvable');
  return u;
}

/** Vue d'ensemble. `q` filtre les comptes (pseudo ou email) ; au plus 100 comptes renvoyés. */
export async function overview(user, { q = '' } = {}) {
  requireAdmin(user);
  const s = await getSettings();
  const day = new Date().toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  const filter = String(q || '').trim();
  const users = await query(
    `SELECT u.id, u.username, u.email, u.email_verified_at, u.is_admin, u.disabled, u.ai_quota, u.ai_credits, u.plan, u.plan_until,
       u.created_at, u.last_seen,
       COALESCE(c.cards, 0) AS cards, COALESCE(c.qty, 0) AS qty, COALESCE(c.value_eur, 0) AS value_eur,
       COALESCE(a.today, 0) AS ai_today, COALESCE(m.month, 0) AS ai_month,
       (SELECT COUNT(*)::int FROM sessions s WHERE s.user_id = u.id AND s.expires_at > now()) AS sessions
     FROM users u
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS cards, SUM(COALESCE((data->>'qty')::int, 1))::int AS qty,
         SUM(CASE WHEN data->'price'->>'currency' = 'EUR' THEN (data->'price'->>'value')::numeric * COALESCE((data->>'qty')::int, 1) ELSE 0 END)::float AS value_eur
       FROM cards WHERE user_id = u.id AND NOT deleted) c ON TRUE
     LEFT JOIN LATERAL (SELECT count + credits AS today FROM ai_usage WHERE user_id = u.id AND day = $1) a ON TRUE
     LEFT JOIN LATERAL (SELECT SUM(count + credits)::int AS month FROM ai_usage WHERE user_id = u.id AND to_char(day, 'YYYY-MM') = $2) m ON TRUE
     WHERE ($3 = '' OR u.username ILIKE '%' || $3 || '%' OR u.email ILIKE '%' || $3 || '%')
     ORDER BY u.last_seen DESC NULLS LAST, u.created_at DESC LIMIT 100`, [day, month, filter]);

  const totals = await one(
    `SELECT (SELECT COUNT(*)::int FROM users) AS users,
       (SELECT COUNT(*)::int FROM users WHERE last_seen > now() - interval '30 days') AS active,
       (SELECT COUNT(*)::int FROM users WHERE created_at > now() - interval '7 days') AS new_week,
       (SELECT COALESCE(SUM(COALESCE((data->>'qty')::int, 1)), 0)::int FROM cards WHERE NOT deleted) AS cards,
       (SELECT COALESCE(SUM(count + credits), 0)::int FROM ai_usage WHERE to_char(day, 'YYYY-MM') = $1) AS ai_month,
       (SELECT COALESCE(SUM(amount_cents), 0)::int FROM payments WHERE status = 'paid' AND to_char(created_at, 'YYYY-MM') = $1) AS revenue_month`,
    [month]);
  const g = await globalToday();

  return {
    settings: {
      registration: s.registration,
      emailVerification: s.email_verification !== 'off',
      inviteCode: s.invite_code || '',
      aiDailyQuota: intSetting(s, 'ai_free_daily'),
      aiFreeGlobalDaily: g.freeCap,
      aiTotalGlobalDaily: g.totalCap,
    },
    stats: {
      users: totals.users,
      activeUsers: totals.active,
      newUsersWeek: totals.new_week,
      cards: totals.cards,
      aiToday: g.totalUnits,
      aiFreeToday: g.freeUnits,
      aiMonth: totals.ai_month,
      aiMonthCostEur: Math.round(totals.ai_month * COST_PER_UNIT_EUR * 100) / 100,
      revenueMonthEur: totals.revenue_month / 100,
    },
    offers: (await offers({ all: true })).offers,
    services: await services(),
    users: users.map((u) => ({
      username: u.username,
      email: u.email,
      emailVerified: !!u.email_verified_at,
      isAdmin: u.is_admin,
      disabled: u.disabled,
      aiQuota: u.ai_quota,
      credits: u.ai_credits,
      plan: u.plan !== 'free' && u.plan_until > new Date() ? u.plan : 'free',
      planUntil: iso(u.plan_until),
      createdAt: iso(u.created_at),
      lastSeen: iso(u.last_seen),
      cards: u.cards,
      qty: u.qty,
      valueEur: Math.round(u.value_eur * 100) / 100,
      aiToday: u.ai_today,
      aiMonth: u.ai_month,
      sessions: u.sessions,
    })),
  };
}

const intIn = (v, min, max, label) => {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, 'bad_request', `${label} invalide (${min} à ${max})`);
  return n;
};

export async function updateSettings(user, body) {
  requireAdmin(user);
  const values = {};
  if (body.registration !== undefined) {
    if (!['open', 'invite', 'closed'].includes(body.registration)) throw new HttpError(400, 'bad_request', 'Mode d’inscription invalide');
    values.registration = body.registration;
  }
  if (body.emailVerification !== undefined) values.email_verification = body.emailVerification ? 'on' : 'off';
  if (body.inviteCode !== undefined) {
    const code = String(body.inviteCode).trim();
    if (code && (code.length < 6 || code.length > 64)) throw new HttpError(400, 'bad_request', 'Code d’invitation : 6 à 64 caractères');
    values.invite_code = code || null;
  }
  if (body.aiDailyQuota !== undefined) values.ai_free_daily = intIn(body.aiDailyQuota, 0, 10000, 'Quota gratuit');
  if (body.aiFreeGlobalDaily !== undefined) values.ai_free_global_daily = intIn(body.aiFreeGlobalDaily, 0, 10_000_000, 'Plafond des scans gratuits');
  if (body.aiTotalGlobalDaily !== undefined) values.ai_total_global_daily = intIn(body.aiTotalGlobalDaily, 0, 10_000_000, 'Plafond total');
  await putSettings(values);
  return overview(user, {});
}

/** Création ou modification d'une offre. */
export async function saveOffer(user, b) {
  requireAdmin(user);
  const id = String(b.id ?? '').trim();
  if (!/^[a-z0-9-]{2,40}$/.test(id)) throw new HttpError(400, 'bad_request', 'Identifiant d’offre : 2 à 40 caractères (a-z, 0-9, -)');
  const kind = b.kind === 'pass' ? 'pass' : 'pack';
  const name = String(b.name ?? '').trim().slice(0, 80);
  if (!name) throw new HttpError(400, 'bad_request', 'Nom de l’offre requis');
  await query(
    `INSERT INTO offers (id, kind, name, description, scans, daily_quota, days, price_cents, currency, active, sort)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'eur', $9, $10)
     ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name, description = excluded.description,
       scans = excluded.scans, daily_quota = excluded.daily_quota, days = excluded.days, price_cents = excluded.price_cents,
       active = excluded.active, sort = excluded.sort`,
    [id, kind, name, String(b.description ?? '').slice(0, 200),
      kind === 'pack' ? intIn(b.scans, 1, 100000, 'Nombre de scans') : 0,
      kind === 'pass' ? intIn(b.dailyQuota, 1, 10000, 'Scans par jour') : 0,
      kind === 'pass' ? intIn(b.days, 1, 3650, 'Durée') : 0,
      intIn(b.priceCents, 50, 1_000_000, 'Prix (centimes)'), b.active !== false, parseInt(b.sort, 10) || 0]);
  return overview(user, {});
}

// --- Clés des services (Anthropic, Mailjet) ---------------------------------------------------

async function services() {
  const d = await secrets.describe();
  return {
    canStore: d.canStore,
    anthropic: d.anthropic_key,
    mailjetKey: d.mailjet_key,
    mailjetSecret: d.mailjet_secret,
    mailFrom: await mail.mailFrom(),
    smtpFromEnv: !!config.mail.url,
    mailReady: await mail.mailConfigured(),
  };
}

/** Enregistre les clés (chiffrées). Champ absent = inchangé ; chaîne vide = effacée (retour à pokecollec.env). */
export async function saveServices(user, b) {
  requireAdmin(user);
  const values = {};
  for (const [field, name] of [['anthropicKey', 'anthropic_key'], ['mailjetKey', 'mailjet_key'], ['mailjetSecret', 'mailjet_secret']]) {
    if (b[field] === undefined) continue;
    const v = String(b[field] ?? '').trim();
    if (v.length > 300) throw new HttpError(400, 'bad_request', 'Clé trop longue');
    if (field === 'anthropicKey' && v && !v.startsWith('sk-ant-')) throw new HttpError(400, 'bad_request', 'Une clé Anthropic commence par « sk-ant- »');
    values[name] = v;
  }
  if (Object.keys(values).length && !secrets.canStore()) {
    throw new HttpError(503, 'no_settings_key', 'SETTINGS_KEY manque dans pokecollec.env : impossible d’enregistrer des clés chiffrées');
  }
  await secrets.setSecrets(values);
  if (b.mailFrom !== undefined) {
    const from = String(b.mailFrom).trim();
    if (from && !/^[^<>@]*<?[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>?$/.test(from)) throw new HttpError(400, 'bad_request', 'Expéditeur invalide (ex. « PokeCollec <no-reply@ton-domaine.fr> »)');
    await putSettings({ mail_from: from || null });
  }
  return overview(user, {});
}

/** Vérifie une clé sans rien facturer (Anthropic) ou envoie un email de test à l'administrateur. */
export async function testService(user, { what }) {
  requireAdmin(user);
  if (what === 'anthropic') {
    const apiKey = await secrets.getSecret('anthropic_key');
    if (!apiKey) throw new HttpError(400, 'ai_off', 'Aucune clé Anthropic enregistrée : colle-la dans le champ puis « Tester la clé » ou « Enregistrer »');
    try {
      await new Anthropic({ apiKey, authToken: null, maxRetries: 0, timeout: 15000 }).models.retrieve('claude-haiku-5-5');
      return { ok: true, message: 'Clé Anthropic valide ✓' };
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) throw new HttpError(400, 'bad_key', 'Clé Anthropic refusée (invalide ou révoquée)');
      if (err instanceof Anthropic.PermissionDeniedError) throw new HttpError(400, 'bad_key', 'Clé valide mais sans accès au modèle Claude Haiku 5.5');
      console.error('[ia] test de clé', err?.status ?? '', err?.message);
      throw new HttpError(502, 'api_error', 'Anthropic injoignable depuis le serveur (détails dans le journal)');
    }
  }
  if (what === 'mail') {
    if (!user.email) throw new HttpError(400, 'no_email', 'Ajoute d’abord une adresse email à ton compte');
    if (!(await mail.mailConfigured())) throw new HttpError(400, 'mail_off', 'Aucun envoi configuré (clés Mailjet ou SMTP_URL)');
    try {
      await mail.sendTest(user.email);
    } catch (err) {
      throw new HttpError(502, 'mail', `Envoi refusé : ${err.message}`);
    }
    return { ok: true, message: `Email de test envoyé à ${user.email} ✓` };
  }
  throw new HttpError(400, 'bad_request', 'Test inconnu');
}

/** Actions sur un compte. */
export async function userAction(admin, body) {
  requireAdmin(admin);
  const target = await findUser(body.username);
  const self = target.id === admin.id;
  const adminCount = async () => (await one('SELECT COUNT(*)::int AS n FROM users WHERE is_admin AND NOT disabled')).n;

  switch (body.action) {
    case 'reset-password':
      auth.validatePassword(body.password);
      await auth.setPassword(target.id, body.password);
      return { ok: true, message: `Mot de passe de ${target.username} réinitialisé` };

    case 'set-quota': {
      const q = body.quota === null || body.quota === '' ? null : intIn(body.quota, 0, 10000, 'Quota');
      await query('UPDATE users SET ai_quota = $1 WHERE id = $2', [q, target.id]);
      return { ok: true, message: q === null ? 'Quota selon l’offre rétabli' : `Quota IA : ${q} scans par jour` };
    }

    case 'add-credits': {
      const n = intIn(body.credits, -100000, 100000, 'Crédits');
      const u = await one('UPDATE users SET ai_credits = GREATEST(0, ai_credits + $2) WHERE id = $1 RETURNING ai_credits', [target.id, n]);
      return { ok: true, message: `${target.username} a maintenant ${u.ai_credits} crédit(s) de scan` };
    }

    case 'grant-offer': {
      const id = `manual-${Date.now()}-${target.id}`;
      const o = await one('SELECT id, name FROM offers WHERE id = $1', [String(body.offer ?? '')]);
      if (!o) throw new HttpError(404, 'not_found', 'Offre introuvable');
      await grant(id, { userId: target.id, offerId: o.id, status: 'manual', amountCents: 0 });
      return { ok: true, message: `${o.name} offert à ${target.username}` };
    }

    case 'end-plan':
      await query('UPDATE users SET plan = \'free\', plan_until = NULL WHERE id = $1', [target.id]);
      return { ok: true, message: `Pass de ${target.username} arrêté` };

    case 'verify-email':
      await query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [target.id]);
      return { ok: true, message: `Adresse de ${target.username} marquée comme vérifiée` };

    case 'set-admin':
      if (self && !body.value) throw new HttpError(400, 'self', 'Tu ne peux pas retirer tes propres droits');
      if (!body.value && target.is_admin && (await adminCount()) <= 1) throw new HttpError(400, 'last_admin', 'Il faut garder au moins un administrateur');
      await query('UPDATE users SET is_admin = $1 WHERE id = $2', [!!body.value, target.id]);
      return { ok: true, message: body.value ? `${target.username} est administrateur` : `${target.username} n’est plus administrateur` };

    case 'set-disabled':
      if (self) throw new HttpError(400, 'self', 'Tu ne peux pas désactiver ton propre compte');
      await tx(async (q) => {
        await q.query('UPDATE users SET disabled = $1 WHERE id = $2', [!!body.value, target.id]);
        if (body.value) await q.query('DELETE FROM sessions WHERE user_id = $1', [target.id]);
      });
      return { ok: true, message: body.value ? `${target.username} est désactivé` : `${target.username} est réactivé` };

    case 'logout-all':
      if (self) throw new HttpError(400, 'self', 'Utilise « Se déconnecter » pour ton propre compte');
      await query('DELETE FROM sessions WHERE user_id = $1', [target.id]);
      return { ok: true, message: `${target.username} est déconnecté de tous ses appareils` };

    case 'delete':
      if (self) throw new HttpError(400, 'self', 'Tu ne peux pas supprimer ton propre compte');
      if (body.confirm !== target.username) throw new HttpError(400, 'confirm', 'Confirmation incorrecte');
      await deleteUserData(target.id);
      return { ok: true, message: `Compte ${target.username} supprimé` };

    case 'cards': {
      const rows = await query(
        `SELECT data FROM cards WHERE user_id = $1 AND NOT deleted ORDER BY data->>'setName', data->>'name' LIMIT 5000`, [target.id]);
      const cards = rows.map(({ data: e }) => ({
        name: e.name, setName: e.setName, localId: e.localId, total: e.total, lang: e.lang, variant: e.variant,
        condition: e.condition, qty: e.qty, price: e.price, custom: !!e.custom,
        image: typeof e.image === 'string' && (e.image.startsWith('data:') || e.image.startsWith('/photos/')) ? null : e.image,
      }));
      return { ok: true, cards };
    }

    default:
      throw new HttpError(400, 'bad_request', 'Action inconnue');
  }
}
