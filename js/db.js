// Stockage local de la collection (IndexedDB) et des réglages (localStorage).
const DB_NAME = 'pokecollec';
const STORE = 'cards';
let dbPromise;

function openDb() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: 'uid' });
      store.createIndex('cardId', 'cardId');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function run(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
  });
}

export const getAll = () => run('readonly', (s) => s.getAll());
export const get = (uid) => run('readonly', (s) => s.get(uid));
export const put = (item) => run('readwrite', (s) => s.put(item));
export const remove = (uid) => run('readwrite', (s) => s.delete(uid));
export const clear = () => run('readwrite', (s) => s.clear());
export async function putMany(items) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const s = tx.objectStore(STORE);
    items.forEach((i) => s.put(i));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function uid() {
  return crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const DEFAULT_SETTINGS = { cardLang: 'fr', ocrLangs: ['fra', 'eng'], aiUrl: 'https://pokecollec-ia.cpineiro.workers.dev', aiToken: '' };
export function getSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('pokecollec.settings') || '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
export function saveSettings(s) {
  try { localStorage.setItem('pokecollec.settings', JSON.stringify(s)); } catch { /* stockage indisponible */ }
}
