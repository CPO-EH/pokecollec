// API PokeCollec (Cloudflare Worker + base D1) :
//   comptes, synchronisation des collections, lecture des cartes par IA avec quota quotidien.
import * as auth from './auth.js';
import { HttpError } from './auth.js';
import { readCard } from './identify.js';

const MAX_OPS = 500; // opérations de synchronisation par requête
const MAX_ENTRY = 150_000; // taille max d'une carte (JSON, photo miniature incluse pour les cartes manuelles)
const nowIso = () => new Date().toISOString();
const today = () => nowIso().slice(0, 10);

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'bad_request', 'JSON invalide');
  }
}

async function aiStatus(env, user) {
  const limit = user.isAdmin ? null : parseInt(env.AI_DAILY_QUOTA || '50', 10);
  const row = await env.DB.prepare('SELECT count FROM ai_usage WHERE user_id = ? AND day = ?').bind(user.id, today()).first();
  return { used: row?.count ?? 0, limit };
}

const routes = {
  'POST /auth/register': async (env, req) => auth.register(env, await readJson(req)),
  'POST /auth/login': async (env, req) => auth.login(env, await readJson(req)),

  'POST /auth/logout': async (env, req) => {
    await auth.logout(env, await auth.authenticate(env, req));
    return { ok: true };
  },

  'GET /me': async (env, req) => {
    const user = await auth.authenticate(env, req);
    return { user: { id: user.id, username: user.username, isAdmin: user.isAdmin }, ai: await aiStatus(env, user) };
  },

  'POST /auth/password': async (env, req) => {
    const user = await auth.authenticate(env, req);
    await auth.changePassword(env, user, await readJson(req));
    return { ok: true };
  },

  // Administrateur : réinitialiser le mot de passe d'un autre compte.
  'POST /admin/reset-password': async (env, req) => {
    const user = await auth.authenticate(env, req);
    if (!user.isAdmin) throw new HttpError(403, 'forbidden', 'Réservé à l\'administrateur');
    const { username, password } = await readJson(req);
    auth.validateCredentials(username, password);
    const target = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
    if (!target) throw new HttpError(404, 'not_found', 'Compte introuvable');
    await auth.setPassword(env, target.id, password);
    return { ok: true };
  },

  'GET /admin/users': async (env, req) => {
    const user = await auth.authenticate(env, req);
    if (!user.isAdmin) throw new HttpError(403, 'forbidden', 'Réservé à l\'administrateur');
    const { results } = await env.DB.prepare(
      `SELECT u.username, u.is_admin, u.created_at,
         (SELECT COUNT(*) FROM cards c WHERE c.user_id = u.id AND c.deleted = 0) AS cards,
         (SELECT count FROM ai_usage a WHERE a.user_id = u.id AND a.day = ?) AS ai_today
       FROM users u ORDER BY u.created_at`
    ).bind(today()).all();
    return { users: results };
  },

  // Synchronisation : envoie les changements locaux, reçoit ceux faits ailleurs depuis `since`.
  'POST /sync': async (env, req) => {
    const user = await auth.authenticate(env, req);
    const { ops = [], since = '' } = await readJson(req);
    if (!Array.isArray(ops) || ops.length > MAX_OPS) throw new HttpError(400, 'bad_request', `Au plus ${MAX_OPS} opérations`);
    const stamp = nowIso();
    const stmts = [];
    for (const op of ops) {
      const uid = String(op?.uid ?? '');
      const updatedAt = String(op?.updatedAt ?? stamp);
      if (!uid || uid.length > 100) continue;
      let data = null;
      if (op.op === 'put') {
        data = JSON.stringify(op.entry ?? null);
        if (!op.entry || data.length > MAX_ENTRY) continue;
      } else if (op.op !== 'del') continue;
      // Le changement le plus récent (date côté appli) l'emporte.
      stmts.push(env.DB.prepare(
        `INSERT INTO cards (user_id, uid, data, deleted, updated_at, synced_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, uid) DO UPDATE SET data = excluded.data, deleted = excluded.deleted,
           updated_at = excluded.updated_at, synced_at = excluded.synced_at
         WHERE excluded.updated_at >= cards.updated_at`
      ).bind(user.id, uid, data, op.op === 'del' ? 1 : 0, updatedAt, stamp));
    }
    if (stmts.length) await env.DB.batch(stmts);

    // Changements à renvoyer (y compris ceux qu'on vient d'écrire : sans risque, ils sont identiques).
    const { results } = await env.DB.prepare(
      'SELECT uid, data, deleted, updated_at FROM cards WHERE user_id = ? AND synced_at > ? ORDER BY synced_at'
    ).bind(user.id, String(since || '')).all();
    return {
      now: stamp,
      changes: results.map((r) => ({ uid: r.uid, deleted: !!r.deleted, updatedAt: r.updated_at, entry: r.data ? JSON.parse(r.data) : null })),
    };
  },

  'POST /identify': async (env, req) => {
    const user = await auth.authenticate(env, req);
    const quota = await aiStatus(env, user);
    if (quota.limit != null && quota.used >= quota.limit) {
      throw new HttpError(429, 'quota', `Quota IA du jour atteint (${quota.limit} scans). Lecture classique en attendant demain.`);
    }
    const { image } = await readJson(req);
    const result = await readCard(env, image);
    await env.DB.prepare(
      `INSERT INTO ai_usage (user_id, day, count) VALUES (?, ?, 1)
       ON CONFLICT (user_id, day) DO UPDATE SET count = count + 1`
    ).bind(user.id, today()).run();
    return { ...result, ai: { used: quota.used + 1, limit: quota.limit } };
  },
};

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0] || '',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const handler = routes[`${request.method} ${new URL(request.url).pathname}`];
    if (!handler) return json({ error: 'not_found', message: 'Route inconnue' }, 404);
    try {
      return json(await handler(env, request));
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.code, message: err.message }, err.status);
      console.error(err);
      return json({ error: 'internal', message: 'Erreur interne' }, 500);
    }
  },
};
