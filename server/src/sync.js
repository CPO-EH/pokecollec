// Synchronisation des collections : l'appli envoie ses changements et reçoit ceux faits ailleurs.
import { tx, query } from './db.js';
import { HttpError } from './http.js';
import { extractPhotos, photoKeys, deletePhotos } from './photos.js';

const MAX_OPS = 500;
const MAX_ENTRY = 100_000; // JSON d'une carte, photos sorties (les liens ne pèsent presque rien)

export async function sync(user, { ops = [], since = '' }) {
  if (!Array.isArray(ops) || ops.length > MAX_OPS) throw new HttpError(400, 'bad_request', `Au plus ${MAX_OPS} opérations`);
  const cursor = /^\d+$/.test(String(since)) ? parseInt(since, 10) : 0; // ancien curseur (date) → tout renvoyer

  // 1) Photos intégrées → stockage (avant la transaction : rien de bloquant pendant les envois).
  const prepared = [];
  for (const op of ops) {
    const uid = String(op?.uid ?? '');
    const updatedAt = String(op?.updatedAt ?? new Date().toISOString()).slice(0, 40);
    if (!uid || uid.length > 100) continue;
    if (op.op === 'put') {
      if (!op.entry || typeof op.entry !== 'object') continue;
      const entry = await extractPhotos(op.entry, user.id);
      const json = JSON.stringify(entry);
      if (json.length > MAX_ENTRY) continue;
      prepared.push({ uid, updatedAt, json, entry, del: false });
    } else if (op.op === 'del') prepared.push({ uid, updatedAt, json: null, entry: null, del: true });
  }

  // 2) Écriture : les synchronisations d'un même compte passent l'une après l'autre (curseur fiable).
  const orphans = new Set();
  const changes = await tx(async (q) => {
    await q.query('SELECT pg_advisory_xact_lock(1, $1::int)', [user.id % 2147483647]);
    for (const p of prepared) {
      const old = await q.one('SELECT data, updated_at FROM cards WHERE user_id = $1 AND uid = $2', [user.id, p.uid]);
      if (old && old.updated_at > p.updatedAt) continue; // le changement le plus récent (date côté appli) l'emporte
      await q.query(
        `INSERT INTO cards (user_id, uid, data, deleted, updated_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id, uid) DO UPDATE SET data = excluded.data, deleted = excluded.deleted,
           updated_at = excluded.updated_at, seq = nextval('cards_seq')`,
        [user.id, p.uid, p.json, p.del, p.updatedAt],
      );
      if (old?.data) {
        const kept = p.entry ? photoKeys(p.entry, user.id) : new Set();
        for (const k of photoKeys(old.data, user.id)) if (!kept.has(k)) orphans.add(k);
      }
    }
    return q.query('SELECT uid, data, deleted, updated_at, seq FROM cards WHERE user_id = $1 AND seq > $2 ORDER BY seq', [user.id, cursor]);
  });

  // 3) Photos qui ne servent plus à aucune carte du compte.
  if (orphans.size) {
    const still = await query(
      'SELECT k FROM unnest($2::text[]) AS k WHERE EXISTS (SELECT 1 FROM cards WHERE user_id = $1 AND data::text LIKE \'%\' || k || \'%\')',
      [user.id, [...orphans]]);
    still.forEach((r) => orphans.delete(r.k));
    deletePhotos(orphans);
  }

  const last = changes.length ? changes[changes.length - 1].seq : cursor;
  return {
    now: String(last),
    changes: changes.map((r) => ({ uid: r.uid, deleted: r.deleted, updatedAt: r.updated_at, entry: r.data })),
  };
}

/** Suppression complète d'un compte : cartes, photos, sessions. */
export async function deleteUserData(userId) {
  const rows = await query('SELECT data FROM cards WHERE user_id = $1 AND data IS NOT NULL', [userId]);
  const keys = new Set();
  rows.forEach((r) => photoKeys(r.data, userId).forEach((k) => keys.add(k)));
  await query('DELETE FROM users WHERE id = $1', [userId]); // sessions, cartes, jetons, usage : ON DELETE CASCADE
  await deletePhotos(keys);
}
