// Cartes gradées : sociétés, notes, vérification des certificats, formulaire.
import { esc } from './ui.js';

/**
 * Sociétés de gradation. `cert(n)` donne l'adresse qui affiche directement le certificat,
 * `lookup` la page de recherche quand il faut saisir le numéro soi-même.
 */
export const COMPANIES = {
  PSA: { label: 'PSA', cert: (n) => `https://www.psacard.com/cert/${encodeURIComponent(n)}` },
  PCA: { label: 'PCA', cert: (n) => `https://pcagrade.com/fr/check-certification/${encodeURIComponent(n)}` },
  CGC: { label: 'CGC', cert: (n) => `https://www.cgccards.com/certlookup/${encodeURIComponent(n)}/` },
  BGS: { label: 'BGS (Beckett)', lookup: 'https://www.beckett.com/grading/card-lookup' },
  SGC: { label: 'SGC', lookup: 'https://gosgc.com/cert-code-lookup' },
  CCC: { label: 'CCC', lookup: 'https://cccgrading.com/fr/verification-carte-ccc' },
  TAG: { label: 'TAG', cert: (n) => `https://my.taggrading.com/card/${encodeURIComponent(n)}` },
  ACE: { label: 'ACE', cert: (n) => `https://acegrading.com/cert/${encodeURIComponent(n)}` },
  AGS: { label: 'AGS', cert: (n) => `https://agscard.com/card/${encodeURIComponent(n)}` },
  NXR: { label: 'NXR', lookup: 'https://nxrgrading.com/verify' }, // formulaire : saisir l'ID (ex. NXR123456)
  'Collect Aura': { label: 'Collect Aura', cert: (n) => `https://www.collectaura.com/pages/cardsteps-view-card?serialnumber=${encodeURIComponent(n)}` },
  other: { label: 'Autre', lookup: '' },
};

export const GRADES = ['10', '9.5', '9', '8.5', '8', '7.5', '7', '6.5', '6', '5.5', '5', '4.5', '4', '3.5', '3', '2.5', '2', '1.5', '1'];
export const SUBGRADES = { centering: 'Centrage', corners: 'Coins', edges: 'Bords', surface: 'Surface' };

/** « PSA 10 », « BGS 9.5 Black Label »… */
export function gradeLabel(g, { withMention = false } = {}) {
  if (!g) return '';
  const name = g.company === 'other' ? (g.companyName || 'Gradée') : (g.company === 'BGS' ? 'BGS' : g.company);
  return `${name} ${g.grade || '?'}${withMention && g.label ? ' ' + g.label : ''}`.trim();
}

/** Lien de vérification du certificat : { url, direct } ou null. */
export function certLink(g) {
  // Le QR code du slab mène directement au certificat : prioritaire.
  if (g?.qrUrl) {
    let host = '';
    try { host = new URL(g.qrUrl).hostname.replace(/^www\./, ''); } catch { /* lien invalide */ }
    return { url: g.qrUrl, direct: true, host, fromQr: true };
  }
  if (!g?.company) return null;
  const c = COMPANIES[g.company];
  if (!c) return null;
  if (c.cert && g.cert) return { url: c.cert(g.cert.trim()), direct: true };
  if (c.lookup) return { url: c.lookup, direct: false };
  return null;
}

/** Formulaire des champs de gradation (dans un <form>). `full` ajoute sous-notes, coût, date, valeur. */
export function formHtml(g = null, { full = false } = {}) {
  const v = (k) => esc(g?.[k] ?? '');
  const sub = g?.sub || {};
  return `
    <label class="check grade-toggle"><input type="checkbox" name="graded" ${g ? 'checked' : ''}> 🏅 Carte gradée (slab)</label>
    <div class="grade-fields" ${g ? '' : 'hidden'}>
      <div class="row">
        <label>Société<select class="input" name="gCompany">
          ${Object.entries(COMPANIES).map(([k, c]) => `<option value="${k}" ${g?.company === k ? 'selected' : ''}>${c.label}</option>`).join('')}
        </select></label>
        <label>Note<input class="input" name="gGrade" list="gradeList" value="${v('grade')}" inputmode="decimal" placeholder="10"></label>
      </div>
      <label class="other-company" ${g?.company === 'other' ? '' : 'hidden'}>Nom de la société<input class="input" name="gCompanyName" value="${v('companyName')}" placeholder="ex. MGC, Beckett…" autocomplete="off"></label>
      <datalist id="gradeList">${GRADES.map((x) => `<option value="${x}">`).join('')}</datalist>
      <div class="row">
        <label>Mention<input class="input" name="gLabel" value="${v('label')}" placeholder="GEM MT, Pristine…" autocomplete="off"></label>
        <label>N° de certificat<input class="input" name="gCert" value="${v('cert')}" inputmode="numeric" autocomplete="off"></label>
      </div>
      ${full ? `
      <details class="sub-grades" ${Object.values(sub).some(Boolean) ? 'open' : ''}>
        <summary>Sous-notes (BGS, CGC, TAG…)</summary>
        <div class="row">${Object.entries(SUBGRADES).map(([k, l]) => `<label>${l}<input class="input" name="gSub_${k}" value="${esc(sub[k] ?? '')}" inputmode="decimal"></label>`).join('')}</div>
      </details>
      <div class="row">
        <label>Coût de gradation (€)<input class="input" name="gCost" type="number" min="0" step="0.01" value="${v('cost')}" inputmode="decimal"></label>
        <label>Date<input class="input" name="gDate" type="date" value="${v('date')}"></label>
      </div>
      <label>Valeur estimée gradée (€)<input class="input" name="gValue" type="number" min="0" step="0.01" value="${v('value')}" inputmode="decimal" placeholder="sinon : cote de la carte non gradée"></label>` : ''}
    </div>`;
}

/** Affiche / masque les champs selon la case « Carte gradée ». */
export function bindForm(form) {
  const box = form.querySelector('.grade-fields');
  form.graded?.addEventListener('change', () => { box.hidden = !form.graded.checked; });
  const other = form.querySelector('.other-company');
  form.gCompany?.addEventListener('change', () => { other.hidden = form.gCompany.value !== 'other'; });
}

/** Lit les champs ; renvoie null si la carte n'est pas gradée. Conserve les photos existantes. */
export function readForm(form, previous = null) {
  if (!form.graded?.checked) return null;
  const f = Object.fromEntries(new FormData(form));
  const num = (x) => (x === '' || x == null ? null : parseFloat(String(x).replace(',', '.')));
  const sub = {};
  for (const k of Object.keys(SUBGRADES)) if (f[`gSub_${k}`]) sub[k] = f[`gSub_${k}`].trim();
  return {
    ...(previous || {}),
    company: f.gCompany,
    companyName: f.gCompany === 'other' ? (f.gCompanyName || '').trim() : '',
    grade: (f.gGrade || '').trim().replace(',', '.'),
    label: (f.gLabel || '').trim(),
    cert: (f.gCert || '').trim(),
    ...(f.gSub_centering !== undefined ? { sub } : {}),
    ...(f.gCost !== undefined ? { cost: num(f.gCost) } : {}),
    ...(f.gDate !== undefined ? { date: f.gDate || null } : {}),
    ...(f.gValue !== undefined ? { value: num(f.gValue) } : {}),
  };
}

/** Résultat de l'IA (lecture de l'étiquette) → données de gradation. */
export function fromSlab(s) {
  const sub = {};
  for (const k of Object.keys(SUBGRADES)) if (s.subgrades?.[k]) sub[k] = s.subgrades[k];
  return {
    company: COMPANIES[s.company] ? s.company : 'other',
    companyName: COMPANIES[s.company] && s.company !== 'other' ? '' : (s.company_name || ''),
    grade: (s.grade || '').replace(',', '.'),
    label: s.grade_label || '',
    cert: (s.cert_number || '').replace(/\s+/g, ''),
    sub,
  };
}
