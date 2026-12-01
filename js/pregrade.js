// Pré-grading : estimer la note d'une carte avant de l'envoyer.
//  1) centrage mesuré sur les photos (détection des bords + réglage au doigt) ;
//  2) coins, bords et surface jugés par l'IA (recto, verso, zooms des coins) ;
//  3) note probable par société, rentabilité de l'envoi, suivi prédiction / note obtenue.
import * as db from './db.js';
import * as scanner from './scanner.js';
import * as account from './account.js';
import { openGuidedCamera } from './pregrade-cam.js';
import { $, $$, esc, money, toast, dateFr } from './ui.js';

// --- Grilles de centrage ------------------------------------------------------------------
// [note, pire côté recto max (%), pire côté verso max (%)] — ex. 55 = 55/45.
// Approximations des grilles publiées par chaque société : indicatives, à vérifier sur leur site.
export const CENTERING = {
  PSA: { label: 'PSA', half: false, grid: [[10, 55, 75], [9, 60, 90], [8, 65, 90], [7, 70, 90], [6, 80, 90], [5, 85, 90], [4, 85, 90], [3, 90, 90], [2, 90, 90], [1, 100, 100]] },
  PCA: { label: 'PCA', half: true, grid: [[10, 55, 75], [9.5, 57.5, 80], [9, 60, 90], [8.5, 62.5, 90], [8, 65, 90], [7, 70, 90], [6, 80, 90], [5, 85, 90], [3, 90, 90], [1, 100, 100]] },
  CGC: { label: 'CGC', half: true, grid: [[10, 55, 75], [9.5, 60, 80], [9, 62.5, 90], [8.5, 65, 90], [8, 70, 90], [7, 75, 90], [6, 80, 90], [5, 85, 90], [3, 90, 90], [1, 100, 100]] },
  BGS: { label: 'BGS', half: true, grid: [[10, 50, 60], [9.5, 55, 70], [9, 60, 80], [8.5, 65, 90], [8, 70, 95], [7, 75, 95], [6, 80, 100], [5, 85, 100], [1, 100, 100]] },
};
const COMPANY_KEYS = Object.keys(CENTERING);

// Coûts indicatifs (service le moins cher + envoi assuré), modifiables et mémorisés.
const DEFAULT_COSTS = { PSA: { fee: 25, ship: 15 }, PCA: { fee: 15, ship: 10 }, CGC: { fee: 20, ship: 15 }, BGS: { fee: 25, ship: 15 } };
const COSTS_KEY = 'pc-pregrade-costs';
function loadCosts() {
  try { return { ...DEFAULT_COSTS, ...JSON.parse(localStorage.getItem(COSTS_KEY) || '{}') }; } catch { return { ...DEFAULT_COSTS }; }
}
function saveCosts(c) { try { localStorage.setItem(COSTS_KEY, JSON.stringify(c)); } catch { /* stockage indisponible */ } }

/** Pire côté d'une mesure { lr, tb } (pourcentages gauche et haut) : ex. 58 pour 58/42. */
export const worstOf = (r) => (r ? Math.max(r.lr, 100 - r.lr, r.tb, 100 - r.tb) : null);
const pct = (x) => `${Math.round(x)}/${100 - Math.round(x)}`;

/** Note maximale permise par le centrage pour une société. */
// Au-delà de 90/10, c'est presque toujours une ligne mal placée (ou croisée) : on ignore cette face.
export const centOk = (r) => !!r && !r.bad && worstOf(r) < 90;

export function centeringCap(company, front, back) {
  const fw = centOk(front) ? worstOf(front) : null, bw = centOk(back) ? worstOf(back) : null;
  if (fw == null) return null;
  for (const [g, f, b] of CENTERING[company].grid) if (fw <= f + 1e-9 && (bw == null || bw <= b + 1e-9)) return g;
  return 1;
}

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const half = (x) => Math.floor(x * 2 + 1e-9) / 2;

/**
 * Notes probables : { PSA: { lo, hi, cap }, … } et le point faible.
 * `ai` : { corners, edges, surface, confidence, photo_quality }.
 */
export function predict(cent, ai) {
  if (!cent?.front || !ai) return null;
  const subs = [ai.corners, ai.edges, ai.surface].map((x) => clamp(Number(x) || 1, 1, 10));
  const min = Math.min(...subs);
  const avg = subs.reduce((a, b) => a + b, 0) / subs.length;
  const centSub = centeringCap('BGS', cent.front, cent.back) ?? 10;
  const spreadFor = (isHalf) => {
    let s = ai.confidence === 'high' ? 0 : ai.confidence === 'medium' ? (isHalf ? 0.5 : 1) : (isHalf ? 1 : 1);
    if (ai.photo_quality === 'poor') s += isHalf ? 0.5 : 1;
    return s;
  };
  const out = {};
  for (const k of COMPANY_KEYS) {
    const cap = centeringCap(k, cent.front, cent.back) ?? 10;
    let g;
    if (k === 'PSA') g = Math.floor(min + 0.3 * (avg - min) + 0.25); // PSA : le pire défaut domine, pas de demi-point
    else if (k === 'BGS') {
      const four = [centSub, ...subs];
      const mean = four.reduce((a, b) => a + b, 0) / 4;
      g = Math.min(half(mean + 0.1), Math.min(...four) + 1);
      if (g >= 10 && four.some((s) => s < 10)) g = 9.5; // Pristine 10 : tout à 10
    } else g = half(min + (k === 'CGC' ? 0.4 : 0.3) * (avg - min) + 0.15);
    g = clamp(Math.min(g, cap), 1, 10);
    const lo = clamp(g - spreadFor(CENTERING[k].half), 1, 10);
    out[k] = { lo: CENTERING[k].half ? half(lo) : Math.floor(lo), hi: g, cap };
  }
  const parts = { centrage: centSub, coins: subs[0], bords: subs[1], surface: subs[2] };
  const weak = Object.entries(parts).sort((a, b) => a[1] - b[1])[0][0];
  return { grades: out, centeringSub: centSub, weak };
}

const fmtGrade = (x) => String(x).replace('.', ',');
export const rangeLabel = (p) => (p.lo === p.hi ? fmtGrade(p.hi) : `${fmtGrade(p.lo)}–${fmtGrade(p.hi)}`);

/** Compare la prédiction à la note obtenue (carte gradée depuis) : { company, lo, hi, actual, verdict } ou null. */
export function evalVsActual(e) {
  const g = e?.grading, p = e?.gradeEval?.predicted;
  if (!g || !p) return null;
  const pr = p[g.company];
  const actual = parseFloat(String(g.grade).replace(',', '.'));
  if (!pr || Number.isNaN(actual)) return null;
  const verdict = actual < pr.lo ? 'below' : actual > pr.hi ? 'above' : 'in';
  return { company: g.company, lo: pr.lo, hi: pr.hi, actual, verdict };
}

/** Résumé court d'une évaluation enregistrée : « PSA 8–9 · PCA 9 · … ». */
export function summary(ev) {
  if (!ev?.predicted) return '';
  return COMPANY_KEYS.filter((k) => ev.predicted[k]).map((k) => `${k} ${rangeLabel(ev.predicted[k])}`).join(' · ');
}

// --- Détection des bords --------------------------------------------------------------

function smooth(a, r = 2) {
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) {
    let s = 0, n = 0;
    for (let j = Math.max(0, i - r); j <= Math.min(a.length - 1, i + r); j++) { s += a[j]; n++; }
    out[i] = s / n;
  }
  return out;
}
function argmax(a, from, to) {
  from = Math.max(0, Math.floor(from)); to = Math.min(a.length - 1, Math.ceil(to));
  let best = from;
  for (let i = from; i <= to; i++) if (a[i] > a[best]) best = i;
  return best;
}

/**
 * Premier contour net rencontré en partant de `from` vers `to` : le premier maximum local
 * qui atteint `frac` du contraste maximal de la zone (le bord, puis la fin de la bordure, avant le dessin).
 */
function firstPeak(a, from, to, frac) {
  const lo = Math.max(1, Math.floor(Math.min(from, to))), hi = Math.min(a.length - 2, Math.ceil(Math.max(from, to)));
  let max = 0;
  for (let i = lo; i <= hi; i++) max = Math.max(max, a[i]);
  if (!max) return argmax(a, lo, hi);
  const step = from <= to ? 1 : -1;
  // Le contour doit se détacher du creux qui le précède (on ignore la retombée d'un contour voisin).
  let valley = Infinity;
  for (let i = from <= to ? lo : hi; i >= lo && i <= hi; i += step) {
    valley = Math.min(valley, a[i]);
    if (a[i] - valley >= frac * max && a[i] >= a[i - 1] && a[i] >= a[i + 1]) {
      // On suit la pente jusqu'au sommet.
      let j = i;
      while (a[j + step] > a[j]) j += step;
      return j;
    }
  }
  return argmax(a, lo, hi);
}

/** Profils de contraste horizontal (par colonne) et vertical (par ligne), moyennés sur la bande centrale. */
function profiles(cnv, x0 = 0, y0 = 0, w = cnv.width, h = cnv.height) {
  const d = cnv.getContext('2d', { willReadFrequently: true }).getImageData(x0, y0, w, h).data;
  const at = (x, y) => (y * w + x) * 4;
  const diff = (i, j) => Math.abs(d[i] - d[j]) + Math.abs(d[i + 1] - d[j + 1]) + Math.abs(d[i + 2] - d[j + 2]);
  const px = new Float32Array(w), py = new Float32Array(h);
  const stepY = Math.max(1, Math.round(h / 300)), stepX = Math.max(1, Math.round(w / 300));
  for (let y = Math.floor(h * 0.3); y < h * 0.7; y += stepY) for (let x = 1; x < w - 1; x++) px[x] += diff(at(x + 1, y), at(x - 1, y));
  // Haut / bas : colonnes à 15–35 % et 65–85 % de la largeur, pour éviter le texte centré (copyright…) dans la bordure.
  for (let x = Math.floor(w * 0.15); x < w * 0.85; x += stepX) {
    if (x > w * 0.35 && x < w * 0.65) { x = Math.floor(w * 0.65); continue; }
    for (let y = 1; y < h - 1; y++) py[y] += diff(at(x, y + 1), at(x, y - 1));
  }
  return { px, py };
}

/**
 * Cherche le bord de la carte (fond → carte) puis la fin de la bordure (bordure → cadre),
 * sur l'image de travail, puis affine chaque ligne en pleine résolution. Renvoie les 8 lignes (px de `work`).
 */
export function detectBox(work, full = null, k = 1, outer = null) {
  const W = work.width, H = work.height;
  let { px, py } = profiles(work);
  px = smooth(px, 1); py = smooth(py, 1);
  // Bords connus (photo redressée) : on cherche le contour le plus net tout près ; sinon depuis les bords de l'image.
  const near = (a, v) => argmax(a, v - 5, v + 5);
  const oL = outer ? near(px, outer.oL) : firstPeak(px, 1, W * 0.3, 0.45), oR = outer ? near(px, outer.oR) : firstPeak(px, W - 2, W * 0.7, 0.45);
  const oT = outer ? near(py, outer.oT) : firstPeak(py, 1, H * 0.3, 0.45), oB = outer ? near(py, outer.oB) : firstPeak(py, H - 2, H * 0.7, 0.45);
  const cw = oR - oL, ch = oB - oT;
  // La bordure d'une carte fait environ 3 à 5 % de sa largeur : premier contour net après le bord.
  const iL = firstPeak(px, oL + cw * 0.012, oL + cw * 0.11, 0.3);
  const iR = firstPeak(px, oR - cw * 0.012, oR - cw * 0.11, 0.3);
  const iT = firstPeak(py, oT + ch * 0.009, oT + ch * 0.08, 0.3);
  const iB = firstPeak(py, oB - ch * 0.009, oB - ch * 0.08, 0.3);
  const box = { oL, oR, oT, oB, iL, iR, iT, iB };
  if (full && k < 1) refine(box, full, k);
  return box;
}

/** Affinage en pleine résolution : chaque ligne est recalée sur le contour le plus net à ± 2 px (image de travail). */
function refine(box, full, k) {
  const x0 = Math.max(0, Math.floor((box.oL - 4) / k)), x1 = Math.min(full.width, Math.ceil((box.oR + 4) / k));
  const y0 = Math.max(0, Math.floor((box.oT - 4) / k)), y1 = Math.min(full.height, Math.ceil((box.oB + 4) / k));
  if (x1 - x0 < 20 || y1 - y0 < 20) return;
  let { px, py } = profiles(full, x0, y0, x1 - x0, y1 - y0);
  px = smooth(px, 1); py = smooth(py, 1);
  const r = 1.5 / k;
  for (const n of Object.keys(box)) {
    const vert = n.endsWith('L') || n.endsWith('R');
    const a = vert ? px : py, off = vert ? x0 : y0;
    const c = box[n] / k - off;
    box[n] = (argmax(a, c - r, c + r) + off) * k;
  }
}

// --- Redressement : 4 coins de la carte, puis correction de perspective -----------------

const MIN_EDGE = 60; // contraste minimal d'un vrai bord (somme RGB sur 3 lignes)
const EDGE_FRAC = 0.2; // seuil bas : le bord fond → bordure est parfois moins marqué que le dessin (carte jaune sur fond clair)

/** Points du bord de la carte, ligne par ligne (gauche/droite) et colonne par colonne (haut/bas). */
function edgePoints(work) {
  const W = work.width, H = work.height;
  const d = work.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const at = (x, y) => (y * W + x) * 4;
  const diff = (i, j) => Math.abs(d[i] - d[j]) + Math.abs(d[i + 1] - d[j + 1]) + Math.abs(d[i + 2] - d[j + 2]);
  const pts = { L: [], R: [], T: [], B: [] };
  for (let y = Math.floor(H * 0.2); y < H * 0.8; y += Math.max(2, Math.floor(H / 70))) {
    const a = new Float32Array(W);
    for (let dy = -1; dy <= 1; dy++) for (let x = 1; x < W - 1; x++) a[x] += diff(at(x + 1, y + dy), at(x - 1, y + dy));
    const s = smooth(a, 1);
    const l = firstPeak(s, 1, W * 0.45, EDGE_FRAC), r = firstPeak(s, W - 2, W * 0.55, EDGE_FRAC);
    if (s[l] >= MIN_EDGE) pts.L.push([l, y]);
    if (s[r] >= MIN_EDGE) pts.R.push([r, y]);
  }
  for (let x = Math.floor(W * 0.2); x < W * 0.8; x += Math.max(2, Math.floor(W / 50))) {
    const a = new Float32Array(H);
    for (let dx = -1; dx <= 1; dx++) for (let y = 1; y < H - 1; y++) a[y] += diff(at(x + dx, y + 1), at(x + dx, y - 1));
    const s = smooth(a, 1);
    const t = firstPeak(s, 1, H * 0.45, EDGE_FRAC), b = firstPeak(s, H - 2, H * 0.55, EDGE_FRAC);
    if (s[t] >= MIN_EDGE) pts.T.push([x, t]);
    if (s[b] >= MIN_EDGE) pts.B.push([x, b]);
  }
  return pts;
}

/** Droite robuste u = a·v + b (moindres carrés, en écartant les points aberrants). */
function fitLine(pairs) {
  let pts = pairs;
  let a = 0, b = 0;
  for (let it = 0; it < 4 && pts.length >= 3; it++) {
    const n = pts.length;
    const sv = pts.reduce((s, p) => s + p[1], 0), su = pts.reduce((s, p) => s + p[0], 0);
    const svv = pts.reduce((s, p) => s + p[1] * p[1], 0), suv = pts.reduce((s, p) => s + p[0] * p[1], 0);
    const den = n * svv - sv * sv;
    a = den ? (n * suv - sv * su) / den : 0;
    b = (su - a * sv) / n;
    const res = pairs.map((p) => Math.abs(p[0] - (a * p[1] + b)));
    const med = [...res].sort((x, y) => x - y)[Math.floor(res.length / 2)];
    pts = pairs.filter((_, i) => res[i] <= Math.max(1.5, med * 2.5));
  }
  return { a, b, n: pts.length };
}

/** Coins (haut-gauche, haut-droit, bas-droit, bas-gauche) de la carte sur l'image de travail, ou null. */
export function detectQuad(work) {
  const p = edgePoints(work);
  const L = fitLine(p.L), R = fitLine(p.R); // x = a·y + b
  const T = fitLine(p.T.map(([x, y]) => [y, x])), B = fitLine(p.B.map(([x, y]) => [y, x])); // y = a·x + b
  const meet = (v, h) => { const x = (v.a * h.b + v.b) / (1 - v.a * h.a); return [x, h.a * x + h.b]; };
  const q = [meet(L, T), meet(R, T), meet(R, B), meet(L, B)];
  // Contrôles : assez de points alignés, carte assez grande, proportions plausibles.
  const W = work.width, H = work.height;
  const dist = (u, v) => Math.hypot(u[0] - v[0], u[1] - v[1]);
  const w = (dist(q[0], q[1]) + dist(q[3], q[2])) / 2, h = (dist(q[0], q[3]) + dist(q[1], q[2])) / 2;
  const rows = Math.floor(H * 0.6 / Math.max(2, Math.floor(H / 70))), cols = Math.floor(W * 0.6 / Math.max(2, Math.floor(W / 50)));
  const ok = [L, R].every((l) => l.n >= rows * 0.4) && [T, B].every((l) => l.n >= cols * 0.4)
    && q.every(([x, y]) => x > -W * 0.05 && x < W * 1.05 && y > -H * 0.05 && y < H * 1.05)
    && w > W * 0.3 && h > H * 0.3 && w / h > 0.55 && w / h < 0.9;
  return ok ? q : null;
}

/** Homographie qui envoie les 4 points `from` sur les 4 points `to` (matrice 3×3 à plat). */
function homography(from, to) {
  const A = [], bv = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i], [u, v] = to[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); bv.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); bv.push(v);
  }
  // Élimination de Gauss avec pivot.
  for (let c = 0; c < 8; c++) {
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [bv[c], bv[p]] = [bv[p], bv[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      bv[r] -= f * bv[c];
    }
  }
  return [...bv.map((x, i) => x / A[i][i]), 1];
}

export const CARD_W = 1000, CARD_H = Math.round(1000 * 88 / 63), CARD_PAD = 36;

/** Image redressée : la carte (coins `quad`, en px de `src`) remise à plat au format 63×88, avec une marge de fond. */
export function rectify(src, quad) {
  const OW = CARD_W + 2 * CARD_PAD, OH = CARD_H + 2 * CARD_PAD;
  const dst = [[CARD_PAD, CARD_PAD], [CARD_PAD + CARD_W, CARD_PAD], [CARD_PAD + CARD_W, CARD_PAD + CARD_H], [CARD_PAD, CARD_PAD + CARD_H]];
  const m = homography(dst, quad); // sortie → photo
  const sw = src.width, sh = src.height;
  const sd = src.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh).data;
  const out = document.createElement('canvas');
  out.width = OW; out.height = OH;
  const octx = out.getContext('2d');
  const img = octx.createImageData(OW, OH);
  const od = img.data;
  for (let v = 0; v < OH; v++) {
    for (let u = 0; u < OW; u++) {
      const z = m[6] * u + m[7] * v + 1;
      const x = (m[0] * u + m[1] * v + m[2]) / z, y = (m[3] * u + m[4] * v + m[5]) / z;
      const o = (v * OW + u) * 4;
      od[o + 3] = 255;
      if (x < 0 || y < 0 || x >= sw - 1 || y >= sh - 1) continue;
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
      for (let c = 0; c < 3; c++) {
        od[o + c] = (sd[i00 + c] * (1 - fx) + sd[i10 + c] * fx) * (1 - fy) + (sd[i01 + c] * (1 - fx) + sd[i11 + c] * fx) * fy;
      }
    }
  }
  octx.putImageData(img, 0, 0);
  return out;
}

/** Mesure : pourcentage de marge à gauche et en haut. */
export function measure(b) {
  const l = b.iL - b.oL, r = b.oR - b.iR, t = b.iT - b.oT, bo = b.oB - b.iB;
  const lr = l + r > 0 ? (100 * l) / (l + r) : 50;
  const tb = t + bo > 0 ? (100 * t) / (t + bo) : 50;
  const bad = !(l > 0 && r > 0 && t > 0 && bo > 0); // lignes croisées : bordure nulle ou négative
  return { lr: clamp(lr, 0, 100), tb: clamp(tb, 0, 100), ...(bad ? { bad } : {}) };
}

/** Mosaïque 2×2 des coins (haut-gauche, haut-droit, bas-gauche, bas-droit) pour l'IA et pour l'œil. */
function cornerMosaic(side) {
  const { full, box, k } = side;
  const b = Object.fromEntries(Object.entries(box).map(([n, v]) => [n, v / k]));
  const cw = b.oR - b.oL;
  const s = cw * 0.085, pad = cw * 0.012;
  const spots = [[b.oL - pad, b.oT - pad], [b.oR - s + pad, b.oT - pad], [b.oL - pad, b.oB - s + pad], [b.oR - s + pad, b.oB - s + pad]];
  const T = 450;
  const c = document.createElement('canvas');
  c.width = c.height = T * 2 + 6;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, c.width, c.height);
  spots.forEach(([x, y], i) => ctx.drawImage(full, x, y, s, s, (i % 2) * (T + 6), Math.floor(i / 2) * (T + 6), T, T));
  return c;
}

/** Miniature d'une face avec les défauts signalés par l'IA entourés. */
const SPOTS = {
  top_left: [0.1, 0.07], top_right: [0.9, 0.07], bottom_left: [0.1, 0.93], bottom_right: [0.9, 0.93],
  top: [0.5, 0.04], bottom: [0.5, 0.96], left: [0.04, 0.5], right: [0.96, 0.5], center: [0.5, 0.5],
};
const SEV_COLOR = { minor: '#ffcb05', moderate: '#ff9a3c', major: '#ff4d4d' };
function markedThumb(side, defects, width = 360) {
  const { work, box } = side;
  const cw = box.oR - box.oL, ch = box.oB - box.oT;
  const k = width / cw;
  const c = document.createElement('canvas');
  c.width = width;
  c.height = Math.round(ch * k);
  const ctx = c.getContext('2d');
  ctx.drawImage(work, box.oL, box.oT, cw, ch, 0, 0, c.width, c.height);
  for (const d of defects || []) {
    const [fx, fy] = SPOTS[d.location] || SPOTS.center;
    ctx.strokeStyle = SEV_COLOR[d.severity] || SEV_COLOR.minor;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(fx * c.width, fy * c.height, c.width * (d.location === 'center' ? 0.2 : 0.09), 0, Math.PI * 2);
    ctx.stroke();
  }
  return c.toDataURL('image/jpeg', 0.75);
}

// --- Éditeur des lignes de centrage -----------------------------------------------------

const VERTICAL = ['oL', 'iL', 'iR', 'oR'];
const LINE_NAMES = {
  oL: 'bord gauche', iL: 'bordure gauche (intérieur)', iR: 'bordure droite (intérieur)', oR: 'bord droit',
  oT: 'bord haut', iT: 'bordure haute (intérieur)', iB: 'bordure basse (intérieur)', oB: 'bord bas',
};

function mountEditor(root, side, onChange) {
  root.innerHTML = `
    <div class="pg-canvas-wrap"><canvas class="pg-canvas"></canvas></div>
    <div class="pg-nudge">
      <button type="button" class="btn small ghost" data-n="-1">◀ ▲</button>
      <span class="small muted pg-sel">Touche une ligne pour l'ajuster</span>
      <button type="button" class="btn small ghost" data-n="1">▶ ▼</button>
    </div>`;
  const cnv = $('canvas', root);
  const { work, box } = side;
  let sel = null, drag = false, scale = 1;
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  function draw() {
    const w = root.clientWidth || 320;
    scale = w / work.width;
    const h = work.height * scale;
    cnv.style.width = `${w}px`;
    cnv.style.height = `${h}px`;
    cnv.width = Math.round(w * dpr);
    cnv.height = Math.round(h * dpr);
    const ctx = cnv.getContext('2d');
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
    ctx.drawImage(work, 0, 0);
    const lw = 1.5 / scale;
    for (const [n, v] of Object.entries(box)) {
      const outer = n[0] === 'o';
      ctx.strokeStyle = n === sel ? '#ffffff' : outer ? '#29d3ff' : '#ff3fb4';
      ctx.lineWidth = n === sel ? lw * 2.2 : lw;
      ctx.beginPath();
      if (VERTICAL.includes(n)) { ctx.moveTo(v, 0); ctx.lineTo(v, work.height); } else { ctx.moveTo(0, v); ctx.lineTo(work.width, v); }
      ctx.stroke();
    }
    // Loupe sur la ligne sélectionnée (×4).
    if (sel) {
      const vert = VERTICAL.includes(sel);
      const cx = vert ? box[sel] : (box.oL + box.oR) / 2;
      const cy = vert ? (box.oT + box.oB) / 2 : box[sel];
      const zoom = 4, size = (work.width * 0.36);
      const src = size / zoom;
      const ox = cx < work.width / 2 ? work.width - size - 6 / scale : 6 / scale;
      const oy = cy < work.height / 2 ? work.height - size - 6 / scale : 6 / scale;
      ctx.save();
      ctx.fillStyle = '#000';
      ctx.fillRect(ox, oy, size, size);
      ctx.drawImage(work, cx - src / 2, cy - src / 2, src, src, ox, oy, size, size);
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = lw;
      ctx.strokeRect(ox, oy, size, size);
      for (const [n, v] of Object.entries(box)) {
        const isV = VERTICAL.includes(n);
        if (isV !== vert) continue;
        const p = vert ? ox + (v - (cx - src / 2)) * zoom : oy + (v - (cy - src / 2)) * zoom;
        if (p < (vert ? ox : oy) || p > (vert ? ox : oy) + size) continue;
        ctx.strokeStyle = n === sel ? '#ffffff' : n[0] === 'o' ? '#29d3ff' : '#ff3fb4';
        ctx.beginPath();
        if (vert) { ctx.moveTo(p, oy); ctx.lineTo(p, oy + size); } else { ctx.moveTo(ox, p); ctx.lineTo(ox + size, p); }
        ctx.stroke();
      }
      ctx.restore();
    }
    $('.pg-sel', root).textContent = sel ? `Ligne : ${LINE_NAMES[sel]}` : 'Touche une ligne pour l\'ajuster';
  }

  const toImg = (ev) => {
    const r = cnv.getBoundingClientRect();
    return { x: (ev.clientX - r.left) / scale, y: (ev.clientY - r.top) / scale };
  };
  const nearest = ({ x, y }) => {
    let best = null, bd = 26 / scale;
    for (const [n, v] of Object.entries(box)) {
      const dist = Math.abs((VERTICAL.includes(n) ? x : y) - v);
      if (dist < bd) { bd = dist; best = n; }
    }
    return best;
  };
  const set = (n, v) => {
    const lim = VERTICAL.includes(n) ? work.width - 1 : work.height - 1;
    box[n] = clamp(v, 0, lim);
    draw();
    onChange();
  };
  cnv.addEventListener('pointerdown', (ev) => {
    const p = toImg(ev);
    const n = nearest(p);
    if (!n) return;
    sel = n; drag = true;
    cnv.setPointerCapture(ev.pointerId);
    ev.preventDefault();
    draw();
  });
  cnv.addEventListener('pointermove', (ev) => {
    if (!drag || !sel) return;
    const p = toImg(ev);
    set(sel, VERTICAL.includes(sel) ? p.x : p.y);
  });
  const end = () => { drag = false; };
  cnv.addEventListener('pointerup', end);
  cnv.addEventListener('pointercancel', end);
  $$('[data-n]', root).forEach((b) => {
    b.onclick = () => { if (sel) set(sel, box[sel] + Number(b.dataset.n) * 0.5); else toast('Touche d\'abord une ligne sur la photo.'); };
  });
  const ro = new ResizeObserver(() => draw());
  ro.observe(root);
  draw();
}

// --- Éditeur des 4 coins (redressement) ---------------------------------------------------

const CORNER_NAMES = ['haut gauche', 'haut droit', 'bas droit', 'bas gauche'];

function mountQuadEditor(root, side, onApply, onCancel) {
  root.innerHTML = `
    <p class="muted small">Place les 4 poignées sur les coins de la carte (là où les bords se croiseraient, les coins étant arrondis).</p>
    <div class="pg-canvas-wrap"><canvas class="pg-canvas"></canvas></div>
    <div class="row pg-photo-btns">
      <button type="button" class="btn primary" data-act="ok">✓ Redresser</button>
      ${onCancel ? '<button type="button" class="btn small ghost" data-act="cancel">Annuler</button>' : ''}
    </div>`;
  const cnv = $('canvas', root);
  const img = side.origWork;
  const q = side.quad.map((p) => [...p]);
  let sel = -1, scale = 1;
  const dpr = Math.min(2, window.devicePixelRatio || 1);

  function draw() {
    const w = root.clientWidth || 320;
    scale = w / img.width;
    const h = img.height * scale;
    cnv.style.width = `${w}px`; cnv.style.height = `${h}px`;
    cnv.width = Math.round(w * dpr); cnv.height = Math.round(h * dpr);
    const ctx = cnv.getContext('2d');
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
    ctx.drawImage(img, 0, 0);
    const lw = 1.5 / scale;
    ctx.strokeStyle = '#29d3ff'; ctx.lineWidth = lw;
    ctx.beginPath();
    q.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath(); ctx.stroke();
    q.forEach(([x, y], i) => {
      ctx.beginPath();
      ctx.arc(x, y, 11 / scale, 0, Math.PI * 2);
      ctx.strokeStyle = i === sel ? '#fff' : '#29d3ff'; ctx.lineWidth = lw * 1.6; ctx.stroke();
    });
    // Loupe ×4 sur le coin déplacé.
    if (sel >= 0) {
      const [cx, cy] = q[sel];
      const zoom = 4, size = img.width * 0.38, src = size / zoom;
      const ox = cx < img.width / 2 ? img.width - size - 6 / scale : 6 / scale;
      const oy = cy < img.height / 2 ? img.height - size - 6 / scale : 6 / scale;
      ctx.fillStyle = '#000'; ctx.fillRect(ox, oy, size, size);
      ctx.drawImage(img, cx - src / 2, cy - src / 2, src, src, ox, oy, size, size);
      ctx.strokeStyle = '#fff'; ctx.lineWidth = lw; ctx.strokeRect(ox, oy, size, size);
      // Les deux bords qui partent de ce coin, et la croix au centre.
      ctx.save();
      ctx.beginPath(); ctx.rect(ox, oy, size, size); ctx.clip();
      const toZ = ([x, y]) => [ox + size / 2 + (x - cx) * zoom, oy + size / 2 + (y - cy) * zoom];
      ctx.strokeStyle = '#29d3ff';
      for (const j of [(sel + 1) % 4, (sel + 3) % 4]) {
        const a = toZ(q[sel]), b = toZ(q[j]);
        ctx.beginPath(); ctx.moveTo(...a); ctx.lineTo(...b); ctx.stroke();
      }
      ctx.strokeStyle = '#fff';
      ctx.beginPath();
      ctx.moveTo(ox + size / 2 - 8 / scale, oy + size / 2); ctx.lineTo(ox + size / 2 + 8 / scale, oy + size / 2);
      ctx.moveTo(ox + size / 2, oy + size / 2 - 8 / scale); ctx.lineTo(ox + size / 2, oy + size / 2 + 8 / scale);
      ctx.stroke();
      ctx.restore();
    }
  }
  const toImg = (ev) => { const r = cnv.getBoundingClientRect(); return [(ev.clientX - r.left) / scale, (ev.clientY - r.top) / scale]; };
  let grab = null;
  cnv.addEventListener('pointerdown', (ev) => {
    const p = toImg(ev);
    let best = -1, bd = 44 / scale;
    q.forEach((c, i) => { const dd = Math.hypot(c[0] - p[0], c[1] - p[1]); if (dd < bd) { bd = dd; best = i; } });
    if (best < 0) return;
    sel = best;
    grab = [q[best][0] - p[0], q[best][1] - p[1]]; // déplacement relatif : le doigt ne cache pas le coin
    cnv.setPointerCapture(ev.pointerId);
    ev.preventDefault();
    draw();
  });
  cnv.addEventListener('pointermove', (ev) => {
    if (!grab) return;
    const p = toImg(ev);
    q[sel] = [clamp(p[0] + grab[0], 0, img.width), clamp(p[1] + grab[1], 0, img.height)];
    draw();
  });
  const end = () => { grab = null; };
  cnv.addEventListener('pointerup', end);
  cnv.addEventListener('pointercancel', end);
  $('[data-act=ok]', root).onclick = () => { side.quad = q; onApply(); };
  if (onCancel) $('[data-act=cancel]', root).onclick = onCancel;
  new ResizeObserver(() => draw()).observe(root);
  draw();
}

/** Redresse la photo d'une face selon ses 4 coins, puis détecte les 8 lignes de centrage. */
function applyQuad(side) {
  const full = rectify(side.orig, side.quad.map(([x, y]) => [x / side.origK, y / side.origK]));
  const k = Math.min(1, 900 / Math.max(full.width, full.height));
  const work = document.createElement('canvas');
  work.width = Math.round(full.width * k);
  work.height = Math.round(full.height * k);
  work.getContext('2d').drawImage(full, 0, 0, work.width, work.height);
  const box = detectBox(work, full, k, { oL: CARD_PAD * k, oR: (CARD_PAD + CARD_W) * k, oT: CARD_PAD * k, oB: (CARD_PAD + CARD_H) * k });
  Object.assign(side, { full, work, k, box, mode: 'lines' });
}

// --- Page ------------------------------------------------------------------------------

const SIDE_LABEL = { front: 'Recto', back: 'Verso' };
const KIND = { whitening: 'Blanchiment', chip: 'Éclat', scratch: 'Rayure', dent: 'Bosse', crease: 'Pli', print_line: 'Ligne d\'impression', stain: 'Tache', other: 'Défaut' };
const LOC = {
  top_left: 'coin haut gauche', top_right: 'coin haut droit', bottom_left: 'coin bas gauche', bottom_right: 'coin bas droit',
  top: 'bord haut', bottom: 'bord bas', left: 'bord gauche', right: 'bord droit', center: 'centre',
};
const SEV = { minor: 'léger', moderate: 'moyen', major: 'important' }; // « défaut léger »

export async function render(view, uid, { aiEnabled }) {
  const e = await db.get(uid);
  if (!e) { view.innerHTML = '<section class="page"><p class="empty">Carte introuvable.</p></section>'; return; }
  const saved = e.gradeEval || null;
  const st = {
    side: 'front',
    sides: { front: null, back: null }, // { full, work, k, box }
    cent: { front: saved?.front || null, back: saved?.back || null },
    ai: saved?.ai || null,
    mosaics: {},
    costs: loadCosts(),
    roi: { company: saved?.roi?.company || (['PSA', 'PCA', 'CGC', 'BGS'].includes(e.grading?.company) ? e.grading.company : 'PSA'),
      raw: saved?.roi?.raw ?? (e.price?.currency === 'EUR' ? e.price.value : null), vHi: saved?.roi?.vHi ?? null, vLo: saved?.roi?.vLo ?? null },
  };
  const ready = (k) => (st.sides[k]?.full ? st.sides[k] : null); // face redressée et mesurée
  if (saved?.roi?.fee != null) st.costs[st.roi.company] = { fee: saved.roi.fee, ship: saved.roi.ship };

  view.innerHTML = `
    <section class="page pregrade">
      <a class="btn small ghost reel-back" href="#/collection">← Collection</a>
      <h1>📐 Pré-grading</h1>
      <p><b>${esc(e.name)}</b> <span class="muted">· ${esc(e.setName || '')} · n° ${esc(e.localId || '')}</span></p>
      ${saved ? `<p class="badge">Dernière évaluation du ${dateFr(saved.at)} : ${esc(summary(saved))}</p>` : ''}
      <p class="muted small">Estimation à partir de photos : une aide à la décision, pas une garantie.
        Carte hors sleeve, bien à plat, sur un fond uni sans rien d'autre dans le cadre (sombre pour le recto, clair pour le verso), sans reflet.
        Pas besoin d'une photo parfaitement droite : l'appli redresse la carte.</p>

      <h3>1 · Centrage</h3>
      <div class="seg pg-side">
        <button type="button" data-side="front" class="active">Recto</button>
        <button type="button" data-side="back">Verso</button>
      </div>
      <div id="pgSide"></div>
      <div id="pgCent" class="card-panel pg-cent"></div>

      <h3>2 · Coins, bords, surface (IA)</h3>
      <div id="pgAi"></div>

      <h3>3 · Note probable</h3>
      <div id="pgGrades"></div>

      <h3>4 · Ça vaut le coup de la grader ?</h3>
      <div id="pgRoi"></div>

      <button type="button" class="btn primary wide" id="pgSave">Enregistrer l'évaluation</button>
    </section>`;

  // --- Photos et lignes ---
  function drawSide() {
    const box = $('#pgSide', view);
    const s = st.sides[st.side];
    const label = SIDE_LABEL[st.side].toLowerCase();
    const inputs = `
      <div class="row pg-photo-btns">
        <button type="button" class="btn ${s ? 'small ghost' : 'primary'}" id="pgGuided">🎯 ${s ? 'Reprendre (guidé)' : 'Photo guidée du ' + label}</button>
        <label class="btn small ghost">📷 Appareil photo<input type="file" accept="image/*" capture="environment" hidden></label>
        <label class="btn small ghost">🖼️ Galerie<input type="file" accept="image/*" hidden></label>
      </div>`;
    const sideKey = st.side;
    const applied = () => {
      st.cent[sideKey] = measure(s.box);
      delete st.mosaics[sideKey];
      drawSide(); drawCent(); drawAi(); drawGrades();
    };
    if (!s) {
      box.innerHTML = `${inputs}${st.cent[st.side] ? `<p class="muted small">Mesure enregistrée ${pct(st.cent[st.side].lr)} · ${pct(st.cent[st.side].tb)}. Reprends la photo pour la refaire.</p>` : ''}`;
    } else if (s.mode === 'crop') {
      box.innerHTML = `<div class="pg-editor"></div>${inputs}`;
      mountQuadEditor($('.pg-editor', box), s, () => { applyQuad(s); applied(); },
        s.full ? () => { s.mode = 'lines'; drawSide(); } : null);
    } else {
      box.innerHTML = `<p class="muted small">Photo redressée. <span class="pg-key out"></span> bord de la carte · <span class="pg-key in"></span> fin de la bordure.
        Vérifie les 8 lignes et ajuste-les au doigt si besoin (la loupe aide).</p><div class="pg-editor"></div>
        <div class="row pg-photo-btns"><button type="button" class="btn small ghost" id="pgQuad">📐 Ajuster les 4 coins</button></div>${inputs}`;
      mountEditor($('.pg-editor', box), s, () => { st.cent[st.side] = measure(s.box); drawCent(); drawGrades(); });
      $('#pgQuad', box).onclick = () => { s.mode = 'crop'; drawSide(); };
    }
    $$('input[type=file]', box).forEach((inp) => {
      inp.onchange = async (ev) => {
        const file = ev.target.files[0];
        if (!file) return;
        loadPhoto(st.side, await scanner.fileToCanvas(file, { crop: false, max: 2400 }));
        drawSide(); drawCent(); drawAi(); drawGrades();
      };
    });
    $('#pgGuided', box).onclick = async () => {
      // Recto puis verso d'affilée si le verso n'est pas encore fait.
      const sides = st.side === 'front' && !ready('back') ? ['front', 'back'] : [st.side];
      const lastSide = await openGuidedCamera({
        sides,
        onCapture: (k, cnv) => { loadPhoto(k, cnv, { quiet: true }); },
      });
      if (lastSide) selectSide(lastSide);
      drawSide(); drawCent(); drawAi(); drawGrades();
      if (lastSide) toast(sides.length > 1 && lastSide === 'back' ? 'Recto et verso redressés et mesurés ✓' : 'Photo redressée et mesurée ✓', 'ok');
    };
  }

  /** Nouvelle photo d'une face : repère la carte, la redresse et mesure le centrage. */
  function loadPhoto(sideKey, src, { quiet = false } = {}) {
        let orig = src;
        if (Math.max(src.width, src.height) > 2400) {
          const r = 2400 / Math.max(src.width, src.height);
          orig = document.createElement('canvas');
          orig.width = Math.round(src.width * r); orig.height = Math.round(src.height * r);
          orig.getContext('2d').drawImage(src, 0, 0, orig.width, orig.height);
        }
        const origK = Math.min(1, 900 / Math.max(orig.width, orig.height));
        const origWork = document.createElement('canvas');
        origWork.width = Math.round(orig.width * origK);
        origWork.height = Math.round(orig.height * origK);
        origWork.getContext('2d').drawImage(orig, 0, 0, origWork.width, origWork.height);
        const quad = detectQuad(origWork);
        const W = origWork.width, H = origWork.height;
        const side = { orig, origWork, origK, quad: quad || [[W * 0.15, H * 0.1], [W * 0.85, H * 0.1], [W * 0.85, H * 0.9], [W * 0.15, H * 0.9]], mode: 'crop' };
        st.sides[sideKey] = side;
        delete st.mosaics[sideKey];
        if (quad) {
          applyQuad(side);
          st.cent[sideKey] = measure(side.box);
          if (!quiet) toast(sideKey === 'front' && !ready('back') ? 'Recto redressé et mesuré ✓ Passe au verso.' : 'Photo redressée et mesurée ✓', 'ok');
        } else {
          st.cent[sideKey] = null;
          toast(`${SIDE_LABEL[sideKey]} : carte mal repérée, place les 4 coins à la main.`, 'warn');
        }
  }
  function selectSide(k) {
    st.side = k;
    $$('.pg-side button', view).forEach((x) => x.classList.toggle('active', x.dataset.side === k));
  }
  $$('.pg-side button', view).forEach((b) => {
    b.onclick = () => {
      selectSide(b.dataset.side);
      drawSide();
    };
  });

  function drawCent() {
    const row = (k) => {
      const r = st.cent[k];
      if (!r) return `<div class="pg-cent-row"><b>${SIDE_LABEL[k]}</b><span class="muted">pas encore mesuré</span></div>`;
      const warn = centOk(r) ? '' : `<p class="small neg">⚠️ Mesure incohérente au ${SIDE_LABEL[k].toLowerCase()} : vérifie les 8 lignes (bleu = bord de la carte, rose = fin de la bordure, chaque rose à l’intérieur de son bleu). Cette face est ignorée pour le centrage.</p>`;
      return `<div class="pg-cent-row"><b>${SIDE_LABEL[k]}</b><span>gauche/droite <b>${pct(r.lr)}</b></span><span>haut/bas <b>${pct(r.tb)}</b></span></div>${warn}`;
    };
    const anyOk = centOk(st.cent.front) || centOk(st.cent.back);
    const caps = st.cent.front && anyOk
      ? `<p class="small">Note max permise par le centrage : ${COMPANY_KEYS.map((k) => `${k} <b>${fmtGrade(centeringCap(k, st.cent.front, st.cent.back) ?? 10)}</b>`).join(' · ')}
          ${st.cent.back ? '' : '<span class="muted">(verso non mesuré)</span>'}</p>` : '';
    $('#pgCent', view).innerHTML = row('front') + row('back') + caps;
  }

  // --- IA ---
  function drawAi() {
    const box = $('#pgAi', view);
    const canRun = !!ready('front');
    const a = st.ai;
    const sub = (label, score, notes) => `<div class="pg-sub"><small>${label}</small><strong>${a ? fmtGrade(score) : '-'}</strong>${notes ? `<p class="small muted">${esc(notes)}</p>` : ''}</div>`;
    const thumbOf = (k) => (ready(k) ? markedThumb(ready(k), (a.defects || []).filter((d) => d.side === k))
      : saved?.[k === 'front' ? 'photoFront' : 'photoBack']);
    const thumbs = a ? ['front', 'back'].map((k) => [k, thumbOf(k)]).filter(([, src]) => src)
      .map(([k, src]) => `<figure><img src="${src}" alt=""><figcaption>${SIDE_LABEL[k]}</figcaption></figure>`).join('') : '';
    const mos = Object.entries(st.mosaics).map(([k, c]) => `<figure><img src="${c.toDataURL('image/jpeg', 0.8)}" alt=""><figcaption>Coins ${SIDE_LABEL[k].toLowerCase()}</figcaption></figure>`).join('');
    box.innerHTML = `
      ${a ? `
        <div class="pg-subs">${sub('Coins', a.corners, a.corners_notes)}${sub('Bords', a.edges, a.edges_notes)}${sub('Surface', a.surface, a.surface_notes)}</div>
        <p class="small">${esc(a.summary || '')} <span class="badge ${a.confidence === 'high' ? 'ok' : a.confidence === 'low' ? 'warn' : ''}">confiance ${{ high: 'élevée', medium: 'moyenne', low: 'faible' }[a.confidence] || '?'}</span></p>
        ${a.photo_advice ? `<p class="small gem-hint">📸 ${esc(a.photo_advice)}</p>` : ''}
        ${a.defects?.length ? `<ul class="pg-defects">${a.defects.map((d) => `<li><i style="background:${SEV_COLOR[d.severity]}"></i>${KIND[d.kind] || 'Défaut'} <span class="muted">(défaut ${SEV[d.severity] || '?'})</span> · ${SIDE_LABEL[d.side].toLowerCase()}, ${LOC[d.location] || ''}${d.description ? ` : <span class="muted">${esc(d.description)}</span>` : ''}</li>`).join('')}</ul>` : '<p class="small muted">Aucun défaut repéré sur les photos.</p>'}
        ${thumbs || mos ? `<div class="pg-figs">${thumbs}${mos}</div>` : ''}` : `<p class="muted small">L'IA examine le recto, le verso et un zoom sur chaque coin. Le verso est important : c'est là que le blanchiment se voit.</p>`}
      <button type="button" class="btn ${a ? 'ghost' : 'primary'} wide" id="pgRunAi" ${canRun ? '' : 'disabled'}>✨ ${a ? 'Relancer l\'analyse' : 'Analyser avec l\'IA'}${canRun ? '' : ' (photo du recto d\'abord)'}</button>`;
    $('#pgRunAi', box).onclick = runAi;
  }

  async function runAi() {
    if (!aiEnabled()) return toast('Connecte-toi pour utiliser l\'IA.', 'warn');
    if (!ready('back') && !confirm('Pas de photo du verso : l\'analyse sera moins fiable (le blanchiment se voit surtout au verso). Continuer ?')) return;
    const btn = $('#pgRunAi', view);
    btn.disabled = true;
    btn.textContent = 'Analyse en cours… (≈ 15 s)';
    try {
      for (const k of ['front', 'back']) if (ready(k)) st.mosaics[k] = cornerMosaic(ready(k));
      const d = await scanner.pregradeAI({
        front: ready('front').full, back: ready('back')?.full,
        frontCorners: st.mosaics.front, backCorners: st.mosaics.back,
      });
      const p = d.pregrade;
      if (!p.is_card_photo) throw new Error('L\'IA ne voit pas de carte hors boîtier sur la photo.');
      // Pas de tiret cadratin dans les textes de l'IA.
      const t = (s) => String(s ?? '').replace(/\s*[—–]\s*/g, ', ').trim();
      st.ai = {
        corners: p.corners, corners_notes: t(p.corners_notes), edges: p.edges, edges_notes: t(p.edges_notes),
        surface: p.surface, surface_notes: t(p.surface_notes),
        defects: (p.defects || []).slice(0, 10).map((d) => ({ ...d, description: t(d.description) })),
        summary: t(p.summary), confidence: p.confidence, photo_quality: p.photo_quality, photo_advice: t(p.photo_advice),
        withBack: !!ready('back'),
      };
      if (d.ai?.limit) toast(`Analyse faite · IA ${d.ai.used}/${d.ai.limit} aujourd'hui`, 'ok');
    } catch (err) {
      toast(err.message, 'warn');
    }
    drawAi(); drawGrades();
  }

  // --- Notes probables ---
  let pred = null;
  function drawGrades() {
    pred = predict(st.cent, st.ai);
    const box = $('#pgGrades', view);
    if (!pred) {
      box.innerHTML = `<p class="muted small">${st.cent.front ? 'Lance l\'analyse IA pour obtenir la note probable.' : 'Commence par la photo du recto.'}</p>`;
    } else {
      const g = pred.grades;
      box.innerHTML = `
        <div class="pg-grades">${COMPANY_KEYS.map((k) => `<div class="pg-grade"><small>${k}</small><strong>${rangeLabel(g[k])}</strong>${g[k].cap < 10 && g[k].hi >= g[k].cap ? '<small class="neg">limité par le centrage</small>' : ''}</div>`).join('')}</div>
        <p class="small">Point faible : <b>${pred.weak}</b> · sous-note centrage ≈ ${fmtGrade(pred.centeringSub)} (grille BGS)</p>
        <p class="muted small">Grilles de centrage et calcul approximatifs. Les micro-rayures du holo ne se voient pas en photo : la surface est souvent surestimée.</p>`;
    }
    drawRoi();
  }

  // --- Rentabilité ---
  function drawRoi() {
    const box = $('#pgRoi', view);
    if (!pred) { box.innerHTML = '<p class="muted small">Disponible une fois la note probable calculée.</p>'; return; }
    const co = st.roi.company;
    const p = pred.grades[co];
    const cost = st.costs[co] || DEFAULT_COSTS[co];
    const q = encodeURIComponent(`${e.altName || e.name} ${e.localId || ''}`.trim());
    const qg = (g) => encodeURIComponent(`${e.altName || e.name} ${e.localId || ''} ${co} ${g}`.trim());
    const same = p.lo === p.hi;
    box.innerHTML = `
      <form class="form card-panel" id="roiForm">
        <div class="row">
          <label>Société<select class="input" name="company">${COMPANY_KEYS.map((k) => `<option ${k === co ? 'selected' : ''}>${k}</option>`).join('')}</select></label>
          <label>Valeur brute (€)<input class="input" name="raw" type="number" min="0" step="0.01" inputmode="decimal" value="${st.roi.raw ?? ''}"></label>
        </div>
        <div class="row">
          <label>Gradation (€)<input class="input" name="fee" type="number" min="0" step="0.01" inputmode="decimal" value="${cost.fee}"></label>
          <label>Envoi + assurance (€)<input class="input" name="ship" type="number" min="0" step="0.01" inputmode="decimal" value="${cost.ship}"></label>
        </div>
        <div class="row">
          <label>Valeur si ${co} ${fmtGrade(p.hi)} (€)<input class="input" name="vHi" type="number" min="0" step="0.01" inputmode="decimal" value="${st.roi.vHi ?? ''}"></label>
          ${same ? '' : `<label>Valeur si ${co} ${fmtGrade(p.lo)} (€)<input class="input" name="vLo" type="number" min="0" step="0.01" inputmode="decimal" value="${st.roi.vLo ?? ''}"></label>`}
        </div>
        <div class="links">
          <a class="btn small ghost" target="_blank" rel="noopener" href="https://www.pricecharting.com/search-products?type=prices&q=${q}">PriceCharting ↗</a>
          <a class="btn small ghost" target="_blank" rel="noopener" href="https://www.ebay.fr/sch/i.html?_nkw=${qg(p.hi)}&LH_Sold=1&LH_Complete=1">eBay vendues ${co} ${fmtGrade(p.hi)} ↗</a>
          ${same ? '' : `<a class="btn small ghost" target="_blank" rel="noopener" href="https://www.ebay.fr/sch/i.html?_nkw=${qg(p.lo)}&LH_Sold=1&LH_Complete=1">${co} ${fmtGrade(p.lo)} ↗</a>`}
        </div>
        <p class="muted small">Coûts indicatifs : mets ceux du service que tu utilises (ils sont mémorisés).</p>
        <div id="roiOut"></div>
      </form>`;
    const form = $('#roiForm', box);
    const num = (x) => (x === '' || x == null ? null : parseFloat(x));
    const compute = () => {
      const f = Object.fromEntries(new FormData(form));
      if (f.company !== st.roi.company) { st.roi.company = f.company; st.roi.vHi = st.roi.vLo = null; drawRoi(); return; }
      st.roi.raw = num(f.raw); st.roi.vHi = num(f.vHi); st.roi.vLo = same ? st.roi.vHi : num(f.vLo);
      st.costs[co] = { fee: num(f.fee) ?? 0, ship: num(f.ship) ?? 0 };
      saveCosts(st.costs);
      const out = $('#roiOut', box);
      if (st.roi.vHi == null || st.roi.vLo == null) { out.innerHTML = '<p class="muted small">Indique la valeur de la carte gradée (vois les ventes réelles avec les liens).</p>'; return; }
      // Probabilité d'avoir la note haute selon la confiance de l'IA.
      const pHi = same ? 1 : st.ai.confidence === 'high' ? 0.7 : st.ai.confidence === 'low' ? 0.4 : 0.55;
      const ev = pHi * st.roi.vHi + (1 - pHi) * st.roi.vLo;
      const costs = st.costs[co].fee + st.costs[co].ship;
      const raw = st.roi.raw || 0;
      const net = ev - raw - costs;
      const margin = Math.max(10, raw * 0.15);
      const v = net >= margin ? ['ok', '✅ Rentable'] : net >= 0 ? ['warn', '⚖️ Limite'] : ['neg', '❌ Pas rentable'];
      out.innerHTML = `
        <div class="pg-roi ${v[0]}"><strong>${v[1]}</strong>
          <span>Gain espéré <b class="${net >= 0 ? 'pos' : 'neg'}">${net >= 0 ? '+' : ''}${money(net)}</b></span></div>
        <p class="small muted">Valeur gradée espérée ${money(ev)}${same ? '' : ` (${Math.round(pHi * 100)} % de chances d'un ${fmtGrade(p.hi)})`}
          − valeur brute ${money(raw)} − frais ${money(costs)}. Il faudrait au moins ${money(raw + costs + margin)} gradée pour que ça vaille vraiment le coup.</p>`;
    };
    form.oninput = compute;
    form.onchange = compute;
    compute();
  }

  $('#pgSave', view).onclick = async () => {
    if (!st.cent.front) return toast('Mesure au moins le centrage du recto.', 'warn');
    const fresh = await db.get(uid);
    if (!fresh) return;
    const photo = (k) => (ready(k) ? markedThumb(ready(k), (st.ai?.defects || []).filter((d) => d.side === k), 300) : saved?.[k === 'front' ? 'photoFront' : 'photoBack'] || null);
    fresh.gradeEval = {
      at: new Date().toISOString(),
      front: st.cent.front, back: st.cent.back,
      ai: st.ai,
      predicted: pred?.grades || null,
      weak: pred?.weak || null,
      roi: { company: st.roi.company, raw: st.roi.raw, vHi: st.roi.vHi, vLo: st.roi.vLo, fee: st.costs[st.roi.company]?.fee, ship: st.costs[st.roi.company]?.ship },
      photoFront: photo('front'), photoBack: photo('back'),
    };
    await account.saveEntry(fresh);
    toast('Évaluation enregistrée ✓', 'ok');
    location.hash = '#/collection';
  };

  drawSide(); drawCent(); drawAi(); drawGrades();
}
