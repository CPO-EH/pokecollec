// PokeCollec auto-hébergé : sert l'appli (fichiers statiques) et l'API, derrière HAProxy.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { config } from './config.js';
import { pool, migrate, cleanup, query, getSettings } from './db.js';
import { HttpError, readJson, readBody } from './http.js';
import { storage } from './storage.js';
import { servePhoto } from './photos.js';
import * as auth from './auth.js';
import * as ai from './ai.js';
import * as billing from './billing.js';
import * as admin from './admin.js';
import { sync, deleteUserData } from './sync.js';
import { getSecret } from './secrets.js';

const IMAGE_BODY_LIMIT = 12_000_000; // pré-grading : jusqu'à 6 images

const me = async (user) => ({
  user: { id: user.id, username: user.username, isAdmin: user.isAdmin, email: user.email || null, emailVerified: !!user.email_verified_at },
  ai: await ai.status(user),
});

// Routes de l'API : « MÉTHODE /chemin » → (req, ctx) => réponse JSON.
const routes = {
  'POST /auth/register': async (req) => auth.register(req, await readJson(req)),
  'POST /auth/login': async (req) => auth.login(req, await readJson(req)),
  'POST /auth/verify': async (req) => auth.verifyEmail(await readJson(req)),
  'POST /auth/resend': async (req) => auth.resendVerification(req, await readJson(req)),
  'POST /auth/forgot': async (req) => auth.forgotPassword(req, await readJson(req)),
  'POST /auth/reset': async (req) => auth.resetPassword(await readJson(req)),
  'POST /auth/logout': async (req) => { await auth.logout(await auth.authenticate(req)); return { ok: true }; },
  'POST /auth/password': async (req) => {
    const user = await auth.authenticate(req);
    await auth.changePassword(user, await readJson(req));
    return { ok: true };
  },
  'POST /auth/email': async (req) => auth.requestEmailChange(req, await auth.authenticate(req), await readJson(req)),

  // Capacités du serveur, lues par l'appli pour adapter ses écrans (inscription, offres).
  'GET /config': async () => {
    const s = await getSettings();
    return { emailAuth: true, registration: s.registration, payable: !!config.stripe.secretKey, ai: !!(await getSecret('anthropic_key')) };
  },
  'GET /me': async (req) => me(await auth.authenticate(req)),
  // Suppression de son propre compte (cartes et photos comprises).
  'POST /me/delete': async (req) => {
    const user = await auth.authenticate(req);
    const { password } = await readJson(req);
    await auth.checkPassword(user, password);
    if (user.isAdmin && (await query('SELECT 1 FROM users WHERE is_admin AND id <> $1 LIMIT 1', [user.id])).length === 0) {
      throw new HttpError(400, 'last_admin', 'Tu es le seul administrateur : nomme quelqu’un d’autre avant de supprimer ton compte');
    }
    await deleteUserData(user.id);
    return { ok: true };
  },

  'POST /sync': async (req) => sync(await auth.authenticate(req), await readJson(req, 8_000_000)),
  'POST /identify': async (req) => ai.identify(await auth.authenticate(req), await readJson(req, IMAGE_BODY_LIMIT)),

  'GET /billing/offers': async () => billing.offers(),
  'POST /billing/checkout': async (req) => billing.checkout(await auth.authenticate(req), await readJson(req)),
  'GET /billing/history': async (req) => ({ payments: await billing.history(await auth.authenticate(req)) }),
  'POST /billing/webhook': async (req) => billing.webhook(await readBody(req, 1_000_000), req.headers['stripe-signature']),

  'GET /admin/overview': async (req, { url }) => admin.overview(await auth.authenticate(req), { q: url.searchParams.get('q') || '' }),
  'POST /admin/settings': async (req) => admin.updateSettings(await auth.authenticate(req), await readJson(req)),
  'POST /admin/user': async (req) => admin.userAction(await auth.authenticate(req), await readJson(req)),
  'POST /admin/offer': async (req) => admin.saveOffer(await auth.authenticate(req), await readJson(req)),
  'POST /admin/services': async (req) => admin.saveServices(await auth.authenticate(req), await readJson(req)),
  'POST /admin/test': async (req) => admin.testService(await auth.authenticate(req), await readJson(req)),

  'GET /healthz': async () => { await query('SELECT 1'); return { ok: true }; },
};

// --- Fichiers de l'appli -----------------------------------------------------------------------

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};
// Seuls ces fichiers et dossiers de l'appli sont publics (jamais server/, worker/, .git…).
const PUBLIC = /^\/(index\.html|manifest\.webmanifest|sw\.js|(css|js|icons)\/[A-Za-z0-9._-]+)$/;
const gzCache = new Map();

async function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  if (!PUBLIC.test(pathname)) return false;
  const file = path.join(config.publicDir, pathname);
  let st;
  try { st = await fs.stat(file); } catch { return false; }
  if (!st.isFile()) return false;
  const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const type = TYPES[path.extname(file)] || 'application/octet-stream';
  const headers = {
    'Content-Type': type, ETag: etag, 'Cache-Control': 'no-cache', // le service worker gère le hors-ligne
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin',
    ...(pathname === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : {}),
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return true; }
  let body = await fs.readFile(file);
  if (/text|javascript|json|svg|manifest/.test(type) && /\bgzip\b/.test(req.headers['accept-encoding'] || '') && body.length > 1024) {
    const k = `${file}:${etag}`;
    if (!gzCache.has(k)) gzCache.set(k, zlib.gzipSync(body));
    body = gzCache.get(k);
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

// --- Serveur -----------------------------------------------------------------------------------

function corsHeaders(req) {
  const origin = req.headers.origin || '';
  if (!origin || !config.allowedOrigins.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Max-Age': '86400', Vary: 'Origin',
  };
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  const cors = corsHeaders(req);
  const json = (status, data) => {
    const body = JSON.stringify(data);
    res.writeHead(status, { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }

  // L'API répond aussi sous /api/… (pratique pour une règle HAProxy dédiée).
  const apiPath = url.pathname.startsWith('/api/') ? url.pathname.slice(4) : url.pathname;
  const handler = routes[`${req.method} ${apiPath}`];
  try {
    if (handler) return json(200, await handler(req, { url }));
    if (req.method === 'GET' && apiPath.startsWith('/photos/') && (await servePhoto(apiPath.slice(8), res))) return;
    if ((req.method === 'GET' || req.method === 'HEAD') && (await serveStatic(req, res, url.pathname))) return;
    json(404, { error: 'not_found', message: 'Introuvable' });
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.code, message: err.message, ...err.extra });
    console.error(`[api] ${req.method} ${url.pathname}`, err);
    if (!res.headersSent) json(500, { error: 'internal', message: 'Erreur interne' });
  }
}

async function start() {
  await migrate();
  if (process.argv.includes('--migrate-only')) { await pool.end(); return; }
  await storage.init();
  const server = http.createServer((req, res) => { handle(req, res); });
  server.requestTimeout = 120000;
  server.headersTimeout = 30000;
  server.keepAliveTimeout = 65000; // > délai d'inactivité de HAProxy
  server.listen(config.port, config.host, () => console.log(`[pokecollec] prêt sur ${config.host}:${config.port} (${config.appUrl})`));

  const timer = setInterval(() => cleanup().catch((e) => console.warn('[cleanup]', e.message)), 3600_000);
  cleanup().catch(() => {});

  const stop = (sig) => {
    console.log(`[pokecollec] ${sig} : arrêt propre`);
    clearInterval(timer);
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 10000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

start().catch((err) => {
  console.error('[pokecollec] démarrage impossible :', err.message);
  process.exit(1);
});

export { handle };
