// Administration des comptes (réservé aux administrateurs).
import * as auth from './auth.js';
import { HttpError } from './auth.js';

const today = () => new Date().toISOString().slice(0, 10);
const COST_PER_SCAN_EUR = 0.0002; // ordre de grandeur Claude Haiku 5.5 pour une photo de carte

async function requireAdmin(env, req) {
  const user = await auth.authenticate(env, req);
  if (!user.isAdmin) throw new HttpError(403, 'forbidden', 'Réservé à l\'administrateur');
  return user;
}

async function findUser(env, username) {
  const u = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(String(username ?? '')).first();
  if (!u) throw new HttpError(404, 'not_found', 'Compte introuvable');
  return u;
}

export async function defaultQuota(env) {
  const s = await auth.getSettings(env);
  const q = parseInt(s.ai_daily_quota ?? env.AI_DAILY_QUOTA ?? '50', 10);
  return Number.isFinite(q) ? q : 50;
}

/** Vue d'ensemble : réglages, statistiques et liste des comptes. */
export async function overview(env, req) {
  await requireAdmin(env, req);
  const day = today();
  const month = day.slice(0, 7);
  const { results: users } = await env.DB.prepare(
    `SELECT u.id, u.username, u.is_admin, u.disabled, u.ai_quota, u.created_at, u.last_seen,
       (SELECT COUNT(*) FROM cards c WHERE c.user_id = u.id AND c.deleted = 0) AS cards,
       (SELECT COALESCE(SUM(json_extract(c.data, '$.qty')), 0) FROM cards c WHERE c.user_id = u.id AND c.deleted = 0) AS qty,
       (SELECT COALESCE(SUM(CASE WHEN json_extract(c.data, '$.price.currency') = 'EUR'
          THEN json_extract(c.data, '$.price.value') * json_extract(c.data, '$.qty') ELSE 0 END), 0)
        FROM cards c WHERE c.user_id = u.id AND c.deleted = 0) AS value_eur,
       (SELECT COALESCE(SUM(count), 0) FROM ai_usage a WHERE a.user_id = u.id AND a.day = ?) AS ai_today,
       (SELECT COALESCE(SUM(count), 0) FROM ai_usage a WHERE a.user_id = u.id AND a.day LIKE ?) AS ai_month,
       (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > ?) AS sessions
     FROM users u ORDER BY u.created_at`
  ).bind(day, `${month}%`, new Date().toISOString()).all();

  const s = await auth.getSettings(env);
  const aiToday = users.reduce((n, u) => n + u.ai_today, 0);
  const aiMonth = users.reduce((n, u) => n + u.ai_month, 0);
  return {
    settings: {
      registration: s.registration === 'closed' ? 'closed' : 'invite',
      inviteCode: s.invite_code || '',
      inviteFromSecret: !s.invite_code && !!env.INVITE_CODE,
      aiDailyQuota: await defaultQuota(env),
    },
    stats: {
      users: users.length,
      activeUsers: users.filter((u) => u.last_seen && Date.now() - Date.parse(u.last_seen) < 30 * 86400000).length,
      cards: users.reduce((n, u) => n + u.qty, 0),
      aiToday,
      aiMonth,
      aiMonthCostEur: Math.round(aiMonth * COST_PER_SCAN_EUR * 100) / 100,
    },
    users: users.map((u) => ({
      username: u.username,
      isAdmin: !!u.is_admin,
      disabled: !!u.disabled,
      aiQuota: u.ai_quota,
      createdAt: u.created_at,
      lastSeen: u.last_seen,
      cards: u.cards,
      qty: u.qty,
      valueEur: Math.round(u.value_eur * 100) / 100,
      aiToday: u.ai_today,
      aiMonth: u.ai_month,
      sessions: u.sessions,
    })),
  };
}

export async function updateSettings(env, req) {
  await requireAdmin(env, req);
  const body = await req.json().catch(() => ({}));
  const values = {};
  if (body.registration !== undefined) {
    if (!['invite', 'closed'].includes(body.registration)) throw new HttpError(400, 'bad_request', 'Mode d\'inscription invalide');
    values.registration = body.registration;
  }
  if (body.inviteCode !== undefined) {
    const code = String(body.inviteCode).trim();
    if (code && (code.length < 6 || code.length > 64)) throw new HttpError(400, 'bad_request', 'Code d\'invitation : 6 à 64 caractères');
    values.invite_code = code || null;
  }
  if (body.aiDailyQuota !== undefined) {
    const q = parseInt(body.aiDailyQuota, 10);
    if (!Number.isFinite(q) || q < 0 || q > 10000) throw new HttpError(400, 'bad_request', 'Quota IA invalide (0 à 10000)');
    values.ai_daily_quota = q;
  }
  await auth.putSettings(env, values);
  return overview(env, req);
}

/** Actions sur un compte. */
export async function userAction(env, req) {
  const admin = await requireAdmin(env, req);
  const body = await req.json().catch(() => ({}));
  const target = await findUser(env, body.username);
  const self = target.id === admin.id;
  const adminCount = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND disabled = 0').first()).n;

  switch (body.action) {
    case 'reset-password':
      auth.validateCredentials(target.username, body.password);
      await auth.setPassword(env, target.id, body.password);
      return { ok: true, message: `Mot de passe de ${target.username} réinitialisé` };

    case 'set-quota': {
      const q = body.quota === null || body.quota === '' ? null : parseInt(body.quota, 10);
      if (q !== null && (!Number.isFinite(q) || q < 0 || q > 10000)) throw new HttpError(400, 'bad_request', 'Quota invalide (0 à 10000, vide = défaut)');
      await env.DB.prepare('UPDATE users SET ai_quota = ? WHERE id = ?').bind(q, target.id).run();
      return { ok: true, message: q === null ? 'Quota par défaut rétabli' : `Quota IA : ${q} scans par jour` };
    }

    case 'set-admin':
      if (self && !body.value) throw new HttpError(400, 'self', 'Tu ne peux pas retirer tes propres droits');
      if (!body.value && target.is_admin && (await adminCount()) <= 1) throw new HttpError(400, 'last_admin', 'Il faut garder au moins un administrateur');
      await env.DB.prepare('UPDATE users SET is_admin = ? WHERE id = ?').bind(body.value ? 1 : 0, target.id).run();
      return { ok: true, message: body.value ? `${target.username} est administrateur` : `${target.username} n'est plus administrateur` };

    case 'set-disabled':
      if (self) throw new HttpError(400, 'self', 'Tu ne peux pas désactiver ton propre compte');
      await env.DB.batch([
        env.DB.prepare('UPDATE users SET disabled = ? WHERE id = ?').bind(body.value ? 1 : 0, target.id),
        ...(body.value ? [env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id)] : []),
      ]);
      return { ok: true, message: body.value ? `${target.username} est désactivé` : `${target.username} est réactivé` };

    case 'logout-all':
      if (self) throw new HttpError(400, 'self', 'Utilise « Se déconnecter » pour ton propre compte');
      await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id).run();
      return { ok: true, message: `${target.username} est déconnecté de tous ses appareils` };

    case 'delete':
      if (self) throw new HttpError(400, 'self', 'Tu ne peux pas supprimer ton propre compte');
      if (body.confirm !== target.username) throw new HttpError(400, 'confirm', 'Confirmation incorrecte');
      // Pas de ON DELETE CASCADE garanti dans D1 sans PRAGMA : on supprime explicitement.
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id),
        env.DB.prepare('DELETE FROM cards WHERE user_id = ?').bind(target.id),
        env.DB.prepare('DELETE FROM ai_usage WHERE user_id = ?').bind(target.id),
        env.DB.prepare('DELETE FROM users WHERE id = ?').bind(target.id),
      ]);
      return { ok: true, message: `Compte ${target.username} supprimé` };

    case 'cards': {
      const { results } = await env.DB.prepare(
        'SELECT data FROM cards WHERE user_id = ? AND deleted = 0 ORDER BY json_extract(data, \'$.setName\'), json_extract(data, \'$.name\')'
      ).bind(target.id).all();
      // Sans les photos (trop lourdes pour une liste).
      const cards = results.map((r) => {
        const e = JSON.parse(r.data);
        return { name: e.name, setName: e.setName, localId: e.localId, total: e.total, lang: e.lang, variant: e.variant,
          condition: e.condition, qty: e.qty, price: e.price, custom: !!e.custom, image: e.image?.startsWith('data:') ? null : e.image };
      });
      return { ok: true, cards };
    }

    default:
      throw new HttpError(400, 'bad_request', 'Action inconnue');
  }
}
