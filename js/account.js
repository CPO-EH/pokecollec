// Compte en ligne + synchronisation de la collection.
// Hors connexion (ou sans compte), tout fonctionne en local ; les changements faits
// connecté sont mis en file d'attente puis envoyés au serveur dès que possible.
import * as db from './db.js';

// lastSync = curseur du serveur (date pour l'ancien relais, numéro pour le serveur auto-hébergé) ; syncedAt = heure de la dernière synchro réussie.
const K = { session: 'pokecollec.session', outbox: 'pokecollec.outbox', lastSync: 'pokecollec.lastSync', syncedAt: 'pokecollec.syncedAt', owner: 'pokecollec.owner' };
// Appli servie par le serveur PokeCollec (auto-hébergé) : l'API est à la même adresse.
// Sur GitHub Pages (ancienne version) : relais Cloudflare.
const LEGACY_SERVER = 'https://pokecollec-ia.cpineiro.workers.dev';
export const DEFAULT_SERVER = /\.github\.io$/.test(location.hostname) ? LEGACY_SERVER : location.origin;

const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* stockage indisponible */ } };
const drop = (k) => { try { localStorage.removeItem(k); } catch { /* idem */ } };

export const server = () => (db.getSettings().aiUrl || DEFAULT_SERVER).replace(/\/+$/, '');
export const session = () => load(K.session, null);
export const isLoggedIn = () => !!session()?.token;

/** Événements : 'session' (connexion/déconnexion), 'expired' (session refusée par le serveur),
 *  'synced' (collection modifiée par la synchro), 'syncstate'. */
export const events = new EventTarget();
const emit = (type, detail) => events.dispatchEvent(new CustomEvent(type, { detail }));

export class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

export async function api(path, { method = 'GET', body, timeout = 20000 } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const s = session();
  if (s?.token) headers.Authorization = `Bearer ${s.token}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(server() + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal });
  } catch (err) {
    throw new ApiError(0, 'network', err.name === 'AbortError' ? 'Délai dépassé' : 'Serveur injoignable (hors ligne ?)');
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 404 && data.error === 'not_found' && path.startsWith('/config')) return null;
    // Session expirée ou révoquée : on se déconnecte localement, sans effacer les données.
    if (res.status === 401 && s?.token && path !== '/auth/login') {
      drop(K.session);
      emit('session', null);
      emit('expired');
    }
    const e = new ApiError(res.status, data.error, data.message || `Erreur ${res.status}`);
    e.data = data;
    throw e;
  }
  return data;
}

// --- Connexion -------------------------------------------------------------------

/** Après connexion : gère les cartes déjà présentes sur l'appareil, puis synchronise. */
async function startSession(data, { keepLocal }) {
  const owner = load(K.owner, '');
  const local = await db.getAll();
  save(K.session, { token: data.token, username: data.user.username, isAdmin: data.user.isAdmin });
  if (owner && owner.toLowerCase() !== data.user.username.toLowerCase()) {
    // Données d'un autre compte sur cet appareil : on repart de zéro.
    await db.clear();
    drop(K.outbox);
  } else if (!owner && local.length) {
    if (keepLocal) local.forEach(queuePut);
    else await db.clear();
  }
  save(K.owner, data.user.username);
  drop(K.lastSync);
  emit('session', session());
  await sync();
}

/** Nombre de cartes locales qui ne sont rattachées à aucun compte (à proposer d'importer). */
export async function unownedLocalCount() {
  return load(K.owner, '') ? 0 : (await db.getAll()).length;
}

/** Inscription : renvoie { pending, email } si l'adresse doit d'abord être confirmée. */
export async function register({ username, email, password, invite }, opts) {
  const data = await api('/auth/register', { method: 'POST', body: { username, email, password, invite } });
  if (data.pending) return data;
  await startSession(data, opts);
  return data;
}

/** Connexion avec le pseudo ou l'adresse email. */
export async function login(login, password, opts) {
  const data = await api('/auth/login', { method: 'POST', body: { login, username: login, password } });
  await startSession(data, opts);
}

// Liens reçus par email : confirmation d'adresse, nouveau mot de passe (connectent directement).
export async function verifyEmail(token) {
  const data = await api('/auth/verify', { method: 'POST', body: { token } });
  if (session()?.username?.toLowerCase() === data.user.username.toLowerCase()) return data; // changement d'adresse, déjà connecté
  await startSession(data, { keepLocal: true });
  return data;
}
export async function resetPassword(token, password) {
  const data = await api('/auth/reset', { method: 'POST', body: { token, password } });
  await startSession(data, { keepLocal: true });
  return data;
}
export const forgotPassword = (email) => api('/auth/forgot', { method: 'POST', body: { email } });
export const resendVerification = (login) => api('/auth/resend', { method: 'POST', body: { login } });
export const changeEmail = (email, password) => api('/auth/email', { method: 'POST', body: { email, password } });
export async function deleteAccount(password) {
  await api('/me/delete', { method: 'POST', body: { password } });
  drop(K.session); drop(K.outbox); drop(K.lastSync); save(K.owner, '');
  await db.clear();
  emit('session', null);
}

/** Capacités du serveur (null = ancien relais Cloudflare : pseudo + code d'invitation, pas d'offres). */
let configCache = null;
export async function serverConfig() {
  configCache ??= api('/config').catch(() => null);
  return configCache;
}
export const offers = () => api('/billing/offers');
export const checkout = (offer) => api('/billing/checkout', { method: 'POST', body: { offer } });
export const payments = () => api('/billing/history');

export async function logout() {
  await sync().catch(() => {});
  await api('/auth/logout', { method: 'POST' }).catch(() => {});
  drop(K.session);
  drop(K.outbox);
  drop(K.lastSync);
  save(K.owner, '');
  await db.clear(); // la collection reste dans le compte en ligne
  emit('session', null);
}

export const me = () => api('/me');
export const changePassword = (oldPassword, newPassword) => api('/auth/password', { method: 'POST', body: { oldPassword, newPassword } });
// Administration
export const adminOverview = (q = '') => api(`/admin/overview${q ? `?q=${encodeURIComponent(q)}` : ''}`);
export const adminOffer = (offer) => api('/admin/offer', { method: 'POST', body: offer });
export const adminServices = (values) => api('/admin/services', { method: 'POST', body: values });
export const adminTest = (what) => api('/admin/test', { method: 'POST', body: { what }, timeout: 30000 });
export const adminSettings = (values) => api('/admin/settings', { method: 'POST', body: values });
export const adminUser = (username, action, extra = {}) => api('/admin/user', { method: 'POST', body: { username, action, ...extra } });

// --- Modifications de la collection --------------------------------------------------

const outbox = () => load(K.outbox, {});
function queue(op) {
  if (!isLoggedIn()) return;
  const box = outbox();
  box[op.uid] = op; // seule la dernière modification d'une carte compte
  save(K.outbox, box);
  scheduleSync();
}
const queuePut = (entry) => queue({ op: 'put', uid: entry.uid, updatedAt: entry.updatedAt, entry });

export const pendingCount = () => Object.keys(outbox()).length;

export async function saveEntry(entry) {
  entry.updatedAt = new Date().toISOString();
  await db.put(entry);
  queuePut(entry);
  emit('changed');
}

export async function saveMany(entries) {
  const now = new Date().toISOString();
  entries.forEach((e) => { e.updatedAt ??= now; });
  await db.putMany(entries);
  entries.forEach(queuePut);
  emit('changed');
}

export async function removeEntry(uid) {
  await db.remove(uid);
  queue({ op: 'del', uid, updatedAt: new Date().toISOString() });
  emit('changed');
}

export async function removeAll() {
  const all = await db.getAll();
  await db.clear();
  const now = new Date().toISOString();
  all.forEach((e) => queue({ op: 'del', uid: e.uid, updatedAt: now }));
  emit('changed');
}

// --- Synchronisation ---------------------------------------------------------------

let syncTimer = null;
let syncing = null;
export let lastError = '';

export function scheduleSync(delay = 1500) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => sync().catch(() => {}), delay);
}

export function sync() {
  if (!isLoggedIn()) return Promise.resolve(0);
  syncing ??= doSync().finally(() => { syncing = null; });
  return syncing;
}

async function doSync() {
  emit('syncstate', 'running');
  let changed = 0;
  try {
    // 1) Envoi des modifications locales, par paquets.
    let ops = Object.values(outbox());
    let since = load(K.lastSync, '');
    do {
      const chunk = ops.slice(0, 400);
      ops = ops.slice(400);
      const res = await api('/sync', { method: 'POST', body: { ops: chunk, since } });
      // Retire de la file ce qui a été envoyé (sauf si modifié entre-temps).
      const box = outbox();
      for (const op of chunk) if (box[op.uid]?.updatedAt === op.updatedAt) delete box[op.uid];
      save(K.outbox, box);
      // 2) Application des changements venus du serveur.
      for (const c of res.changes) {
        if (box[c.uid]) continue; // modification locale plus récente en attente
        const local = await db.get(c.uid);
        if (local?.updatedAt && c.updatedAt < local.updatedAt) continue;
        if (c.deleted) {
          if (local) { await db.remove(c.uid); changed++; }
        } else if (c.entry && JSON.stringify(c.entry) !== JSON.stringify(local)) {
          await db.put(c.entry);
          changed++;
        }
      }
      since = res.now;
      save(K.lastSync, since);
    } while (ops.length);
    lastError = '';
    save(K.syncedAt, new Date().toISOString());
    emit('syncstate', 'ok');
  } catch (err) {
    lastError = err.message;
    emit('syncstate', 'error');
    throw err;
  }
  if (changed) { emit('synced', changed); emit('changed'); }
  return changed;
}

export const lastSyncAt = () => load(K.syncedAt, '');

// Synchronise au démarrage, au retour du réseau et quand l'appli revient au premier plan.
window.addEventListener('online', () => scheduleSync(500));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') scheduleSync(500);
});
