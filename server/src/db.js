// Accès PostgreSQL : pool de connexions, transactions, migrations.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { config } from './config.js';

// BIGINT (compteurs, identifiants) → nombre JS ; DATE → texte « AAAA-MM-JJ ».
pg.types.setTypeParser(20, (v) => parseInt(v, 10));
pg.types.setTypeParser(1082, (v) => v);

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.dbPoolMax, idleTimeoutMillis: 30000 });
pool.on('error', (err) => console.error('[db] connexion perdue', err.message));

/** Requête simple : renvoie les lignes. */
export const query = async (text, params = []) => (await pool.query(text, params)).rows;
export const one = async (text, params = []) => (await pool.query(text, params)).rows[0] ?? null;

/** Exécute `fn(client)` dans une transaction (annulée en cas d'erreur). */
export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn({
      query: async (t, p = []) => (await client.query(t, p)).rows,
      one: async (t, p = []) => (await client.query(t, p)).rows[0] ?? null,
    });
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Applique les fichiers de migrations/ pas encore passés (verrou : plusieurs conteneurs peuvent démarrer ensemble). */
export async function migrate() {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations');
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const done = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version));
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await fs.readFile(path.join(dir, f), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [f]);
        await client.query('COMMIT');
        console.log(`[db] migration ${f} appliquée`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${f} : ${err.message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    client.release();
  }
}

// --- Réglages de l'appli (modifiables dans l'administration) ---------------------------------

export const DEFAULT_SETTINGS = {
  registration: 'open',          // 'open' (email vérifié) | 'invite' | 'closed'
  email_verification: 'on',      // 'off' : comptes actifs dès l'inscription, sans lien à confirmer (tests, pentest)
  invite_code: '',
  ai_free_daily: '10',           // scans IA gratuits par compte et par jour
  ai_free_global_daily: '1000',  // plafond global des scans gratuits par jour (au-delà : lecture classique)
  ai_total_global_daily: '5000', // plafond absolu (gratuits + payants) : protège la facture
};

let settingsCache = null;
let settingsAt = 0;
/** Réglages (cache de 10 s, partagé par les requêtes du conteneur). */
export async function getSettings() {
  if (settingsCache && Date.now() - settingsAt < 10000) return settingsCache;
  const rows = await query('SELECT key, value FROM app_settings');
  settingsCache = { ...DEFAULT_SETTINGS, ...Object.fromEntries(rows.map((r) => [r.key, r.value])) };
  settingsAt = Date.now();
  return settingsCache;
}
export async function putSettings(values) {
  await tx(async (t) => {
    for (const [k, v] of Object.entries(values)) {
      if (v == null) await t.query('DELETE FROM app_settings WHERE key = $1', [k]);
      else await t.query('INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [k, String(v)]);
    }
  });
  settingsCache = null;
}
export const intSetting = (s, k) => {
  const n = parseInt(s[k], 10);
  return Number.isFinite(n) ? n : parseInt(DEFAULT_SETTINGS[k], 10);
};

/** Limite le nombre d'actions par clé sur une période (ex. 5 inscriptions par heure et par IP). */
export async function throttle(key, max, windowSec) {
  const since = new Date(Date.now() - windowSec * 1000);
  const { n } = await one('SELECT COUNT(*)::int AS n FROM throttle WHERE key = $1 AND at > $2', [key, since]);
  if (n >= max) return false;
  await query('INSERT INTO throttle (key) VALUES ($1)', [key]);
  return true;
}
export const clearThrottle = (key) => query('DELETE FROM throttle WHERE key = $1', [key]);

/** Ménage périodique : sessions expirées, jetons et essais anciens. */
export async function cleanup() {
  await query('DELETE FROM sessions WHERE expires_at < now()');
  await query('DELETE FROM tokens WHERE expires_at < now() - interval \'7 days\'');
  await query('DELETE FROM throttle WHERE at < now() - interval \'1 day\'');
  // Inscriptions jamais confirmées : on libère le pseudo et l'adresse au bout de 2 jours.
  await query(`DELETE FROM users u WHERE u.email_verified_at IS NULL AND u.email IS NOT NULL
    AND u.created_at < now() - interval '2 days' AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.user_id = u.id)`);
}
