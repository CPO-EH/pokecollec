// Caméra + reconnaissance de texte (OCR Tesseract.js) pour identifier une carte.
import { api } from './account.js';

const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const CARD_RATIO = 63 / 88; // largeur / hauteur d'une carte

let stream = null;
export let lastCameraError = '';

export const hasLiveStream = () => !!stream && stream.getVideoTracks().some((t) => t.readyState === 'live');

function playBlocked(cause) {
  const e = new Error('Touchez pour activer la caméra');
  e.name = 'PlayBlocked';
  lastCameraError = cause ? `${cause.name || ''} ${cause.message || ''}`.trim() : 'lecture bloquée';
  return e;
}

/**
 * Lance la lecture de la vidéo. Sur iPhone, play() doit être appelé directement
 * (sans attendre loadedmetadata, qui n'arrive parfois qu'après play()) ; on borne
 * l'attente pour ne jamais rester bloqué.
 */
export async function playVideo(video) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(playBlocked({ name: 'Timeout' })), 4000); });
  try {
    await Promise.race([video.play(), timeout]);
  } catch (err) {
    throw err.name === 'PlayBlocked' ? err : playBlocked(err);
  } finally {
    clearTimeout(timer);
  }
}

export async function startCamera(video, { width = 1920, height = 1080 } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Caméra indisponible (HTTPS requis).');
  lastCameraError = '';
  // Flux déjà actif sur cette vidéo : il suffit de relancer la lecture.
  if (hasLiveStream() && video.srcObject === stream) {
    await playVideo(video);
    return stream.getVideoTracks()[0];
  }
  stopCamera();
  // Attributs indispensables sur iPhone pour afficher le flux dans la page, posés AVANT srcObject.
  video.muted = true;
  video.defaultMuted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.setAttribute('muted', '');
  video.setAttribute('autoplay', '');
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: width }, height: { ideal: height } },
    });
  } catch (err) {
    lastCameraError = `${err.name} ${err.message}`;
    if (err.name === 'NotAllowedError' || err.name === 'SecurityError') throw err;
    // Contraintes refusées par certains téléphones : on retente au plus simple.
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
  }
  video.srcObject = stream;
  await playVideo(video);
  // Mise au point continue si le téléphone le permet.
  const track = stream.getVideoTracks()[0];
  const caps = track.getCapabilities?.() || {};
  if (caps.focusMode?.includes('continuous')) track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
  return track;
}

export function stopCamera() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
}

export async function setTorch(on) {
  const track = stream?.getVideoTracks()[0];
  if (!track?.getCapabilities?.().torch) return false;
  await track.applyConstraints({ advanced: [{ torch: on }] });
  return true;
}

/** Capture toute l'image de la caméra (pour un slab, plus grand que le cadre d'une carte). */
export function captureFull(video) {
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  return canvas;
}

/** Capture la zone du cadre (élément `frame` superposé à la vidéo) dans un canvas. */
export function captureFrame(video, frame) {
  const vr = video.getBoundingClientRect();
  const fr = frame.getBoundingClientRect();
  const vw = video.videoWidth, vh = video.videoHeight;
  // La vidéo est affichée en object-fit: cover → calcul de l'échelle et du décalage.
  const scale = Math.max(vr.width / vw, vr.height / vh);
  const offX = (vw * scale - vr.width) / 2;
  const offY = (vh * scale - vr.height) / 2;
  const sx = (fr.left - vr.left + offX) / scale;
  const sy = (fr.top - vr.top + offY) / scale;
  const sw = fr.width / scale;
  const sh = fr.height / scale;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(sw);
  canvas.height = Math.round(sh);
  canvas.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** Charge une photo importée ; si elle est plus large qu'une carte, on garde la zone centrale. */
export async function fileToCanvas(file, { crop = true, max = 1600 } = {}) {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(async () => {
    const im = new Image();
    im.src = URL.createObjectURL(file);
    await im.decode();
    return im;
  });
  const w = bmp.width, h = bmp.height;
  let sw = w, sh = h;
  if (crop && w / h > CARD_RATIO * 1.25) sw = h * CARD_RATIO;
  else if (crop && w / h < CARD_RATIO / 1.25) sh = w / CARD_RATIO;
  const canvas = document.createElement('canvas');
  const k = Math.min(1, max / Math.max(sw, sh));
  canvas.width = Math.round(sw * k);
  canvas.height = Math.round(sh * k);
  canvas.getContext('2d').drawImage(bmp, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** Découpe une bande horizontale (fractions de hauteur), agrandie et en niveaux de gris. */
function band(src, y0, y1, targetW = 1400, x0 = 0, x1 = 1) {
  const sy = src.height * y0, sh = src.height * (y1 - y0);
  const sx = src.width * x0, sw = src.width * (x1 - x0);
  const k = targetW / sw;
  const c = document.createElement('canvas');
  c.width = targetW;
  c.height = Math.round(sh * k);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  let min = 255, max = 0;
  for (let i = 0; i < d.length; i += 4) {
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    d[i] = g;
    if (g < min) min = g;
    if (g > max) max = g;
  }
  const range = Math.max(1, max - min);
  for (let i = 0; i < d.length; i += 4) {
    const g = ((d[i] - min) * 255) / range;
    d[i] = d[i + 1] = d[i + 2] = g;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// --- Reconnaissance par IA (Claude via le relais) -----------------------------

/** Réduit l'image (côté le plus long ≤ max px) et la renvoie en JPEG base64, sans préfixe. */
export function toJpegBase64(src, max = 1000, quality = 0.85) {
  const k = Math.min(1, max / Math.max(src.width, src.height));
  const c = document.createElement('canvas');
  c.width = Math.round(src.width * k);
  c.height = Math.round(src.height * k);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', quality).split(',')[1];
}

// --- QR code des slabs (mène à la page du certificat) --------------------------------------

const JSQR_URL = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';
let jsqrPromise = null;

function loadJsQR() {
  if (window.jsQR) return Promise.resolve(window.jsQR);
  jsqrPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = JSQR_URL;
    s.onload = () => resolve(window.jsQR);
    s.onerror = () => { jsqrPromise = null; reject(new Error('Lecteur de QR code indisponible (connexion ?)')); };
    document.head.append(s);
  });
  return jsqrPromise;
}

/**
 * Cherche un QR code dans l'image (entière, puis par moitiés agrandies : le QR est souvent petit
 * sur l'étiquette). Renvoie le texte du QR code, ou null.
 */
export async function decodeQR(src) {
  const jsQR = await loadJsQR();
  const tryRegion = (x0, y0, x1, y1, maxSide) => {
    const sw = src.width * (x1 - x0), sh = src.height * (y1 - y0);
    const k = Math.min(1, maxSide / Math.max(sw, sh)) || 1;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(sw * k));
    c.height = Math.max(1, Math.round(sh * k));
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(src, src.width * x0, src.height * y0, sw, sh, 0, 0, c.width, c.height);
    const img = ctx.getImageData(0, 0, c.width, c.height);
    return jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' })?.data || null;
  };
  const regions = [
    [0, 0, 1, 1, 1000],
    [0, 0, 1, 0.4, 1400], // haut (étiquette)
    [0, 0.6, 1, 1, 1400], // bas (verso)
    [0, 0, 0.6, 0.5, 1400], [0.4, 0, 1, 0.5, 1400],
    [0, 0.5, 0.6, 1, 1400], [0.4, 0.5, 1, 1, 1400],
  ];
  for (const r of regions) {
    const text = tryRegion(...r);
    if (text) return text.trim();
  }
  return null;
}

/** Garde uniquement un lien web (http/https) d'un QR code. */
export function qrLink(text) {
  if (!text) return null;
  let t = String(text).trim();
  // Certains slabs (ex. NXR) encodent l'adresse sans « https:// » : « nxrgrading.com/… ».
  if (!/^[a-z][a-z0-9+.-]*:/i.test(t) && /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?([/?#]|$)/i.test(t)) t = `https://${t}`;
  try {
    const u = new URL(t);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * Carte gradée : l'IA lit l'étiquette du slab (société, note, certificat) et la carte.
 * @returns {Promise<{slab: object, ai: {used, limit}}>}
 */
export async function recognizeSlab(canvas) {
  const data = await api('/identify', { method: 'POST', body: { image: toJpegBase64(canvas, 1200), mode: 'slab' }, timeout: 30000 });
  if (!data.slab?.is_graded_slab) throw new Error('Pas de slab de gradation détecté sur la photo');
  return data;
}

/**
 * Pré-grading : l'IA juge coins, bords et surface. `images` : { front, back?, frontCorners?, backCorners? } (canvas).
 */
export async function pregradeAI(images) {
  const body = { mode: 'pregrade', images: {} };
  for (const [k, c] of Object.entries(images)) if (c) body.images[k] = toJpegBase64(c, k.endsWith('Corners') ? 900 : 1400, 0.88);
  return api('/identify', { method: 'POST', body, timeout: 90000 });
}

/**
 * Envoie la photo au serveur (compte connecté), qui la fait lire par Claude.
 * @returns {Promise<{name, number, total, lang, altName, setCode, confidence, source, ai}>}
 */
export async function recognizeAI(canvas) {
  const data = await api('/identify', { method: 'POST', body: { image: toJpegBase64(canvas) }, timeout: 30000 });
  const c = data.card;
  if (!c.is_pokemon_card) throw new Error('Ce n\'est pas une carte Pokémon, d\'après l\'IA');
  const num = String(c.number || '').trim();
  return {
    name: c.name || '',
    altName: c.english_name || '',
    number: /^\d+$/.test(num) ? String(parseInt(num, 10)) : num,
    total: /^\d+$/.test(c.total || '') ? String(parseInt(c.total, 10)) : '',
    setCode: c.set_code || '',
    lang: c.language === 'other' ? null : c.language,
    confidence: c.confidence,
    source: 'ia',
    ai: data.ai, // { used, limit } : scans IA du jour
    text: '',
  };
}

// --- Tesseract -------------------------------------------------------------

let workerPromise = null;
let workerLangs = '';
let progressHandler = null;

function loadScript(src) {
  if (window.Tesseract) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Impossible de charger le moteur OCR (connexion ?)'));
    document.head.append(s);
  });
}

async function getWorker(langs) {
  const key = langs.join('+');
  if (workerPromise && workerLangs === key) return workerPromise;
  if (workerPromise) (await workerPromise.catch(() => null))?.terminate();
  await loadScript(TESSERACT_URL);
  workerLangs = key;
  workerPromise = window.Tesseract.createWorker(langs, 1, {
    logger: (m) => progressHandler?.(m),
  });
  workerPromise.catch(() => { workerPromise = null; });
  return workerPromise;
}

/** Précharge le moteur OCR en tâche de fond. */
export function warmUp(langs) {
  getWorker(langs).catch(() => {});
}

// --- Analyse du texte ------------------------------------------------------

const LANG_KEYWORDS = {
  fr: ['faiblesse', 'resistance', 'retraite', 'talent', 'niveau', 'evolue', 'dresseur', 'pv', 'illus'],
  en: ['weakness', 'resistance', 'retreat', 'ability', 'stage', 'evolves', 'basic', 'trainer', 'hp'],
  de: ['schwache', 'resistenz', 'ruckzug', 'fahigkeit', 'phase', 'entwickelt', 'basis', 'trainer', 'kp'],
  es: ['debilidad', 'resistencia', 'retirada', 'habilidad', 'fase', 'evoluciona', 'basico', 'entrenador', 'ps'],
  it: ['debolezza', 'resistenza', 'ritirata', 'abilita', 'fase', 'evolve', 'base', 'allenatore', 'ps'],
  pt: ['fraqueza', 'resistencia', 'recuo', 'habilidade', 'estagio', 'evolui', 'basico', 'treinador', 'ps'],
};

export function detectLanguage(text) {
  if (/[぀-ヿ]{2,}/.test(text)) return 'ja';
  const words = new Set(
    text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().split(/[^a-z]+/).filter(Boolean)
  );
  let best = null, bestScore = 0;
  for (const [lang, kws] of Object.entries(LANG_KEYWORDS)) {
    const score = kws.reduce((acc, k) => acc + (words.has(k) ? (k.length <= 3 ? 1 : 2) : 0), 0);
    if (score > bestScore) { best = lang; bestScore = score; }
  }
  return bestScore >= 2 ? best : null;
}

const STOP = new Set([
  'base', 'basic', 'de', 'niveau', 'stage', 'phase', 'fase', 'basico', 'basis', 'estagio', 'evolue', 'evolves',
  'from', 'evolution', 'pv', 'hp', 'kp', 'ps', 'pokemon', 'trainer', 'dresseur', 'supporter', 'objet', 'item',
  'stade', 'stadium', 'energie', 'energy', 'tera', 'ex', 'gx', 'vmax', 'vstar', 'v', 'illus', 'en', 'of', 'du',
  'restaure', 'restored', 'outil', 'tool', 'mega', 'break', 'prism', 'star', 'lv', 'niv',
]);

// Suffixes qui font partie du nom (Dracaufeu-ex, Pikachu V…) : gardés s'ils suivent un nom.
const SUFFIX = new Set(['ex', 'gx', 'v', 'vmax', 'vstar', 'break']);
const plain = (w) => w.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function cleanName(line) {
  const tokens = (line || '')
    .replace(/(\p{L})\s*[&€@]\s*[xX](?!\p{L})/gu, '$1 ex') // « ex » stylisé souvent lu « &X »
    .replace(/[^\p{L}\s'’.-]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''))
    .filter(Boolean);
  const words = [];
  for (const w of tokens) {
    const p = plain(w);
    if (words.length && SUFFIX.has(p)) { words.push(p === 'ex' ? 'ex' : w.toUpperCase()); break; }
    if (w.length >= 3 && /\p{L}{3}/u.test(w) && !STOP.has(p.replace(/[.-]$/, ''))) words.push(w);
    if (words.length === 3) break;
  }
  return words.join(' ');
}

function pickName(data) {
  const lines = (data.lines || []).filter((l) => /\p{L}{3}/u.test(l.text) && l.confidence > 30);
  if (lines.length) {
    // Le nom est le texte le plus grand en haut de la carte.
    const sorted = [...lines].sort((a, b) => (b.bbox.y1 - b.bbox.y0) - (a.bbox.y1 - a.bbox.y0));
    for (const l of sorted) {
      const n = cleanName(l.text);
      if (n.length >= 3) return n;
    }
  }
  for (const l of (data.text || '').split('\n')) {
    const n = cleanName(l);
    if (n.length >= 3) return n;
  }
  return '';
}

export function parseNumber(text) {
  const t = (text || '').replace(/[Oo](?=\d)|(?<=\d)[Oo]/g, '0').replace(/[Il](?=\d{2})/g, '1');
  const m = t.match(/(\d{1,3})\s*[\/|]\s*(\d{2,3})(?!\d)/);
  if (m) return { number: String(parseInt(m[1], 10)), total: String(parseInt(m[2], 10)) };
  const promo = t.match(/\b(SVP|SWSH|SM|XY|BW|DP|HGSS)\s?-?(\d{1,3})\b/i);
  if (promo) return { number: String(parseInt(promo[2], 10)), total: '', promo: promo[1].toUpperCase() };
  return { number: '', total: '' };
}

/**
 * Lit une carte : nom (bandeau du haut), numéro et langue (bas de carte).
 * @returns {Promise<{name, number, total, lang, text}>}
 */
export async function recognize(canvas, ocrLangs, onProgress) {
  progressHandler = onProgress;
  const worker = await getWorker(ocrLangs);
  onProgress?.({ status: 'lecture du nom', progress: 0.1 });
  const top = await worker.recognize(band(canvas, 0, 0.16));
  onProgress?.({ status: 'lecture du numéro', progress: 0.5 });
  const bottom = await worker.recognize(band(canvas, 0.74, 1));
  let text = `${top.data.text}\n${bottom.data.text}`;
  let num = parseNumber(bottom.data.text);
  let name = pickName(top.data);

  // Numéro trop petit (cartes full art…) : zoom sur les coins bas gauche puis droit.
  for (const [x0, x1] of [[0, 0.6], [0.4, 1]]) {
    if (num.number) break;
    onProgress?.({ status: 'zoom sur le numéro', progress: 0.65 });
    const zoom = await worker.recognize(band(canvas, 0.89, 1, 1600, x0, x1));
    text += `
${zoom.data.text}`;
    num = parseNumber(zoom.data.text);
  }

  if (!num.number || !name) {
    // Cadrage imparfait : on relit la carte entière.
    onProgress?.({ status: 'lecture complète', progress: 0.75 });
    const full = await worker.recognize(band(canvas, 0, 1, 1200));
    text += `\n${full.data.text}`;
    if (!num.number) num = parseNumber(full.data.text);
    if (!name) name = pickName(full.data);
  }
  onProgress?.({ status: 'terminé', progress: 1 });
  progressHandler = null;
  return { name, ...num, lang: detectLanguage(text), text };
}
