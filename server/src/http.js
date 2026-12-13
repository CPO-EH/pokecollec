// Petits outils HTTP communs.
import { timingSafeEqual } from 'node:crypto';
import { config } from './config.js';

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Lit le corps JSON d'une requête, avec une taille maximale. */
export function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'too_large', 'Requête trop volumineuse'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_request', 'JSON invalide');
  }
}

const fromProxy = (req) => {
  if (!config.proxySecret) return false;
  const got = Buffer.from(String(req.headers['x-proxy-secret'] || ''));
  const want = Buffer.from(config.proxySecret);
  return got.length === want.length && timingSafeEqual(got, want);
};

/**
 * Adresse IP du client. X-Forwarded-For n'est utilisé que pour une requête passée par HAProxy
 * (secret partagé) ; HAProxy le remplace par l'adresse réelle du visiteur (CF-Connecting-IP).
 */
export function clientIp(req) {
  if (fromProxy(req)) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean).pop();
    if (fwd) return fwd;
  }
  return String(req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
}

export function bearer(req) {
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/);
  return m ? m[1] : null;
}
