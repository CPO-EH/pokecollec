// Compte en ligne + synchronisation de la collection.
// Hors connexion (ou sans compte), tout fonctionne en local ; les changements faits
// connecté sont mis en file d'attente puis envoyés au serveur dès que possible.
import * as db from './db.js';

const K = { session: 'pokecollec.session', outbox: 'pokecollec.outbox', lastSync: 'pokecollec.lastSync', owner: 'pokecollec.owner' };
export const DEFAULT_SERVER = 'https://pokecollec-ia.cpineiro.workers.dev';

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
    // Session expirée ou révoquée : on se déconnecte localement, sans effacer les données.
    if (res.status === 401 && s?.token && path !== '/auth/login') {
      drop(K.session);
      emit('session', null);
      emit('expired');
    }
    throw new ApiError(res.status, data.error, data.message || `Erreur ${res.status}`);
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

export async function register(username, password, invite, opts) {
  const data = await api('/auth/register', { method: 'POST', body: { username, password, invite } });
  await startSession(data, opts);
}

export async function login(username, password, opts) {
  const data = await api('/auth/login', { method: 'POST', body: { username, password } });
  await startSession(data, opts);
}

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
export const adminOverview = () => api('/admin/overview');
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
    emit('syncstate', 'ok');
  } catch (err) {
    lastError = err.message;
    emit('syncstate', 'error');
    throw err;
  }
  if (changed) { emit('synced', changed); emit('changed'); }
  return changed;
}

export const lastSyncAt = () => load(K.lastSync, '');

// Synchronise au démarrage, au retour du réseau et quand l'appli revient au premier plan.
window.addEventListener('online', () => scheduleSync(500));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') scheduleSync(500);
});
