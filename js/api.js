// Accès à l'API publique TCGdex (https://tcgdex.dev) : cartes, extensions, cotes.
import { server } from './account.js';

const BASE = 'https://api.tcgdex.net/v2';
const memo = new Map();

export const LANGS = {
  fr: { label: 'Français', flag: '🇫🇷' },
  en: { label: 'English', flag: '🇬🇧' },
  de: { label: 'Deutsch', flag: '🇩🇪' },
  es: { label: 'Español', flag: '🇪🇸' },
  it: { label: 'Italiano', flag: '🇮🇹' },
  pt: { label: 'Português', flag: '🇵🇹' },
  ja: { label: '日本語', flag: '🇯🇵' },
  'zh-cn': { label: '简体中文', flag: '🇨🇳' },
  'zh-tw': { label: '繁體中文', flag: '🇹🇼' },
};

export const VARIANTS = {
  normal: 'Normale',
  holo: 'Holo',
  reverse: 'Reverse',
  firstEdition: '1re édition',
};

/** Vide le cache mémoire (pour forcer la mise à jour des cotes). */
export const clearCache = () => memo.clear();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Requête TCGdex, réessayée en cas de coupure réseau ou de serveur saturé (fréquent en 4G sur iPhone). */
async function fetchJson(url, options) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(url, options);
      if (r.status === 404) return null;
      if ((r.status === 429 || r.status >= 500) && attempt < 2) { await wait(600 * (attempt + 1)); continue; }
      if (!r.ok) throw new Error(`TCGdex HTTP ${r.status}`);
      return await r.json();
    } catch (err) {
      if (attempt >= 2 || /^TCGdex HTTP/.test(err.message)) throw new Error(`Connexion à la base de cartes impossible (${err.message}). Réessaie dans un instant.`);
      await wait(600 * (attempt + 1));
    }
  }
}

async function get(path) {
  if (memo.has(path)) return memo.get(path);
  const p = fetchJson(BASE + path);
  memo.set(path, p);
  p.catch(() => memo.delete(path));
  return p;
}

// Les cartes TCG Pocket (jeu mobile) n'existent pas en physique : on les écarte.
const isPocket = (c) => /\/tcgp\//.test(c.image || c.symbol || c.logo || '') || /^(A\d|P-A|B\d)/.test(c.id);

export async function getSets(lang) {
  const sets = (await get(`/${lang}/sets`)) || [];
  return sets.filter((s) => !isPocket(s));
}
export const getSet = (lang, id) => get(`/${lang}/sets/${encodeURIComponent(id)}`);

/** Séries (époques) avec leurs extensions, de la plus récente à la plus ancienne. */
export async function getSeriesWithSets(lang) {
  const list = ((await get(`/${lang}/series`)) || []).filter((s) => s.id !== 'tcgp');
  const details = await Promise.all(list.map((s) => get(`/${lang}/series/${encodeURIComponent(s.id)}`).catch(() => null)));
  return details
    .filter((d) => d?.sets?.length)
    .map((d) => ({ ...d, sets: d.sets.filter((s) => !isPocket(s)) }))
    .sort((a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || ''));
}
export const getCard = (lang, id) => get(`/${lang}/cards/${encodeURIComponent(id)}`);

/** Fiche relue à la source, pour une cote à jour : ni mémoire, ni copie hors ligne (échoue sans réseau). */
export async function getFreshCard(lang, id) {
  const path = `/${lang}/cards/${encodeURIComponent(id)}`;
  const card = await fetchJson(BASE + path, { cache: 'reload' });
  if (card) memo.set(path, Promise.resolve(card));
  return card;
}

export async function searchCards(lang, name, limit = 0) {
  const q = `/${lang}/cards?name=${encodeURIComponent(name)}${limit ? `&pagination:itemsPerPage=${limit}` : ''}`;
  const res = (await get(q)) || [];
  return res.filter((c) => !isPocket(c));
}

export async function setName(lang, setId) {
  const sets = await getSets(lang).catch(() => []);
  return sets.find((s) => s.id === setId)?.name ?? setId;
}

export const setIdOf = (cardId) => cardId.slice(0, cardId.lastIndexOf('-'));

export function img(base, quality = 'low') {
  if (!base) return 'icons/icon.svg';
  if (base.startsWith('data:')) return base; // photo d'une carte ajoutée manuellement
  if (base.startsWith('/photos/')) return server() + base; // photo rangée sur le serveur
  return `${base}/${quality}.webp`;
}

// --- Identification d'une carte à partir du texte reconnu -----------------

export function normalize(s) {
  // NFKC d'abord : « ＶＭＡＸ » (pleine chasse, fréquent en japonais) → « VMAX ».
  return (s || '').normalize('NFKC').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9぀-ヿ一-龯]/g, '');
}

function similarity(a, b) {
  a = normalize(a); b = normalize(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.85;
  const d = levenshtein(a, b);
  return 1 - d / Math.max(a.length, b.length);
}

function levenshtein(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

// Ères de la plus récente à la plus ancienne : à égalité, la carte la plus récente est privilégiée.
const ERAS = ['me', 'sv', 'swsh', 'sm', 'xy', 'bw', 'col', 'hgss', 'pl', 'dp', 'ex', 'pop', 'ecard', 'neo', 'gym', 'base', 'lc'];
function eraRank(setId) {
  const i = ERAS.findIndex((p) => new RegExp(`^${p}\\d`, 'i').test(setId));
  return i < 0 ? 0 : ERAS.length - i;
}

/** Trie des cartes de la plus récente à la plus ancienne (approximation par ère). */
export const sortRecent = (list) => [...list].sort((a, b) => eraRank(setIdOf(b.id)) - eraRank(setIdOf(a.id)));

const sameNumber = (localId, n) => parseInt(localId, 10) === n || String(localId).toLowerCase() === String(n).toLowerCase();

/**
 * Retrouve les cartes candidates à partir du nom, du numéro et du total de l'extension.
 * Exemple : { lang: 'fr', name: 'Fouinar', number: '136', total: '189' }
 */
export async function identify({ lang, name, number, total, setCode }) {
  // Japonais / chinois : pas d'espaces dans les noms (« リザードンVMAX »), caractères pleine chasse normalisés.
  const cjk = lang === 'ja' || lang.startsWith('zh');
  name = String(name ?? '').normalize('NFKC').trim();
  if (cjk) name = name.replace(/\s+/g, '');
  // Numéro classique (« 77 ») ou code promo (« SWSH050 », « SVP085 »).
  const raw = String(number ?? '').normalize('NFKC').trim().replace(/^#/, '');
  const n = /^\d+$/.test(raw) ? parseInt(raw, 10) : null;
  const numOk = (c) => (n != null ? sameNumber(c.localId, n) : String(c.localId).toLowerCase() === raw.toLowerCase());
  const t = total ? parseInt(String(total).normalize('NFKC'), 10) : null;
  const allSets = await getSets(lang);

  // 0) Code d'extension imprimé (« SV4a », « S12a », « SM12a ») : en japonais c'est l'identifiant TCGdex.
  // On retire la marque de régulation éventuellement lue avec (« D S4a », « sm12a B »).
  const code = String(setCode ?? '').normalize('NFKC').trim()
    .replace(/^[A-I]\s+(?=\S{2,})/, '').replace(/\s+[A-I]$/, '').replace(/\s+/g, '').toLowerCase();
  const codeSet = code ? allSets.find((s) => s.id.toLowerCase() === code) : null;
  let setInfo = null;
  if (codeSet) {
    if (raw) {
      const ids = [...new Set([raw, n != null ? String(n).padStart(3, '0') : null, n != null ? String(n) : null].filter(Boolean))];
      for (const lid of ids) {
        const card = await getCard(lang, `${codeSet.id}-${lid}`).catch(() => null);
        if (card) return [card];
      }
    }
    const detail = await getSet(lang, codeSet.id).catch(() => null);
    setInfo = { set: codeSet, empty: !detail?.cards?.length };
  }

  let sets = codeSet ? [codeSet] : t ? allSets.filter((s) => s.cardCount?.official === t || s.cardCount?.total === t) : [];
  // Total mal lu (ex. « 19 » au lieu de « 191 ») : on élargit aux totaux qui commencent pareil.
  if (!codeSet && t && t < 100) sets = sets.concat(allSets.filter((s) => s.cardCount?.official >= 100 && String(s.cardCount.official).startsWith(String(t))));
  const setIds = new Set(sets.map((s) => s.id));
  let results = [];

  // 1) Recherche par nom (nom complet, mots les plus longs, puis sans la dernière lettre souvent mal lue),
  //    avec les deux formes d'apostrophe (la base écrit « Feunard d’Alola »).
  const tries = [];
  if (name && name.length >= (cjk ? 2 : 3)) {
    const full = name;
    tries.push(full);
    // Sans le suffixe (« リザードンVMAX » → « リザードン ») : la base écrit parfois le suffixe autrement.
    const base = full.replace(/[\s-]*(ex|EX|GX|VMAX|VSTAR|V-UNION|V|BREAK|LV\.X|☆|δ)$/u, '');
    if (!cjk) {
      const words = full.split(/\s+/).filter((w) => w.length >= 4).sort((a, b) => b.length - a.length).slice(0, 2);
      tries.push(...words.filter((w) => w !== full));
      words.filter((w) => w.length >= 5).forEach((w) => tries.push(w.slice(0, -1)));
    }
    if (base !== full && base.length >= 2) tries.push(base);
  }
  const variants = tries.flatMap((q) => [q, q.replace(/'/g, '’'), q.replace(/’/g, "'")]);
  let named = []; // cartes portant ce nom (sans tenir compte du numéro)
  for (const q of [...new Set(variants)]) {
    const found = await searchCards(lang, q).catch(() => []);
    if (found.length && !named.length) named = found;
    // Un mot isolé (« Alola ») ne suffit pas : le nom doit vraiment ressembler à celui lu.
    let exact = (raw ? found.filter(numOk) : found).filter((c) => !name || similarity(c.name, name) >= 0.6);
    if (setIds.size) {
      const inSet = exact.filter((c) => setIds.has(setIdOf(c.id)));
      if (inSet.length || raw) exact = inSet.length ? inSet : exact;
    }
    if (exact.length) { results = exact; break; }
  }

  // 2) Nom et numéro ne concordent pas (l'un des deux est mal lu) : on propose
  //    les cartes du bon nom dans la bonne série ET la carte n° N de cette série.
  if (!results.length) {
    const candidates = [];
    if (named.length && setIds.size) candidates.push(...named.filter((c) => setIds.has(setIdOf(c.id))));
    if (n != null && sets.length) {
      const details = await Promise.all(sets.slice(0, 15).map((s) => getSet(lang, s.id).catch(() => null)));
      for (const d of details) for (const c of d?.cards || []) if (sameNumber(c.localId, n)) candidates.push(c);
    }
    // 3) Toutes les cartes portant ce nom, à choisir : seules si rien d'autre, sinon en plus quand
    //    aucun candidat ne ressemble au nom lu (le n°/total est alors probablement mal lu).
    if (!candidates.length || (name && named.length && !candidates.some((c) => similarity(c.name, name) >= 0.6))) candidates.push(...named);
    const seen = new Set();
    results = candidates.filter((c) => !seen.has(c.id) && seen.add(c.id));
  }

  // Tri : nom le plus proche d'abord (le nom est plus fiable que le numéro), puis numéro et série, puis récence.
  const score = (c) => (name ? similarity(c.name, name) : 0) +
    (raw && numOk(c) ? 0.3 : 0) + (setIds.has(setIdOf(c.id)) ? 0.2 : 0) + eraRank(setIdOf(c.id)) / 1000;
  results.sort((a, b) => score(b) - score(a));
  const out = results.slice(0, 40);
  // L'extension est connue mais la carte n'y est pas (beaucoup d'extensions japonaises sont vides dans TCGdex) :
  // les résultats ne sont alors que des cartes approchantes d'autres extensions.
  if (setInfo && !out.some((c) => setIdOf(c.id) === setInfo.set.id)) out.setInfo = setInfo;
  return out;
}

// --- Cotes -----------------------------------------------------------------

/** Prix de référence d'une carte pour une variante (Cardmarket € prioritaire, sinon TCGplayer $). */
export function priceOf(card, variant = 'normal') {
  const p = card?.pricing;
  const cm = p?.cardmarket;
  if (cm) {
    const v = variant === 'reverse'
      ? cm['trend-holo'] ?? cm['avg30-holo'] ?? cm.trend ?? cm.avg
      : cm.trend ?? cm.avg30 ?? cm.avg;
    if (v != null) return { value: v, currency: 'EUR', source: 'Cardmarket', updated: cm.updated };
  }
  const tp = p?.tcgplayer;
  if (tp) {
    const keys = {
      normal: ['normal', 'holofoil'],
      holo: ['holofoil', 'normal'],
      reverse: ['reverse-holofoil', 'holofoil', 'normal'],
      firstEdition: ['1stEditionHolofoil', '1stEditionNormal', 'holofoil'],
    }[variant] || ['normal'];
    for (const k of keys) {
      const v = tp[k]?.marketPrice ?? tp[k]?.midPrice;
      if (v != null) return { value: v, currency: 'USD', source: 'TCGplayer', updated: tp.updated };
    }
  }
  return null;
}

export function availableVariants(card) {
  const v = card?.variants || {};
  const list = Object.keys(VARIANTS).filter((k) => v[k]);
  return list.length ? list : ['normal'];
}

// --- Cartes chinoises : Gem Pack (宝石包, codes CBB1C…CBB6C) et liens de vérification ------

/** Numéro de volume d'un Gem Pack chinois à partir du code d'extension (« CBB6C » → 6), sinon null. */
export function gemPackVolume(setCode) {
  const m = /^CBB(\d+)C$/i.exec(String(setCode || '').trim());
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Numérotation Gem Pack : chaque Pokémon a 7 cartes, imprimées « groupe position/07 ».
 * Accepte « 13 07 » (+ total 07), « 1307 » (+ total 07 ou vide) ou « 13-07 ».
 * @returns {{group: number, pos: number} | null}
 */
export function parseGemNumber(number, total) {
  const n = String(number || '').trim();
  const t = String(total || '').trim();
  if (t && parseInt(t, 10) !== 7) return null;
  const m = /^(\d{1,2})[\s-]+0?([1-7])$/.exec(n) || /^(\d{1,2})0([1-7])$/.exec(n);
  return m ? { group: parseInt(m[1], 10), pos: parseInt(m[2], 10) } : null;
}

/** Rareté probable selon la position dans le groupe (1-2 C, 3-4 U, 5 R, 6 RR, 7 IR). */
export const GEM_RARITY = ['', 'Commune', 'Commune', 'Peu commune', 'Peu commune', 'Rare', 'Double rare', 'Illustration rare'];

/** Lien de recherche de prix PriceCharting (ventes eBay, en $) pour une carte chinoise. */
export function priceChartingUrl(e) {
  const vol = gemPackVolume(e.setCode || e.setName);
  const parts = ['pokemon chinese'];
  if (vol) parts.push(vol === 1 ? 'gem pack' : `gem pack ${vol}`);
  else if (e.setCode || e.setName) parts.push(e.setCode || e.setName);
  if (e.altName) parts.push(e.altName);
  if (e.gem) parts.push(String(e.gem.group * 100 + e.gem.pos));
  else if (e.localId) parts.push(String(e.localId));
  return `https://www.pricecharting.com/search-products?type=prices&q=${encodeURIComponent(parts.join(' '))}`;
}

/** Page de la série Gem Pack sur PriceCharting (toutes les cartes et leurs prix). */
export function priceChartingGemSetUrl(vol) {
  return `https://www.pricecharting.com/console/pokemon-chinese-gem-pack${vol > 1 ? '-' + vol : ''}`;
}

export const KADO_CN_URL = 'https://www.kado.hk/database/cn';

export function cardmarketUrl(card, lang) {
  const site = ['fr', 'de', 'es', 'it'].includes(lang) ? lang : 'en';
  const q = `${card.name} ${card.localId ?? ''}`.trim();
  return `https://www.cardmarket.com/${site}/Pokemon/Products/Search?searchString=${encodeURIComponent(q)}`;
}
