// Export de la base Cloudflare D1 (version actuelle) vers un fichier JSON, à lancer sur le poste
// où wrangler est connecté :   node server/scripts/export-d1.js  →  d1-export.json
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const workerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../worker');
const out = path.resolve(process.argv[2] || 'd1-export.json');
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function select(sql) {
  // Sous Windows (npx.cmd passe par le shell), la requête doit être entre guillemets.
  const cmd = process.platform === 'win32' ? `"${sql}"` : sql;
  const raw = execFileSync(npx, ['wrangler', 'd1', 'execute', 'pokecollec', '--remote', '--json', '--command', cmd],
    { cwd: workerDir, encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, shell: process.platform === 'win32' });
  return JSON.parse(raw.slice(raw.indexOf('[')))[0].results;
}

const data = {
  exportedAt: new Date().toISOString(),
  users: select('SELECT * FROM users'),
  settings: select('SELECT * FROM app_settings'),
  cards: [],
};
// Les cartes peuvent être lourdes (photos intégrées) : export par paquets.
const { n } = select('SELECT COUNT(*) AS n FROM cards')[0];
for (let offset = 0; offset < n; offset += 200) {
  data.cards.push(...select(`SELECT user_id, uid, data, deleted, updated_at FROM cards ORDER BY user_id, uid LIMIT 200 OFFSET ${offset}`));
  process.stdout.write(`\rcartes : ${Math.min(offset + 200, n)}/${n}`);
}
fs.writeFileSync(out, JSON.stringify(data));
console.log(`\n${data.users.length} compte(s), ${data.cards.length} carte(s) → ${out}`);
