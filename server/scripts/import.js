// Import d'un export D1 (d1-export.json) dans PostgreSQL, photos comprises (sorties vers le stockage).
// À lancer une fois, dans le conteneur :   docker compose run --rm pokecollec node scripts/import.js /import/d1-export.json
// Les comptes gardent leur pseudo et leur mot de passe ; ils pourront ajouter leur email dans les réglages.
import fs from 'node:fs';
import { pool, migrate, tx } from '../src/db.js';
import { storage } from '../src/storage.js';
import { extractPhotos } from '../src/photos.js';

const file = process.argv[2];
if (!file) {
  console.error('Usage : node scripts/import.js <d1-export.json>');
  process.exit(1);
}
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
await migrate();
await storage.init();

const { rows: [{ n }] } = await pool.query('SELECT COUNT(*)::int AS n FROM users');
if (n > 0 && !process.argv.includes('--force')) {
  console.error(`La base contient déjà ${n} compte(s). Relance avec --force pour importer quand même (les pseudos existants sont ignorés).`);
  process.exit(1);
}

const iso = (s) => (s ? new Date(s) : null);
let users = 0, cards = 0, photosOut = 0;
const idMap = new Map();

for (const u of data.users) {
  const row = await tx(async (q) => q.one(
    `INSERT INTO users (username, pass_hash, salt, iterations, is_admin, disabled, ai_quota, created_at, last_seen)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT ((lower(username))) DO NOTHING RETURNING id`,
    [u.username, u.pass_hash, u.salt, u.iterations, !!u.is_admin, !!u.disabled, u.ai_quota ?? null, iso(u.created_at) ?? new Date(), iso(u.last_seen)]));
  if (row) { idMap.set(u.id, row.id); users++; }
}

for (const c of data.cards) {
  const userId = idMap.get(c.user_id);
  if (!userId) continue;
  let entry = c.data ? JSON.parse(c.data) : null;
  if (entry) {
    const before = JSON.stringify(entry).length;
    entry = await extractPhotos(entry, userId);
    if (JSON.stringify(entry).length < before) photosOut++;
  }
  await pool.query(
    `INSERT INTO cards (user_id, uid, data, deleted, updated_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, uid) DO NOTHING`,
    [userId, c.uid, entry ? JSON.stringify(entry) : null, !!c.deleted, String(c.updated_at)]);
  cards++;
  if (cards % 100 === 0) process.stdout.write(`\rcartes : ${cards}/${data.cards.length}`);
}

// Réglages repris : quota par défaut et code d'invitation (le mode d'inscription reste celui du nouveau serveur).
for (const s of data.settings || []) {
  const key = { ai_daily_quota: 'ai_free_daily', invite_code: 'invite_code' }[s.key];
  if (key && s.value != null) await pool.query('INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [key, s.value]);
}

console.log(`\nImport terminé : ${users} compte(s), ${cards} carte(s), photos sorties de ${photosOut} carte(s).`);
await pool.end();
