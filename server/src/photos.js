// Photos des cartes : l'appli les envoie dans l'entrée JSON (« data:image/jpeg;base64,… »).
// Le serveur les range dans le stockage et les remplace par un lien « /photos/u/<id>/<hash>.jpg »,
// ce qui garde la base légère quel que soit le nombre d'utilisateurs.
import { createHash } from 'node:crypto';
import { storage } from './storage.js';
import { HttpError } from './http.js';

const DATA_URL = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/;
const MAX_PHOTO = 2_000_000;
const PREFIX = '/photos/';
const TYPES = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const EXT = { jpeg: 'jpg', png: 'png', webp: 'webp' };

/** Parcourt un objet JSON et remplace chaque chaîne par `fn(chaîne)` (fn peut être asynchrone). */
async function mapStrings(v, fn) {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) return Promise.all(v.map((x) => mapStrings(x, fn)));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = await mapStrings(x, fn);
    return out;
  }
  return v;
}

/** Liens de photos présents dans une entrée (pour supprimer celles qui ne servent plus). */
export function photoKeys(entry, userId) {
  const keys = new Set();
  const own = `${PREFIX}u/${userId}/`;
  const walk = (v) => {
    if (typeof v === 'string') { if (v.startsWith(own)) keys.add(v.slice(PREFIX.length)); } else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(entry);
  return keys;
}

/** Sort les photos intégrées de l'entrée vers le stockage. */
export function extractPhotos(entry, userId) {
  return mapStrings(entry, async (s) => {
    const m = DATA_URL.exec(s);
    if (!m) return s;
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length) return s;
    if (buf.length > MAX_PHOTO) throw new HttpError(413, 'too_large', 'Photo trop lourde');
    const key = `u/${userId}/${createHash('sha256').update(buf).digest('hex').slice(0, 32)}.${EXT[m[1]]}`;
    await storage.put(key, buf, TYPES[m[1]]);
    return PREFIX + key;
  });
}

export async function deletePhotos(keys) {
  await Promise.all([...keys].map((k) => storage.del(k).catch((err) => console.warn('[photos] suppression', k, err.message))));
}

/** GET /photos/<clé> : les noms sont imprévisibles (empreinte du contenu), le lien sert de clé d'accès. */
export async function servePhoto(key, res) {
  if (!/^u\/\d+\/[a-f0-9]{32}\.(jpg|png|webp)$/.test(key)) return false;
  const obj = await storage.get(key);
  if (!obj) return false;
  const ext = key.split('.').pop();
  res.writeHead(200, {
    'Content-Type': obj.contentType || { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[ext],
    'Content-Length': obj.body.length,
    'Cache-Control': 'private, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(obj.body);
  return true;
}
