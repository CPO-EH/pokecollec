// Clés des services (Anthropic, Mailjet) modifiables dans l'administration.
// Stockées chiffrées en base (AES-256-GCM) avec SETTINGS_KEY, qui reste dans pokecollec.env :
// une copie de la base seule ne suffit pas à les lire. Jamais renvoyées en clair à l'appli.
import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import { getSettings, putSettings } from './db.js';
import { config } from './config.js';

const PREFIX = 'enc:v1:';

function masterKey() {
  const raw = process.env.SETTINGS_KEY || '';
  if (raw.length < 32) return null;
  return createHash('sha256').update(raw).digest(); // 32 octets quelle que soit la forme (hex, base64…)
}

export const canStore = () => !!masterKey();

function encrypt(plain) {
  const key = masterKey();
  if (!key) throw new Error('SETTINGS_KEY absent');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}

function decrypt(stored) {
  const key = masterKey();
  if (!key || !stored?.startsWith(PREFIX)) return '';
  try {
    const buf = Buffer.from(stored.slice(PREFIX.length), 'base64');
    const d = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
  } catch {
    console.error('[secrets] déchiffrement impossible (SETTINGS_KEY changée ?)');
    return '';
  }
}

// Clés gérées : nom en base → valeur de secours dans pokecollec.env.
const FALLBACK = {
  anthropic_key: () => config.anthropicKey,
  mailjet_key: () => '',
  mailjet_secret: () => '',
};

/** Valeur effective d'une clé : celle de l'administration, sinon celle de pokecollec.env. */
export async function getSecret(name) {
  const s = await getSettings();
  return decrypt(s[`secret_${name}`]) || FALLBACK[name]?.() || '';
}

export async function setSecrets(values) {
  const out = {};
  for (const [name, v] of Object.entries(values)) {
    if (!(name in FALLBACK) || v === undefined) continue;
    out[`secret_${name}`] = v ? encrypt(String(v).trim()) : null; // vide = retour à la valeur de pokecollec.env
  }
  await putSettings(out);
}

const hint = (v) => (v ? `…${v.slice(-4)}` : '');

/** Ce que l'administration affiche : présence, origine et 4 derniers caractères seulement. */
export async function describe() {
  const s = await getSettings();
  const info = {};
  for (const name of Object.keys(FALLBACK)) {
    const admin = decrypt(s[`secret_${name}`]);
    const env = FALLBACK[name]();
    info[name] = { set: !!(admin || env), source: admin ? 'admin' : env ? 'env' : null, hint: hint(admin || env) };
  }
  return { canStore: canStore(), ...info };
}
