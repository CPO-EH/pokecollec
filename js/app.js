import * as api from './api.js';
import * as db from './db.js';
import * as scanner from './scanner.js';
import * as account from './account.js';
import * as grading from './grading.js';
import * as pregrade from './pregrade.js';
import { $, $$, esc, money, dateFr, toast, openSheet, closeSheet } from './ui.js';

const view = $('#view');
let settings = db.getSettings();
let leaveView = null;

const OCR_LANGS = { fra: 'Français', eng: 'Anglais', deu: 'Allemand', spa: 'Espagnol', ita: 'Italien', por: 'Portugais', jpn: 'Japonais', chi_sim: 'Chinois simplifié', chi_tra: 'Chinois traditionnel' };
const CONDITIONS = { MT: 'Mint', NM: 'Near Mint', EX: 'Excellent', GD: 'Good', LP: 'Light Played', PL: 'Played', PO: 'Poor' };

const langOptions = (selected, withAuto = false) =>
  (withAuto ? `<option value="">Auto</option>` : '') +
  Object.entries(api.LANGS).map(([k, v]) => `<option value="${k}" ${k === selected ? 'selected' : ''}>${v.flag} ${v.label}</option>`).join('');

// --- Routeur -----------------------------------------------------------------

const routes = { scan: renderScan, search: renderSearch, collection: renderCollection, settings: renderSettings, admin: renderAdmin, series: renderSeries, serie: renderSerieView,
  pregrade: (uid) => pregrade.render(view, uid, { aiEnabled }), verify: renderVerify, reset: renderReset, offers: renderOffers };

function route() {
  // #/serie/fr/sv03.5 → name = 'serie', params = ['fr', 'sv03.5']
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const name = (parts[0] || 'scan').split('?')[0];
  const params = parts.slice(1);
  leaveView?.();
  leaveView = null;
  closeSheet();
  const tab = { admin: 'settings', serie: 'series', pregrade: 'collection', verify: 'settings', reset: 'settings', offers: 'settings' }[name] || name;
  $$('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  view.scrollTop = 0;
  window.scrollTo(0, 0);
  (routes[name] || renderScan)(...params);
}
window.addEventListener('hashchange', route);

// --- Scanner -------------------------------------------------------------------

function renderScan() {
  view.innerHTML = `
    <section class="scan">
      <div class="cam">
        <video autoplay playsinline muted></video>
        <div class="frame"><i></i><i></i><i></i><i></i></div>
        <p class="cam-hint">Placez la carte dans le cadre, bien à plat et éclairée</p>
        <button class="torch cam-torch" title="Lampe" aria-label="Lampe">
          <svg viewBox="0 0 24 24"><path d="M9 2h6l-1 7h4l-8 13 2-9H8z"/></svg>
        </button>
        <div class="cam-msg" hidden></div>
      </div>
      <div class="scan-actions">
        <label class="btn ghost round" title="Choisir une photo de la galerie" aria-label="Galerie">
          <svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-8 8"/></svg>
          <input type="file" accept="image/*" hidden>
        </label>
        <button class="shutter" aria-label="Scanner la carte"></button>
        <label class="btn ghost round" title="Prendre une photo avec l'appareil photo du téléphone" aria-label="Appareil photo">
          <svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>
          <input type="file" accept="image/*" capture="environment" hidden>
        </label>
      </div>
      <p class="muted small center-text">Galerie · Scanner · Appareil photo du téléphone</p>
      <div class="seg seg-scan">
        <button type="button" data-mode="card" class="${scanMode === 'card' ? 'active' : ''}">Carte</button>
        <button type="button" data-mode="slab" class="${scanMode === 'slab' ? 'active' : ''}">🏅 Carte gradée (slab)</button>
      </div>
      <div class="row center muted small">
        Langue de la carte :
        <select class="input inline" id="scanLang">${langOptions('', true)}</select>
      </div>
      <div id="scanResult"></div>
    </section>`;

  const video = $('video', view);
  const msg = $('.cam-msg', view);
  $$('.seg-scan button', view).forEach((b) => {
    b.onclick = () => {
      scanMode = b.dataset.mode;
      $$('.seg-scan button', view).forEach((x) => x.classList.toggle('active', x === b));
      if (scanMode === 'slab' && !aiEnabled()) toast('Connecte-toi pour que l\'IA lise l\'étiquette du slab.', 'warn');
    };
  });
  let torchOn = false;

  // Message superposé à la zone caméra ; un toucher (geste utilisateur) relance la caméra.
  const showMsg = (html) => {
    msg.hidden = false;
    msg.innerHTML = html;
  };
  // État technique affiché en petit, pour diagnostiquer un téléphone récalcitrant.
  const diag = () => `<small class="diag">flux ${scanner.hasLiveStream() ? 'actif' : 'absent'} · vidéo ${video.readyState} · ${video.videoWidth}×${video.videoHeight}${video.paused ? ' · en pause' : ''}${scanner.lastCameraError ? ' · ' + esc(scanner.lastCameraError) : ''}</small>`;
  const tapToStart = (text = 'Touchez ici pour activer la caméra') =>
    showMsg(`<button class="btn primary" id="camStart">📷 ${esc(text)}</button>
      <small>Ou utilisez l'appareil photo du téléphone (bouton de droite).</small>${diag()}`);

  let watchdog;
  const isShowing = () => video.videoWidth > 0 && !video.paused;
  function armWatchdog() {
    clearTimeout(watchdog);
    // Si aucune image n'arrive, on propose de toucher pour démarrer.
    watchdog = setTimeout(() => {
      if (document.body.contains(video) && !isShowing()) tapToStart();
    }, 3000);
  }
  video.addEventListener('playing', () => { msg.hidden = true; clearTimeout(watchdog); });

  async function start() {
    msg.hidden = true;
    armWatchdog();
    try {
      await scanner.startCamera(video);
    } catch (err) {
      clearTimeout(watchdog);
      if (err.name === 'PlayBlocked') return tapToStart();
      if (err.name === 'NotAllowedError') {
        return showMsg(`<b>Accès à la caméra refusé</b><small>Sur iPhone : Réglages › Safari › Appareil photo › Autoriser (ou « aA » dans la barre d'adresse › Réglages du site web), puis</small>
          <button class="btn primary" id="camStart">Réessayer</button>
          <small>Ou utilisez l'appareil photo du téléphone (bouton de droite).</small>`);
      }
      return showMsg(`<b>Caméra indisponible</b><small>${esc(err.message)}</small>
        <button class="btn ghost" id="camStart">Réessayer</button>
        <small>Utilisez l'appareil photo du téléphone (bouton de droite).</small>${diag()}`);
    }
  }
  msg.onclick = (e) => {
    if (!e.target.closest('#camStart')) return;
    msg.hidden = true;
    if (scanner.hasLiveStream() && video.srcObject) {
      // play() appelé directement dans le geste : c'est ce qu'exige Safari.
      video.play().catch(() => start());
      armWatchdog();
    } else start();
  };
  start();

  // L'iPhone coupe la caméra quand l'app passe en arrière-plan : on la relance au retour
  // (sans l'arrêter nous-mêmes, la demande d'autorisation pouvant masquer la page).
  const onVisible = () => {
    if (document.visibilityState === 'visible' && document.body.contains(video) && !isShowing()) start();
  };
  document.addEventListener('visibilitychange', onVisible);
  scanner.warmUp(settings.ocrLangs);
  leaveView = () => {
    clearTimeout(watchdog);
    scanner.stopCamera();
    document.removeEventListener('visibilitychange', onVisible);
  };

  $('.shutter', view).onclick = () => {
    if (!video.videoWidth || video.paused) {
      tapToStart();
      return toast('Caméra non active : touchez la zone caméra ou utilisez l\'appareil photo.', 'warn');
    }
    // Slab : on garde toute l'image (le boîtier et son étiquette dépassent le cadre d'une carte).
    const canvas = scanMode === 'slab' ? scanner.captureFull(video) : scanner.captureFrame(video, $('.frame', view));
    flash();
    analyse(canvas);
  };
  $$('input[type=file]', view).forEach((input) => {
    input.onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      analyse(await scanner.fileToCanvas(file, { crop: scanMode !== 'slab' }));
      e.target.value = '';
    };
  });
  $('.torch', view).onclick = async () => {
    torchOn = !torchOn;
    const ok = await scanner.setTorch(torchOn).catch(() => false);
    if (!ok) { torchOn = false; toast('Lampe non disponible sur cet appareil.'); }
    $('.torch', view).classList.toggle('on', torchOn);
  };
}

function flash() {
  const cam = $('.cam', view);
  cam?.classList.remove('flash');
  void cam?.offsetWidth;
  cam?.classList.add('flash');
}

const aiEnabled = () => account.isLoggedIn();

let scanMode = 'card'; // 'card' ou 'slab' (carte gradée)
let pendingGrading = null; // gradation lue sur le dernier scan de slab, proposée à l'ajout
let aiLimitNotice = ''; // quota IA atteint lors du dernier scan (message + lien vers les offres)

// Dernière photo analysée : sert de miniature si la carte est ajoutée manuellement.
let lastScan = { thumb: null, setCode: '', at: 0 };
/** Photo du dernier scan, si récent (sert d'image quand la base n'en a pas). */
const recentScanThumb = () => (lastScan.thumb && Date.now() - lastScan.at < 15 * 60000 ? lastScan.thumb : null);
function thumbnail(canvas, width = 320) {
  const k = width / canvas.width;
  const c = document.createElement('canvas');
  c.width = width;
  c.height = Math.round(canvas.height * k);
  c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.7);
}

async function analyse(canvas) {
  const out = $('#scanResult');
  const forcedLang = $('#scanLang')?.value || '';
  out.innerHTML = `
    <div class="card-panel scan-panel">
      <img class="shot" src="${canvas.toDataURL('image/jpeg', 0.8)}" alt="Capture">
      <div class="grow">
        <h3>Analyse en cours…</h3>
        <div class="progress"><span style="width:5%"></span></div>
        <p class="muted small status">${aiEnabled() ? 'Lecture par l\'IA…' : 'Chargement du moteur de lecture…'}</p>
      </div>
    </div>`;
  out.scrollIntoView({ behavior: 'smooth', block: 'start' });
  const bar = $('.progress span', out);
  const status = $('.status', out);

  let r = null;
  pendingGrading = null;
  aiLimitNotice = '';
  if (scanMode === 'slab') {
    // Carte gradée : l'IA lit l'étiquette (société, note, certificat) et la carte.
    pendingGrading = { slabFront: thumbnail(canvas, 360), at: Date.now() };
    const qrPromise = scanner.decodeQR(canvas).then(scanner.qrLink).catch(() => null);
    if (aiEnabled()) {
      bar.style.width = '40%';
      status.textContent = 'Lecture de l\'étiquette par l\'IA…';
      try {
        const d = await scanner.recognizeSlab(canvas);
        const sl = d.slab;
        Object.assign(pendingGrading, grading.fromSlab(sl));
        const num = String(sl.number || '').replace(/^#/, '').trim();
        r = {
          name: sl.card_name || sl.english_name || '',
          altName: sl.english_name || '',
          number: /^\d+$/.test(num) ? String(parseInt(num, 10)) : num,
          total: /^\d+$/.test(sl.total || '') ? String(parseInt(sl.total, 10)) : '',
          setCode: '',
          lang: sl.language === 'other' ? null : sl.language,
          confidence: sl.confidence,
          source: 'ia',
          ai: d.ai,
          text: '',
        };
      } catch (err) {
        console.warn('Slab', err);
        toast(`Étiquette illisible (${err.message}), lecture de la carte`, 'warn');
      }
    }
    const qr = await qrPromise;
    if (qr) pendingGrading.qrUrl = qr;
  }
  if (!r && aiEnabled()) {
    bar.style.width = '40%';
    try {
      r = await scanner.recognizeAI(canvas);
    } catch (err) {
      console.warn('IA', err);
      // Quota atteint : on le dit clairement et on propose les offres (bandeau sous le résultat).
      if (err.status === 429) { aiLimitNotice = err.data?.offers ? err.message : ''; toast(err.message, 'warn'); }
      else toast(`IA indisponible (${err.message}), lecture classique`, 'warn');
    }
  }
  if (!r) {
    try {
      r = await scanner.recognize(canvas, settings.ocrLangs, (m) => {
        if (m.status) status.textContent = m.status.replace('recognizing text', 'lecture du texte').replace('loading', 'chargement');
        if (typeof m.progress === 'number') bar.style.width = `${Math.max(5, m.progress * 100)}%`;
      });
    } catch (err) {
      console.error(err);
      r = { name: '', number: '', total: '', lang: null, text: '' };
      toast(`Lecture impossible : ${err.message}`, 'warn');
    }
  }
  lastScan = { thumb: thumbnail(canvas), setCode: r.setCode || '', at: Date.now() };
  const lang = forcedLang || r.lang || settings.cardLang;
  const langNote = r.lang
    ? (forcedLang && forcedLang !== r.lang
      ? `<span class="badge warn">Attention : le texte semble ${api.LANGS[r.lang].label}, pas ${api.LANGS[forcedLang].label}</span>`
      : `<span class="badge ok">Langue détectée : ${api.LANGS[r.lang].flag} ${api.LANGS[r.lang].label}</span>`)
    : `<span class="badge">Langue non détectée : ${api.LANGS[lang].label} par défaut</span>`;

  out.innerHTML = `
    <div class="card-panel scan-panel">
      <img class="shot" src="${canvas.toDataURL('image/jpeg', 0.8)}" alt="Capture">
      <form class="grow form" id="idForm">
        ${pendingGrading ? `<div><span class="badge ok">🏅 ${pendingGrading.company ? esc(grading.gradeLabel(pendingGrading, { withMention: true })) : 'Carte gradée'}${pendingGrading.cert ? ` · cert. ${esc(pendingGrading.cert)}` : ''}</span>${pendingGrading.qrUrl ? '<span class="badge ok">QR code lu ✓</span>' : ''}</div>` : ''}
        <div>${r.source === 'ia' ? `<span class="badge ok">✨ Lu par l'IA${r.confidence === 'low' ? ' (incertain)' : ''}${r.ai?.limit ? ` · ${r.ai.used}/${r.ai.limit} aujourd'hui` : ''}</span>` : `<span class="badge">Lecture classique (OCR)${aiEnabled() ? '' : ' · connectez-vous pour l\'IA'}</span>`}${langNote}</div>
        ${aiLimitNotice ? `<p class="small gem-hint">${esc(aiLimitNotice)} <a href="#/offers">Voir les offres ›</a></p>` : ''}
        <label>Nom<input class="input" name="name" value="${esc(r.name)}" placeholder="ex. Pikachu" autocomplete="off"></label>
        <div class="row">
          <label>N°<input class="input" name="number" value="${esc(r.number)}" inputmode="numeric" placeholder="25"></label>
          <label>/ Total<input class="input" name="total" value="${esc(r.total)}" inputmode="numeric" placeholder="165"></label>
        </div>
        <div class="row">
          <label>Langue<select class="input" name="lang">${langOptions(lang)}</select></label>
          <label>Code extension<input class="input" name="setCode" value="${esc(r.setCode || '')}" placeholder="ex. SV4a" autocomplete="off"></label>
        </div>
        <button class="btn primary">Identifier</button>
      </form>
    </div>
    ${r.text ? `<details class="muted small ocr-raw"><summary>Texte lu</summary><pre>${esc(r.text.trim())}</pre></details>` : ''}
    <div id="candidates"></div>`;

  const form = $('#idForm');
  form.onsubmit = (e) => { e.preventDefault(); runIdentify({ altName: r.altName, ...Object.fromEntries(new FormData(form)) }); };
  if (r.name || r.number) runIdentify({ name: r.name, number: r.number, total: r.total, lang, altName: r.altName, setCode: r.setCode });
  else {
    const box = $('#candidates');
    box.innerHTML = `<p class="empty">Aucun texte exploitable. Corrigez le nom ou le numéro, ou reprenez la photo plus près.</p>${manualButton()}`;
    bindManual(box, { lang });
  }
}

async function runIdentify(q) {
  const box = $('#candidates');
  box.innerHTML = `<div class="loader">Recherche de la carte…</div>`;
  try {
    let list = await api.identify(q);
    const setInfo = list.setInfo;
    // Rien dans la langue de la carte : on cherche via le nom anglais donné par l'IA,
    // puis on récupère ces cartes dans la langue voulue (identifiants communs, sauf japonais/chinois).
    const sharedIds = !['ja', 'zh-cn', 'zh-tw'].includes(q.lang);
    if (!list.length && q.altName && q.lang !== 'en' && sharedIds) {
      const en = await api.identify({ ...q, lang: 'en', name: q.altName, setCode: '' });
      const local = await Promise.all(en.slice(0, 8).map((c) => api.getCard(q.lang, c.id).catch(() => null)));
      list = local.filter(Boolean);
    }
    if (setInfo) {
      // Extension reconnue (code imprimé) mais carte absente de la base : ajout manuel pré-rempli.
      const s = setInfo.set;
      const mq = { ...q, setCode: `${s.name} (${s.id})`, total: q.total || s.cardCount?.official || '' };
      box.innerHTML = `<p class="empty">${setInfo.empty
        ? `L'extension <b>${esc(s.name)}</b> (${esc(s.id)}) est connue, mais la base TCGdex n'a pas encore ses cartes dans cette langue.`
        : `La carte n° ${esc(q.number || '?')} n'a pas été trouvée dans <b>${esc(s.name)}</b> (${esc(s.id)}) : vérifiez le numéro.`}
        <br>Ajoutez-la manuellement : nom, numéro, extension et photo sont pré-remplis.</p>${manualButton(true)}
        ${list.length ? `<p class="muted small">Cartes du même nom dans d'autres extensions (pour comparer) :</p>${await cardGrid(list.slice(0, 12), q.lang)}` : ''}`;
      bindGrid(box, q.lang);
      bindManual(box, mq);
      return;
    }
    if (!list.length) {
      box.innerHTML = `<p class="empty">Aucune carte trouvée pour « ${esc(q.name)} ${esc(q.number)}${q.total ? '/' + esc(q.total) : ''} ».<br>
        Vérifiez les champs, ou la carte n'est peut-être pas dans la base (cartes chinoises, promos rares…).</p>${manualButton(true)}`;
      bindManual(box, q);
      return;
    }
    if (list.length === 1) {
      box.innerHTML = `<p class="muted small">1 carte correspondante :</p>${await cardGrid(list, q.lang)}${manualButton()}`;
      bindGrid(box, q.lang);
      bindManual(box, q);
      showCard(q.lang, list[0].id);
      return;
    }
    box.innerHTML = `<p class="muted small">${list.length} cartes possibles, touchez la bonne :</p>${await cardGrid(list, q.lang)}${manualButton()}`;
    bindGrid(box, q.lang);
    bindManual(box, q);
  } catch (err) {
    box.innerHTML = `<p class="empty">Erreur réseau : ${esc(err.message)}</p>`;
  }
}

// --- Ajout manuel (carte absente de la base) ----------------------------------------------

const manualButton = (primary = false) =>
  `<button type="button" class="btn ${primary ? 'primary' : 'ghost'} wide manual-btn">✍️ ${primary ? 'Ajouter cette carte manuellement' : 'Aucune ne correspond ? Ajouter manuellement'}</button>`;

function bindManual(root, q) {
  const b = $('.manual-btn', root);
  if (b) b.onclick = () => showManual(q);
}

function showManual(q = {}) {
  const lang = q.lang || settings.cardLang;
  const thumb = q.noPhoto ? null : lastScan.thumb;
  const body = openSheet(`
    <h2>Ajouter manuellement</h2>
    <p class="muted small">Pour une carte absente de la base (cartes chinoises, promos rares…). Pas de cote automatique :
      indique ta propre estimation si tu veux qu'elle compte dans la valeur de la collection.</p>
    <form class="form" id="manualForm">
      <div class="manual-top">
        ${thumb ? `<img class="manual-thumb" src="${thumb}" alt="Photo">` : ''}
        <div class="grow form">
          <label>Nom<input class="input" name="name" value="${esc(q.name || '')}" required autocomplete="off"></label>
          <label>Extension (nom ou code)<input class="input" name="setName" value="${esc(q.setCode || lastScan.setCode || '')}" placeholder="ex. CBB6C" autocomplete="off"></label>
        </div>
      </div>
      <div class="row">
        <label>N°<input class="input" name="localId" value="${esc(q.number || '')}" autocomplete="off"></label>
        <label>/ Total<input class="input" name="total" value="${esc(q.total || '')}" inputmode="numeric"></label>
      </div>
      <p class="small gem-hint" id="gemHint" hidden></p>
      <label>Nom anglais (optionnel, aide à trouver le prix)<input class="input" name="altName" value="${esc(q.altName || '')}" autocomplete="off" placeholder="ex. Applin"></label>
      <div class="row">
        <label>Langue<select class="input" name="lang">${langOptions(lang)}</select></label>
        <label>Variante<select class="input" name="variant">${Object.entries(api.VARIANTS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
      </div>
      <div class="row">
        <label>État<select class="input" name="condition">${Object.entries(CONDITIONS).map(([k, v]) => `<option value="${k}" ${k === 'NM' ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        <label>Quantité<input class="input" name="qty" type="number" min="1" value="1" inputmode="numeric"></label>
      </div>
      <div class="row">
        <label>Prix d'achat (€)<input class="input" name="buyPrice" type="number" min="0" step="0.01" inputmode="decimal" placeholder="optionnel"></label>
        <label>Valeur estimée (€)<input class="input" name="value" type="number" min="0" step="0.01" inputmode="decimal" placeholder="optionnel"></label>
      </div>
      <button class="btn primary">Ajouter à la collection</button>
    </form>`);
  const form = $('#manualForm', body);
  // Gem Pack chinois : numéro « groupe position/07 » et rareté déduite de la position.
  const gemInfo = () => {
    const vol = api.gemPackVolume(form.setName.value);
    const gem = vol ? api.parseGemNumber(form.localId.value, form.total.value) : null;
    return { vol, gem };
  };
  const updGem = () => {
    const { vol, gem } = gemInfo();
    const hint = $('#gemHint', body);
    hint.hidden = !vol;
    if (!vol) return;
    hint.innerHTML = gem
      ? `💎 Gem Pack Vol.${vol} · groupe ${gem.group}, carte ${gem.pos}/7 · <b>${api.GEM_RARITY[gem.pos]}</b> (probable)`
      : `💎 Gem Pack Vol.${vol} : saisis le numéro comme imprimé, ex. « 13 07 » avec « 07 » en total.`;
  };
  ['setName', 'localId', 'total'].forEach((n) => form[n].addEventListener('input', updGem));
  updGem();

  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const { vol, gem } = gemInfo();
    const now = new Date().toISOString();
    const uid = db.uid();
    const num = (x) => (x === '' || x == null ? null : parseFloat(x));
    await account.saveEntry({
      uid,
      cardId: `custom:${uid}`,
      custom: true,
      lang: f.lang,
      name: f.name.trim(),
      setId: '',
      setName: f.setName.trim(),
      setCode: f.setName.trim(),
      altName: f.altName.trim(),
      // Gem Pack : numéro unique « groupe×100 + position » (ex. 1307), comme PriceCharting.
      localId: gem ? String(gem.group * 100 + gem.pos) : f.localId.trim(),
      total: gem ? null : (f.total ? parseInt(f.total, 10) : null),
      gem: gem ? { vol, ...gem } : null,
      image: thumb,
      rarity: gem ? `${api.GEM_RARITY[gem.pos]} (probable)` : '',
      variant: f.variant,
      condition: f.condition,
      qty: Math.max(1, parseInt(f.qty, 10) || 1),
      buyPrice: num(f.buyPrice),
      price: num(f.value) != null ? { value: num(f.value), currency: 'EUR', source: 'Estimation perso', updated: now } : null,
      addedAt: now,
      updatedAt: now,
    });
    toast(`${f.name.trim()} ajouté à la collection ✓`, 'ok');
    closeSheet();
  };
}

async function cardGrid(cards, lang) {
  const sets = await api.getSets(lang).catch(() => []);
  const setMap = new Map(sets.map((s) => [s.id, s]));
  return `<div class="grid">${cards.map((c) => {
    const s = setMap.get(api.setIdOf(c.id));
    const total = s?.cardCount?.official;
    return `<button class="tile" data-id="${esc(c.id)}">
      <img loading="lazy" src="${api.img(c.image)}" alt="">
      <b>${esc(c.name)}</b>
      <small>${esc(s?.name ?? api.setIdOf(c.id))} · ${esc(c.localId)}${total ? '/' + total : ''}</small>
    </button>`;
  }).join('')}</div>`;
}

function bindGrid(root, lang) {
  $$('.tile[data-id]', root).forEach((b) => { b.onclick = () => showCard(lang, b.dataset.id); });
}

// --- Fiche carte (cote, langues, ajout) ----------------------------------------------

async function showCard(lang, id) {
  const body = openSheet(`<div class="loader">Chargement de la carte…</div>`);
  let card;
  try {
    card = await api.getCard(lang, id);
  } catch (err) {
    body.innerHTML = `<p class="empty">Erreur : ${esc(err.message)}</p>`;
    return;
  }
  if (!card) { body.innerHTML = `<p class="empty">Carte introuvable en ${api.LANGS[lang].label}.</p>`; return; }

  const owned = (await db.getAll()).filter((e) => e.cardId === id);
  const ownedHere = owned.filter((e) => e.lang === lang).reduce((n, e) => n + e.qty, 0);
  const ownedOther = owned.filter((e) => e.lang !== lang).reduce((n, e) => n + e.qty, 0);
  // Variantes référencées d'abord ; les autres restent proposées car la base est parfois
  // incomplète (ex. reverse de cartes japonaises).
  const known = api.availableVariants(card);
  const variants = [...known, ...Object.keys(api.VARIANTS).filter((v) => !known.includes(v))];
  const total = card.set?.cardCount?.official;

  body.innerHTML = `
    <div class="detail">
      <div class="detail-media">
        <img class="detail-img" src="${card.image ? api.img(card.image, 'high') : recentScanThumb() || 'icons/icon.svg'}" alt="${esc(card.name)}">
        ${card.image ? '' : `<p class="muted small">Pas d'image dans la base${recentScanThumb() ? ' : ta photo sera utilisée' : ''}.</p>`}
      </div>
      <div class="detail-info">
        <h2>${esc(card.name)}</h2>
        <p class="muted">${esc(card.set?.name)} · n° ${esc(card.localId)}${total ? '/' + total : ''}
          ${card.set?.id ? `<button type="button" class="btn small ghost" id="openSet">Voir la série ›</button>` : ''}</p>
        <p class="tags">
          ${card.rarity ? `<span class="badge">${esc(card.rarity)}</span>` : ''}
          ${card.hp ? `<span class="badge">${esc(card.hp)} PV</span>` : ''}
          ${card.illustrator ? `<span class="badge">Illus. ${esc(card.illustrator)}</span>` : ''}
        </p>
        ${ownedHere || ownedOther ? `<p class="owned">Dans votre collection : <b>${ownedHere}</b> en ${api.LANGS[lang].label}${ownedOther ? ` · ${ownedOther} autre(s) langue(s)` : ''}</p>` : ''}
      </div>
    </div>

    <h3>Langues</h3>
    <div class="langs" id="langChips">
      ${Object.entries(api.LANGS).map(([k, v]) => `<button class="chip ${k === lang ? 'active' : 'pending'}" data-lang="${k}" title="${v.label}">${v.flag} ${k.toUpperCase()}</button>`).join('')}
    </div>
    <p class="muted small" id="langNote">Vérification des langues disponibles…</p>

    <h3>Cote</h3>
    ${pricesHtml(card, lang)}

    <h3>Ajouter à la collection</h3>
    <form class="form" id="addForm">
      <div class="row">
        <label>Variante<select class="input" name="variant">${variants.map((v) => `<option value="${v}">${api.VARIANTS[v]}${known.includes(v) ? '' : ' (non référencée)'}</option>`).join('')}</select></label>
        <label>État<select class="input" name="condition">${Object.entries(CONDITIONS).map(([k, v]) => `<option value="${k}" ${k === 'NM' ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      </div>
      <div class="row">
        <label>Quantité<input class="input" name="qty" type="number" min="1" value="1" inputmode="numeric"></label>
        <label>Prix d'achat (€)<input class="input" name="buyPrice" type="number" min="0" step="0.01" inputmode="decimal" placeholder="optionnel"></label>
      </div>
      <p class="muted small" id="variantPrice"></p>
      <div class="grade-box">${grading.formHtml(recentGrading())}</div>
      <button class="btn primary">Ajouter (${api.LANGS[lang].flag} ${api.LANGS[lang].label})</button>
    </form>`;

  $('#openSet', body)?.addEventListener('click', () => showSet(lang, card.set.id));
  const form = $('#addForm', body);
  grading.bindForm(form);
  const updVariantPrice = () => {
    const p = api.priceOf(card, form.variant.value);
    $('#variantPrice', body).textContent = p ? `Cote retenue : ${money(p.value, p.currency)} (${p.source})` : 'Pas de cote disponible pour cette carte.';
  };
  form.variant.onchange = updVariantPrice;
  updVariantPrice();

  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const all = await db.getAll();
    const g = grading.readForm(form, recentGrading() ? { slabFront: pendingGrading.slabFront, qrUrl: pendingGrading.qrUrl } : null);
    // Une carte gradée est unique (son propre certificat) : jamais fusionnée avec un autre exemplaire.
    const same = g ? null : all.find((x) => x.cardId === card.id && x.lang === lang && x.variant === f.variant && x.condition === f.condition && !x.grading);
    const qty = Math.max(1, parseInt(f.qty, 10) || 1);
    const buy = f.buyPrice === '' ? null : parseFloat(f.buyPrice);
    if (same) {
      // Déjà en collection : on demande avant d'augmenter la quantité (évite les doubles scans).
      if (!confirm(`Tu as déjà cette carte (${api.VARIANTS[f.variant]}, ×${same.qty}).\nAjouter ${qty} exemplaire(s) de plus ?`)) return;
      same.qty += qty;
      if (buy != null) same.buyPrice = buy;
      same.price = api.priceOf(card, f.variant);
      same.updatedAt = new Date().toISOString();
      await account.saveEntry(same);
    } else {
      await account.saveEntry(entryFromCard(card, lang, { variant: f.variant, condition: f.condition, qty: g ? 1 : qty, buyPrice: buy, grading: g }));
      if (g) pendingGrading = null;
    }
    toast(same ? `${card.name} : ${same.qty} exemplaires ✓` : `${card.name} ajouté à la collection ✓`, 'ok');
    closeSheet();
  };

  // Vérification de l'existence de la carte dans chaque langue.
  const chips = $$('#langChips .chip', body);
  const checks = await Promise.all(chips.map(async (chip) => {
    const l = chip.dataset.lang;
    const c = l === lang ? card : await api.getCard(l, id).catch(() => null);
    chip.classList.remove('pending');
    if (c) {
      chip.classList.add('ok');
      chip.title = `${api.LANGS[l].label} : ${c.name}`;
      if (l !== lang) chip.onclick = () => showCard(l, id);
    } else {
      chip.classList.add('off');
      chip.disabled = true;
      chip.title = `Non éditée en ${api.LANGS[l].label} (ou absente de la base)`;
    }
    return c ? `${api.LANGS[l].flag} ${c.name}` : null;
  }));
  const note = $('#langNote', body);
  if (note) note.innerHTML = `Existe en : ${checks.filter(Boolean).map(esc).join(' · ')}<br><span class="muted">Touchez une langue pour voir la fiche correspondante.</span>`;
}

/** Numéro affiché : « 13 07/07 » pour un Gem Pack, sinon « 25/165 ». */
/** Encart « pré-grading » de la fiche : dernière estimation, comparaison avec la note obtenue, bouton. */
function pregradeBoxHtml(e) {
  const ev = e.gradeEval;
  const cmp = pregrade.evalVsActual(e);
  const cmpTxt = cmp ? {
    in: `<span class="badge ok">✓ Note obtenue ${esc(cmp.company)} ${esc(String(cmp.actual).replace('.', ','))} : dans la fourchette prédite</span>`,
    above: `<span class="badge ok">▲ Note obtenue ${esc(String(cmp.actual).replace('.', ','))} : mieux que prévu (${esc(pregrade.rangeLabel(cmp))})</span>`,
    below: `<span class="badge warn">▼ Note obtenue ${esc(String(cmp.actual).replace('.', ','))} : moins bien que prévu (${esc(pregrade.rangeLabel(cmp))})</span>`,
  }[cmp.verdict] : '';
  if (!ev && e.grading) return '';
  return `<div class="pg-box">
    ${ev ? `<p class="small"><b>📐 Pré-grading</b> du ${dateFr(ev.at)} : ${esc(pregrade.summary(ev)) || 'centrage mesuré'}</p>${cmpTxt}` : '<p class="small muted">Elle vaut le coup d’être gradée ? Estime sa note à partir de photos.</p>'}
    ${e.grading ? '' : `<a class="btn small ${ev ? 'ghost' : 'primary'}" href="#/pregrade/${encodeURIComponent(e.uid)}">📐 ${ev ? 'Voir / refaire l’évaluation' : 'Évaluer le gradage'}</a>`}
  </div>`;
}

function slabBoxHtml(e) {
  const g = e.grading;
  const link = grading.certLink(g);
  const photos = ['slabFront', 'slabBack'].filter((k) => g[k]);
  return `<div class="slab-box">
    ${photos.length ? `<div class="slab-photos">${photos.map((k) => `<img src="${g[k]}" alt="Slab ${k === 'slabFront' ? 'recto' : 'verso'}">`).join('')}</div>` : ''}
    <div class="links">
      ${link ? `<a class="btn small ${link.direct ? 'primary' : 'ghost'}" target="_blank" rel="noopener" href="${esc(link.url)}">✔ Vérifier le certificat${link.fromQr ? ` sur ${esc(link.host)} (QR)` : link.direct ? '' : ' (saisir le n°)'} ↗</a>` : ''}
      <label class="btn small ghost">🔳 ${g.qrUrl ? 'Relire' : 'Photo du'} QR code<input type="file" accept="image/*" hidden data-qr></label>
      <label class="btn small ghost">📷 Slab recto<input type="file" accept="image/*" hidden data-slab="slabFront"></label>
      <label class="btn small ghost">📷 Slab verso<input type="file" accept="image/*" hidden data-slab="slabBack"></label>
    </div>
    ${g.cert ? `<p class="muted small">Certificat n° ${esc(g.cert)}${g.date ? ` · gradée le ${dateFr(g.date)}` : ''}${g.cost != null ? ` · coût ${money(g.cost)}` : ''}</p>` : ''}
    ${g.sub && Object.values(g.sub).some(Boolean) ? `<p class="muted small">${Object.entries(grading.SUBGRADES).filter(([k]) => g.sub[k]).map(([k, l]) => `${l} ${esc(g.sub[k])}`).join(' · ')}</p>` : ''}
  </div>`;
}

function numLabel(e) {
  if (e.gem) return `${e.gem.group} ${String(e.gem.pos).padStart(2, '0')}/07`;
  return `${e.localId ?? ''}${e.total ? '/' + e.total : ''}`;
}

/** Liens pour vérifier une carte chinoise ou ajoutée à la main (pas de base ouverte pour le chinois simplifié). */
function chinaLinks(e) {
  const vol = e.gem?.vol || api.gemPackVolume(e.setCode || e.setName);
  return `<div class="links">
    <a class="btn small ghost" target="_blank" rel="noopener" href="${api.priceChartingUrl(e)}">Vérifier le prix (PriceCharting) ↗</a>
    ${vol ? `<a class="btn small ghost" target="_blank" rel="noopener" href="${api.priceChartingGemSetUrl(vol)}">Toutes les cartes du Gem Pack ${vol} ↗</a>` : ''}
    ${e.lang === 'zh-cn' || e.custom ? `<a class="btn small ghost" target="_blank" rel="noopener" href="${api.KADO_CN_URL}">Base KADO (chinois) ↗</a>` : ''}
  </div>
  <p class="muted small">Prix PriceCharting en $ (ventes eBay). ${e.altName ? '' : 'Renseigne le nom anglais pour une recherche plus précise.'}</p>`;
}

function pricesHtml(card, lang) {
  const cm = card.pricing?.cardmarket;
  const tp = card.pricing?.tcgplayer;
  if (!cm && !tp) {
    return `<p class="empty small">Pas de cote disponible pour cette carte.</p>
      <a class="btn ghost" target="_blank" rel="noopener" href="${api.cardmarketUrl(card, lang)}">Chercher sur Cardmarket ↗</a>`;
  }
  const row = (label, v, cur) => (v != null ? `<tr><td>${label}</td><td>${money(v, cur)}</td></tr>` : '');
  let html = '<div class="prices">';
  if (cm) {
    html += `<div class="price-box">
      <div class="price-main"><small>Cardmarket · tendance</small><strong>${money(cm.trend ?? cm.avg, 'EUR')}</strong></div>
      <table>
        ${row('Prix bas', cm.low, 'EUR')}
        ${row('Moyenne 1 j', cm.avg1, 'EUR')}
        ${row('Moyenne 7 j', cm.avg7, 'EUR')}
        ${row('Moyenne 30 j', cm.avg30, 'EUR')}
        ${row('Reverse · tendance', cm['trend-holo'], 'EUR')}
        ${row('Reverse · prix bas', cm['low-holo'], 'EUR')}
      </table>
      <small class="muted">MAJ ${dateFr(cm.updated)}</small>
    </div>`;
  }
  if (tp) {
    const labels = { normal: 'Normale', holofoil: 'Holo', 'reverse-holofoil': 'Reverse', '1stEditionHolofoil': '1re éd. holo', '1stEditionNormal': '1re éd.' };
    const rows = Object.entries(labels).map(([k, l]) => row(l, tp[k]?.marketPrice ?? tp[k]?.midPrice, 'USD')).join('');
    if (rows) {
      html += `<div class="price-box">
        <div class="price-main"><small>TCGplayer · marché (US)</small></div>
        <table>${rows}</table>
        <small class="muted">MAJ ${dateFr(tp.updated)}</small>
      </div>`;
    }
  }
  html += `</div>
    <p class="muted small">Cote Cardmarket toutes langues confondues : une carte japonaise ou allemande peut se vendre plus ou moins cher que l'anglaise ou la française.</p>
    <a class="btn ghost" target="_blank" rel="noopener" href="${api.cardmarketUrl(card, lang)}">Voir les offres sur Cardmarket ↗</a>
    ${lang.startsWith('zh') ? chinaLinks({ name: card.name, setName: card.set?.name, localId: card.localId }) : ''}`;
  return html;
}

/** Gradation du dernier scan de slab, si récent (15 min). */
function recentGrading() {
  return pendingGrading && Date.now() - pendingGrading.at < 15 * 60000 ? pendingGrading : null;
}

/** Cote d'un exemplaire : estimation gradée si saisie, sinon cote de la carte. */
function entryPrice(card, variant, g) {
  if (g?.value != null) return { value: g.value, currency: 'EUR', source: `Estimation ${grading.gradeLabel(g)}`, updated: new Date().toISOString() };
  return api.priceOf(card, variant);
}

function entryFromCard(card, lang, { variant, condition, qty, buyPrice, grading: g = null }) {
  const now = new Date().toISOString();
  return {
    uid: db.uid(),
    cardId: card.id,
    lang,
    name: card.name,
    setId: card.set?.id ?? api.setIdOf(card.id),
    setName: card.set?.name ?? '',
    localId: card.localId,
    total: card.set?.cardCount?.official ?? null,
    image: card.image ?? recentScanThumb() ?? null,
    ownPhoto: !card.image && !!recentScanThumb(),
    rarity: card.rarity ?? '',
    variant, condition, qty, buyPrice,
    grading: g ? (({ at, ...rest }) => rest)(g) : null,
    price: entryPrice(card, variant, g),
    addedAt: now,
    updatedAt: now,
  };
}

// --- Recherche manuelle -------------------------------------------------------------

let lastSearch = { q: '', lang: null };

function renderSearch() {
  const lang = lastSearch.lang || settings.cardLang;
  view.innerHTML = `
    <section class="page">
      <h1>Recherche</h1>
      <form class="search-bar" id="searchForm">
        <input class="input" name="q" placeholder="Nom de la carte (ex. Dracaufeu)" value="${esc(lastSearch.q)}" autocomplete="off" enterkeyhint="search">
        <select class="input" name="lang">${langOptions(lang)}</select>
        <button class="btn primary">OK</button>
      </form>
      <p class="muted small">Astuce : ajoutez le numéro, ex. « Pikachu 25 » ou « Pikachu 25/165 ».</p>
      <div id="results"></div>
    </section>`;
  const form = $('#searchForm');
  form.onsubmit = (e) => { e.preventDefault(); doSearch(form.q.value, form.lang.value); };
  if (lastSearch.q) doSearch(lastSearch.q, lang);
  else setTimeout(() => form.q.focus(), 50);
}

async function doSearch(raw, lang) {
  lastSearch = { q: raw, lang };
  const out = $('#results');
  const q = raw.trim();
  if (q.length < 2) { out.innerHTML = ''; return; }
  out.innerHTML = `<div class="loader">Recherche…</div>`;
  try {
    const m = q.match(/^(.*?)\s*#?(\d{1,3})(?:\s*\/\s*(\d{1,3}))?\s*$/);
    const list = m && m[1]
      ? await api.identify({ lang, name: m[1], number: m[2], total: m[3] })
      : await api.searchCards(lang, q);
    if (!list.length) {
      out.innerHTML = `<p class="empty">Aucun résultat.</p>${manualButton(true)}`;
      bindManual(out, { name: (m && m[1]) || q, number: m?.[2], total: m?.[3], lang, noPhoto: true });
      return;
    }
    // Les plus récentes d'abord quand la recherche est uniquement par nom.
    const sorted = m && m[1] ? list : api.sortRecent(list).slice(0, 200);
    out.innerHTML = `<p class="muted small">${list.length} résultat(s)</p>${await cardGrid(sorted, lang)}`;
    bindGrid(out, lang);
  } catch (err) {
    out.innerHTML = `<p class="empty">Erreur réseau : ${esc(err.message)}</p>`;
  }
}

// --- Collection ----------------------------------------------------------------------

let colState = { q: '', sort: 'added', lang: '', type: '', group: 'none' };

// Types de carte (filtres) : variante, extension promo, carte secrète, ajout manuel.
const isPromo = (e) => /promo/i.test(e.setName || '') || /^[a-z]+p$/i.test(e.setId || '') ||
  (/^[a-z]+\d+$/i.test(String(e.localId || '')) && !/^\d+$/.test(String(e.localId || '')));
const isSecret = (e) => /^\d+$/.test(String(e.localId ?? '')) && e.total > 0 && parseInt(e.localId, 10) > e.total;
const TYPES = {
  normal: { label: 'Normale', test: (e) => e.variant === 'normal' },
  holo: { label: 'Holo', test: (e) => e.variant === 'holo' || (e.variant !== 'reverse' && /holo/i.test(e.rarity || '')) },
  reverse: { label: 'Reverse', test: (e) => e.variant === 'reverse' },
  firstEdition: { label: '1re éd.', test: (e) => e.variant === 'firstEdition' },
  promo: { label: 'Promo', test: isPromo },
  secret: { label: 'Secrète', test: isSecret },
  custom: { label: 'Manuelle', test: (e) => !!e.custom },
  graded: { label: '🏅 Gradées', test: (e) => !!e.grading },
};

const valueEur = (e) => (e.price?.value || 0) * (e.price?.currency === 'USD' ? 0.92 : 1) * e.qty;

function tileHtml(e) {
  const tags = [e.variant !== 'normal' ? api.VARIANTS[e.variant] : '', isSecret(e) ? 'Secrète' : '', isPromo(e) ? 'Promo' : ''].filter(Boolean);
  return `
    <button class="tile" data-uid="${e.uid}">
      <img loading="lazy" src="${api.img(e.image)}" alt="">
      ${e.qty > 1 ? `<span class="qty">×${e.qty}</span>` : ''}
      <span class="flag">${api.LANGS[e.lang]?.flag ?? e.lang}</span>
      ${e.grading ? `<span class="grade-badge">${esc(grading.gradeLabel(e.grading))}</span>` : ''}
      <b>${esc(e.name)}</b>
      <small>${esc(e.setName)} · ${esc(numLabel(e))}${tags.length ? ' · ' + tags.join(', ') : ''}</small>
      <span class="price">${e.price ? money(e.price.value, e.price.currency) : '-'}</span>
    </button>`;
}

function gradedStats(items) {
  const g = items.filter((e) => e.grading);
  if (!g.length) return '';
  const grades = g.map((e) => parseFloat(e.grading.grade)).filter((x) => !Number.isNaN(x));
  const avg = grades.length ? (grades.reduce((a, b) => a + b, 0) / grades.length).toFixed(1).replace('.', ',') : '-';
  const value = g.reduce((n, e) => n + valueEur(e), 0);
  const companies = [...new Set(g.map((e) => grading.COMPANIES[e.grading.company]?.label ?? e.grading.company))].join(', ');
  const cmp = g.map((e) => pregrade.evalVsActual(e)).filter(Boolean);
  const hit = cmp.filter((c) => c.verdict === 'in').length;
  return `<p class="graded-line">🏅 <b>${g.length}</b> carte(s) gradée(s) · note moyenne <b>${avg}</b> · ${money(value)} · ${esc(companies)}
    ${cmp.length ? `<br>📐 Pré-grading : <b>${hit}/${cmp.length}</b> note(s) dans la fourchette prédite` : ''}</p>`;
}

async function renderCollection() {
  const items = await db.getAll();
  const sum = (arr, f) => arr.reduce((n, x) => n + f(x), 0);
  const totalsByCur = {};
  for (const e of items) if (e.price) totalsByCur[e.price.currency] = (totalsByCur[e.price.currency] || 0) + e.price.value * e.qty;
  const spent = sum(items, (e) => (e.buyPrice || 0) * e.qty);
  const langsOwned = [...new Set(items.map((e) => e.lang))];

  view.innerHTML = `
    <section class="page">
      <h1>Ma collection</h1>
      <div class="stats">
        <div><small>Valeur estimée</small><strong>${money(totalsByCur.EUR || 0, 'EUR')}</strong>${totalsByCur.USD ? `<small>+ ${money(totalsByCur.USD, 'USD')}</small>` : ''}</div>
        <div><small>Cartes</small><strong>${sum(items, (e) => e.qty)}</strong><small>${new Set(items.map((e) => e.cardId)).size} différentes</small></div>
        <div><small>Investi</small><strong>${money(spent, 'EUR')}</strong></div>
      </div>
      ${gradedStats(items)}
      <input class="input" id="colQ" placeholder="Rechercher un nom, une série, un numéro…" value="${esc(colState.q)}">
      <div class="toolbar3">
        <label>Langue<select class="input" id="colLang"><option value="">Toutes</option>${langsOwned.map((k) => `<option value="${k}" ${k === colState.lang ? 'selected' : ''}>${api.LANGS[k]?.flag ?? ''} ${api.LANGS[k]?.label ?? k}</option>`).join('')}</select></label>
        <label>Regrouper<select class="input" id="colGroup">
          ${[['none', 'Non'], ['set', 'Par série'], ['lang', 'Par langue'], ['grade', 'Par gradation']].map(([k, l]) => `<option value="${k}" ${k === colState.group ? 'selected' : ''}>${l}</option>`).join('')}
        </select></label>
        <label>Trier<select class="input" id="colSort">
          ${[['added', 'Récents'], ['value', 'Valeur'], ['name', 'Nom'], ['set', 'Numéro']].map(([k, l]) => `<option value="${k}" ${k === colState.sort ? 'selected' : ''}>${l}</option>`).join('')}
        </select></label>
      </div>
      <div class="chips" id="colTypes">
        <button class="chip ${colState.type ? '' : 'active'}" data-type="">Tous</button>
        ${Object.entries(TYPES).map(([k, t]) => `<button class="chip ${colState.type === k ? 'active' : ''}" data-type="${k}">${t.label}</button>`).join('')}
      </div>
      <p class="muted small" id="colSel"></p>
      <button class="btn ghost wide" id="refreshBtn" ${items.length ? '' : 'disabled'}>↻ Actualiser les cotes</button>
      <div id="colGrid"></div>
    </section>`;

  const num = (x) => parseInt(x, 10) || 0;
  const sorter = {
    added: (a, b) => b.addedAt.localeCompare(a.addedAt),
    value: (a, b) => valueEur(b) - valueEur(a),
    name: (a, b) => a.name.localeCompare(b.name, 'fr'),
    set: (a, b) => a.setName.localeCompare(b.setName, 'fr') || num(a.localId) - num(b.localId) || String(a.localId).localeCompare(String(b.localId)),
  };

  const draw = () => {
    const q = api.normalize(colState.q);
    const list = items.filter((e) => (!colState.lang || e.lang === colState.lang) &&
      (!colState.type || TYPES[colState.type].test(e)) &&
      (!q || api.normalize(`${e.name} ${e.setName} ${e.setId} ${e.localId}`).includes(q)));
    list.sort(sorter[colState.sort]);
    const filtered = colState.lang || colState.type || q;
    $('#colSel').textContent = filtered ? `Sélection : ${sum(list, (e) => e.qty)} carte(s) · ${money(sum(list, valueEur))}` : '';

    const grid = $('#colGrid');
    if (!list.length) {
      grid.innerHTML = `<p class="empty">${items.length ? 'Aucune carte ne correspond au filtre.' : 'Votre collection est vide.<br>Scannez une carte pour commencer !'}</p>
        ${items.length ? '' : '<a class="btn primary" href="#/scan">Scanner une carte</a>'}`;
      return;
    }
    if (colState.group === 'none') {
      grid.innerHTML = `<div class="grid">${list.map(tileHtml).join('')}</div>`;
    } else {
      // Groupes : par série (dans une langue donnée) ou par langue.
      const groups = new Map();
      for (const e of list) {
        const key = colState.group === 'lang' ? e.lang
          : colState.group === 'grade' ? (e.grading ? `${e.grading.company}|${e.grading.grade}` : '~raw')
          : `${e.lang}|${e.setId || 'manuel:' + e.setName}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(e);
      }
      const ordered = [...groups.entries()].sort((a, b) => {
        if (colState.group === 'lang') return b[1].length - a[1].length;
        if (colState.group === 'grade') {
          const ga = a[1][0].grading, gb = b[1][0].grading;
          if (!ga || !gb) return ga ? -1 : gb ? 1 : 0;
          return ga.company.localeCompare(gb.company) || (parseFloat(gb.grade) || 0) - (parseFloat(ga.grade) || 0);
        }
        return (a[1][0].setName || '').localeCompare(b[1][0].setName || '', 'fr') || a[0].localeCompare(b[0]);
      });
      grid.innerHTML = ordered.map(([, cards]) => {
        const first = cards[0];
        const flag = api.LANGS[first.lang]?.flag ?? '';
        const title = colState.group === 'lang'
          ? `${flag} ${api.LANGS[first.lang]?.label ?? first.lang}`
          : colState.group === 'grade'
            ? (first.grading ? `🏅 ${esc(grading.gradeLabel(first.grading))}` : 'Non gradées')
            : `${flag} ${esc(first.setName || 'Sans série')}`;
        const canOpen = colState.group === 'set' && first.setId && !first.custom;
        const distinct = new Set(cards.map((c) => c.cardId)).size;
        return `<section class="group">
          <header class="group-head">
            <div><b>${title}</b><small>${sum(cards, (c) => c.qty)} carte(s)${canOpen && first.total ? ` · ${distinct}/${first.total} différentes` : ''} · ${money(sum(cards, valueEur))}</small></div>
            ${canOpen ? `<button class="btn small ghost" data-set="${esc(first.setId)}" data-lang="${esc(first.lang)}">Série ›</button>` : ''}
          </header>
          <div class="grid">${cards.map(tileHtml).join('')}</div>
        </section>`;
      }).join('');
      $$('[data-set]', grid).forEach((b) => { b.onclick = () => showSet(b.dataset.lang, b.dataset.set); });
    }
    $$('.tile[data-uid]', grid).forEach((b) => { b.onclick = () => showEntry(b.dataset.uid); });
  };
  draw();

  $('#colQ').oninput = (e) => { colState.q = e.target.value; draw(); };
  $('#colSort').onchange = (e) => { colState.sort = e.target.value; draw(); };
  $('#colLang').onchange = (e) => { colState.lang = e.target.value; draw(); };
  $('#colGroup').onchange = (e) => { colState.group = e.target.value; draw(); };
  $$('#colTypes .chip').forEach((c) => {
    c.onclick = () => {
      colState.type = c.dataset.type;
      $$('#colTypes .chip').forEach((x) => x.classList.toggle('active', x === c));
      draw();
    };
  });
  $('#refreshBtn').onclick = () => refreshPrices(items);
}

// --- Série complète : cartes possédées / manquantes -------------------------------------

let setFilter = 'all';

async function showSet(lang, setId) {
  const body = openSheet(`<div class="loader">Chargement de la série…</div>`);
  let set;
  try {
    set = await api.getSet(lang, setId);
  } catch (err) {
    body.innerHTML = `<p class="empty">Erreur : ${esc(err.message)}</p>`;
    return;
  }
  if (!set) { body.innerHTML = `<p class="empty">Série introuvable en ${api.LANGS[lang]?.label ?? lang}.</p>`; return; }

  const owned = new Map();
  for (const e of await db.getAll()) {
    if (e.lang !== lang || !String(e.cardId).startsWith(setId + '-')) continue;
    const o = owned.get(e.cardId) || { qty: 0, variants: new Set() };
    o.qty += e.qty;
    o.variants.add(e.variant);
    owned.set(e.cardId, o);
  }
  const official = set.cardCount?.official || 0;
  const cards = set.cards || [];
  const secret = (c) => /^\d+$/.test(c.localId) && official > 0 && parseInt(c.localId, 10) > official;
  const main = cards.filter((c) => !secret(c));
  const secrets = cards.filter(secret);
  const have = (arr) => arr.filter((c) => owned.has(c.id)).length;
  const pct = cards.length ? Math.round((have(cards) / cards.length) * 100) : 0;

  const FILTERS = {
    all: ['Toutes', () => true],
    owned: ['Possédées', (c) => owned.has(c.id)],
    missing: ['Manquantes', (c) => !owned.has(c.id)],
    secret: ['Secrètes', secret],
  };

  body.innerHTML = `
    <div class="set-head">
      ${set.logo ? `<img src="${set.logo}.webp" alt="" onerror="this.remove()">` : ''}
      <div>
        <h2>${esc(set.name)}</h2>
        <p class="muted small">${api.LANGS[lang]?.flag ?? ''} ${api.LANGS[lang]?.label ?? lang}${set.serie?.name ? ` · ${esc(set.serie.name)}` : ''}${set.releaseDate ? ` · ${dateFr(set.releaseDate)}` : ''}</p>
      </div>
    </div>
    <div class="progress big"><span style="width:${pct}%"></span></div>
    <p class="small">${have(cards)} / ${cards.length} cartes (${pct} %)${official ? ` · série principale ${have(main)}/${main.length}${secrets.length ? ` · secrètes ${have(secrets)}/${secrets.length}` : ''}` : ''}</p>
    ${cards.length ? '' : '<p class="empty small">La base TCGdex ne liste pas encore les cartes de cette série.</p>'}
    <div class="chips" id="setFilters">
      ${Object.entries(FILTERS).map(([k, [l]]) => `<button class="chip ${k === setFilter ? 'active' : ''}" data-f="${k}">${l}</button>`).join('')}
    </div>
    <div id="setGrid"></div>`;

  const drawSet = () => {
    const list = cards.filter(FILTERS[setFilter][1]);
    $('#setGrid', body).innerHTML = list.length
      ? `<div class="grid">${list.map((c) => {
          const o = owned.get(c.id);
          return `<button class="tile ${o ? '' : 'missing'}" data-id="${esc(c.id)}">
            <img loading="lazy" src="${api.img(c.image)}" alt="">
            ${o ? `<span class="qty">×${o.qty}</span>` : ''}
            <b>${esc(c.name)}</b>
            <small>${esc(c.localId)}${official ? '/' + official : ''}${secret(c) ? ' · Secrète' : ''}${o ? ' · ' + [...o.variants].map((v) => api.VARIANTS[v]).join(', ') : ''}</small>
          </button>`;
        }).join('')}</div>`
      : '<p class="empty small">Aucune carte.</p>';
    $$('.tile[data-id]', body).forEach((b) => { b.onclick = () => showCard(lang, b.dataset.id); });
  };
  drawSet();
  $$('#setFilters .chip', body).forEach((c) => {
    c.onclick = () => {
      setFilter = c.dataset.f;
      $$('#setFilters .chip', body).forEach((x) => x.classList.toggle('active', x === c));
      drawSet();
    };
  });
}

async function refreshPrices(items) {
  const btn = $('#refreshBtn');
  btn.disabled = true;
  api.clearCache();
  let done = 0, failed = 0;
  const queue = items.filter((e) => !e.custom); // cartes manuelles : pas de cote automatique
  const worker = async () => {
    while (queue.length) {
      const e = queue.shift();
      try {
        const card = await api.getCard(e.lang, e.cardId);
        if (card) {
          if (e.grading?.value == null) e.price = api.priceOf(card, e.variant);
          e.image ??= card.image;
          e.updatedAt = new Date().toISOString();
          await account.saveEntry(e);
        }
      } catch { failed++; }
      done++;
      btn.textContent = `Actualisation… ${done}/${items.length}`;
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  toast(failed ? `Cotes actualisées (${failed} échec(s))` : 'Cotes actualisées ✓', failed ? 'warn' : 'ok');
  renderCollection();
}

/** Cote d'une carte de la collection (bloc réaffiché seul après actualisation). */
function entryPriceHtml(e) {
  const gain = e.price && e.buyPrice != null && e.price.currency === 'EUR' ? (e.price.value - e.buyPrice) * e.qty : null;
  // Cartes manuelles et estimations gradées : valeur saisie à la main, rien à actualiser.
  const auto = !e.custom && e.grading?.value == null;
  return `
    <div class="price-main big"><small>Cote unitaire${e.price ? ' · ' + e.price.source : ''}</small><strong>${e.price ? money(e.price.value, e.price.currency) : '-'}</strong>
      ${e.qty > 1 && e.price ? `<small>Total ×${e.qty} : ${money(e.price.value * e.qty, e.price.currency)}</small>` : ''}
      ${gain != null ? `<small class="${gain >= 0 ? 'pos' : 'neg'}">${gain >= 0 ? '+' : ''}${money(gain)} vs achat</small>` : ''}
    </div>
    ${auto ? '<button type="button" class="btn small ghost" id="recheckBtn">↻ Actualiser la cote</button>' : ''}
    <p class="muted small">Ajoutée le ${dateFr(e.addedAt)}${e.price?.updated ? ` · cote du ${dateFr(e.price.updated)}` : ''}</p>`;
}

async function showEntry(uid) {
  const e = await db.get(uid);
  if (!e) return;
  const body = openSheet(`
    <div class="detail">
      <div class="detail-media">
        <img class="detail-img" id="entryImg" src="${e.ownPhoto || e.custom ? api.img(e.image) : api.img(e.image, 'high')}" alt="${esc(e.name)}">
        <div class="links">
          <label class="btn small ghost">📷 ${e.image ? 'Changer la photo' : 'Ajouter une photo'}<input type="file" accept="image/*" hidden id="photoInput"></label>
          ${e.ownPhoto && !e.custom ? '<button type="button" class="btn small ghost" id="officialImg">Image officielle</button>' : ''}
        </div>
      </div>
      <div class="detail-info">
        <h2>${esc(e.name)}</h2>
        ${e.grading ? `<p><span class="grade-badge big">🏅 ${esc(grading.gradeLabel(e.grading, { withMention: true }))}</span></p>` : ''}
        <p class="muted">${esc(e.setName)} · n° ${esc(numLabel(e))}${e.gem ? ' · ' + esc(e.rarity) : ''}</p>
        <p class="tags"><span class="badge">${api.LANGS[e.lang]?.flag ?? ''} ${api.LANGS[e.lang]?.label ?? e.lang}</span>${e.rarity ? `<span class="badge">${esc(e.rarity)}</span>` : ''}</p>
        <div id="entryPrice">${entryPriceHtml(e)}</div>
        ${e.custom || e.lang.startsWith('zh') ? chinaLinks(e) : ''}
      </div>
    </div>
    ${e.grading ? slabBoxHtml(e) : ''}
    ${pregradeBoxHtml(e)}
    <form class="form" id="editForm">
      <div class="row">
        <label>Variante<select class="input" name="variant">${Object.entries(api.VARIANTS).map(([k, v]) => `<option value="${k}" ${k === e.variant ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        <label>État<select class="input" name="condition">${Object.entries(CONDITIONS).map(([k, v]) => `<option value="${k}" ${k === e.condition ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      </div>
      <div class="row">
        <label>Quantité<input class="input" name="qty" type="number" min="0" value="${e.qty}" inputmode="numeric"></label>
        <label>Prix d'achat (€)<input class="input" name="buyPrice" type="number" min="0" step="0.01" value="${e.buyPrice ?? ''}" inputmode="decimal"></label>
        ${e.custom ? `<label>Valeur estimée (€)<input class="input" name="value" type="number" min="0" step="0.01" value="${e.price?.value ?? ''}" inputmode="decimal"></label>` : ''}
      </div>
      ${e.custom ? `<label>Nom anglais (pour la recherche de prix)<input class="input" name="altName" value="${esc(e.altName || '')}" autocomplete="off"></label>` : ''}
      <div class="grade-box">
        ${grading.formHtml(e.grading, { full: true })}
        <label class="btn small ghost slab-ai">✨ Lire l'étiquette du slab avec l'IA<input type="file" accept="image/*" hidden id="slabAiInput"></label>
      </div>
      <div class="row">
        <button class="btn primary">Enregistrer</button>
        ${e.custom ? '' : '<button type="button" class="btn ghost" id="openCard">Fiche & cote</button>'}
      </div>
      <button type="button" class="btn danger" id="delBtn">Retirer de la collection</button>
    </form>`);

  // Actualisation de la cote de cette carte seule (le formulaire en cours de saisie n'est pas touché).
  const bindRecheck = () => {
    const btn = $('#recheckBtn', body);
    if (!btn) return;
    btn.onclick = async () => {
      btn.disabled = true;
      btn.textContent = 'Actualisation…';
      const old = e.price;
      try {
        const card = await api.getFreshCard(e.lang, e.cardId);
        const price = card && api.priceOf(card, e.variant);
        if (price) {
          e.price = price;
          await account.saveEntry(e);
          const same = old && old.currency === price.currency && old.value === price.value;
          toast(same ? `Cote inchangée : ${money(price.value, price.currency)}`
            : `Nouvelle cote : ${money(price.value, price.currency)}${old ? ` (avant : ${money(old.value, old.currency)})` : ''}`, 'ok');
          if (currentRoute() === 'collection') renderCollection();
        } else toast(`Pas de cote disponible pour cette carte${old ? ', l\'ancienne est gardée' : ''}.`, 'warn');
      } catch (err) { toast(err.message, 'warn'); }
      $('#entryPrice', body).innerHTML = entryPriceHtml(e);
      bindRecheck();
    };
  };
  bindRecheck();

  const form = $('#editForm', body);
  grading.bindForm(form);
  let slabFromAi = null;
  let qrFromAi = null;

  // Lecture de l'étiquette par l'IA : remplit les champs de gradation.
  $('#slabAiInput', body).onchange = async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    if (!aiEnabled()) { toast('Connecte-toi pour utiliser l\'IA.', 'warn'); return; }
    const label = ev.target.closest('label');
    label.classList.add('busy');
    try {
      const canvas = await scanner.fileToCanvas(file, { crop: false });
      const d = await scanner.recognizeSlab(canvas);
      const g = grading.fromSlab(d.slab);
      slabFromAi = thumbnail(canvas, 360);
      qrFromAi = scanner.qrLink(await scanner.decodeQR(canvas).catch(() => null));
      form.graded.checked = true;
      $('.grade-fields', form).hidden = false;
      form.gCompany.value = g.company;
      form.gCompanyName.value = g.companyName || '';
      $('.other-company', form).hidden = g.company !== 'other';
      form.gGrade.value = g.grade;
      form.gLabel.value = g.label;
      form.gCert.value = g.cert;
      for (const [k, v] of Object.entries(g.sub)) if (form[`gSub_${k}`]) form[`gSub_${k}`].value = v;
      toast(`Étiquette lue : ${grading.gradeLabel(g, { withMention: true })}. Vérifie puis Enregistrer`, 'ok');
    } catch (err) {
      toast(err.message, 'warn');
    }
    label.classList.remove('busy');
    ev.target.value = '';
  };

  // Photos du slab (recto / verso), enregistrées tout de suite ; on y cherche aussi le QR code.
  $$('[data-slab]', body).forEach((input) => {
    input.onchange = async (ev) => {
      const file = ev.target.files[0];
      if (!file || !e.grading) return;
      const canvas = await scanner.fileToCanvas(file, { crop: false });
      e.grading[input.dataset.slab] = thumbnail(canvas, 360);
      const qr = !e.grading.qrUrl && scanner.qrLink(await scanner.decodeQR(canvas).catch(() => null));
      if (qr) e.grading.qrUrl = qr;
      await account.saveEntry(e);
      toast(qr ? 'Photo enregistrée et QR code lu ✓' : 'Photo du slab enregistrée ✓', 'ok');
      showEntry(uid);
    };
  });

  // Photo du QR code seul (plus fiable : bien net, en gros plan).
  $('[data-qr]', body)?.addEventListener('change', async (ev) => {
    const file = ev.target.files[0];
    if (!file || !e.grading) return;
    const text = await scanner.decodeQR(await scanner.fileToCanvas(file, { crop: false })).catch((err) => { toast(err.message, 'warn'); return null; });
    const url = scanner.qrLink(text);
    if (!text) return toast('Aucun QR code trouvé : reprends-le de plus près, bien net.', 'warn');
    if (!url) return toast(`QR code lu mais ce n'est pas un lien : « ${text.slice(0, 40)} »`, 'warn');
    e.grading.qrUrl = url;
    await account.saveEntry(e);
    toast('QR code enregistré ✓', 'ok');
    showEntry(uid);
  });

  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const qty = parseInt(f.qty, 10) || 0;
    if (qty <= 0) { await account.removeEntry(uid); toast('Carte retirée'); closeSheet(); if (currentRoute() === 'collection') renderCollection(); return; }
    const variantChanged = f.variant !== e.variant;
    Object.assign(e, { variant: f.variant, condition: f.condition, qty, buyPrice: f.buyPrice === '' ? null : parseFloat(f.buyPrice), updatedAt: new Date().toISOString() });
    if (e.custom) {
      e.altName = (f.altName || '').trim();
      e.price = f.value === '' ? null : { value: parseFloat(f.value), currency: 'EUR', source: 'Estimation perso', updated: e.updatedAt };
    }
    const wasEstimate = e.grading?.value != null;
    e.grading = grading.readForm(form, e.grading);
    if (slabFromAi) e.grading = e.grading ? { ...e.grading, slabFront: e.grading.slabFront || slabFromAi } : null;
    if (qrFromAi && e.grading && !e.grading.qrUrl) e.grading.qrUrl = qrFromAi;
    if (!e.custom) {
      if (e.grading?.value != null) {
        e.price = entryPrice(null, e.variant, e.grading);
      } else if (variantChanged || wasEstimate) {
        const card = await api.getCard(e.lang, e.cardId).catch(() => null);
        if (card) e.price = api.priceOf(card, e.variant);
      }
    }
    await account.saveEntry(e);
    toast('Enregistré ✓', 'ok');
    closeSheet();
    if (currentRoute() === 'collection') renderCollection();
  };
  if (!e.custom) $('#openCard', body).onclick = () => showCard(e.lang, e.cardId);

  // Photo perso : pour les cartes sans image dans la base (ex. japonaises) ou ajoutées à la main.
  $('#photoInput', body).onchange = async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    e.image = thumbnail(await scanner.fileToCanvas(file));
    e.ownPhoto = true;
    await account.saveEntry(e);
    toast('Photo enregistrée ✓', 'ok');
    showEntry(uid);
    if (currentRoute() === 'collection') renderCollection();
  };
  $('#officialImg', body)?.addEventListener('click', async () => {
    const card = await api.getCard(e.lang, e.cardId).catch(() => null);
    if (!card?.image) return toast('La base n\'a pas d\'image officielle pour cette carte.', 'warn');
    e.image = card.image;
    e.ownPhoto = false;
    await account.saveEntry(e);
    showEntry(uid);
    if (currentRoute() === 'collection') renderCollection();
  });
  $('#delBtn', body).onclick = async () => {
    if (!confirm(`Retirer ${e.name} de la collection ?`)) return;
    await account.removeEntry(uid);
    toast('Carte retirée');
    closeSheet();
    if (currentRoute() === 'collection') renderCollection();
  };
}

// --- Réglages ------------------------------------------------------------------------

function renderSettings() {
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  view.innerHTML = `
    <section class="page">
      <h1>Réglages</h1>
      <h3>Compte</h3>
      <div class="card-panel" id="accountBox"></div>

      <h3>Préférences</h3>
      <div class="card-panel form">
        <label>Langue par défaut des cartes<select class="input" id="setLang">${langOptions(settings.cardLang)}</select></label>
        <fieldset>
          <legend>Langues de lecture (OCR)</legend>
          <div class="checks">
            ${Object.entries(OCR_LANGS).map(([k, v]) => `<label class="check"><input type="checkbox" value="${k}" ${settings.ocrLangs.includes(k) ? 'checked' : ''}> ${v}</label>`).join('')}
          </div>
          <p class="muted small">Chaque langue ajoutée télécharge ~2 à 10 Mo une seule fois. Moins de langues = lecture plus rapide.</p>
        </fieldset>
      </div>

      <h3>Sauvegarde</h3>
      <div class="card-panel">
        <p class="muted small">${account.isLoggedIn()
          ? 'Ta collection est sauvegardée dans ton compte. L\'export reste utile comme copie de secours.'
          : 'Sans compte, la collection est stockée uniquement sur cet appareil. Exportez-la régulièrement.'}</p>
        <div class="row">
          <button class="btn ghost" id="exportBtn">Exporter (JSON)</button>
          <label class="btn ghost">Importer<input type="file" accept="application/json,.json" hidden id="importInput"></label>
        </div>
        <button class="btn ghost wide" id="csvBtn">Exporter en CSV (tableur)</button>
        <button class="btn danger wide" id="wipeBtn">Effacer toute la collection</button>
      </div>

      <h3>Installer l'application</h3>
      <div class="card-panel small">
        ${standalone ? '<p>✓ L\'application est installée.</p>' : `
        <p><b>Android (Chrome)</b> : menu ⋮ → « Installer l'application » (ou bouton Installer en haut).</p>
        <p><b>iPhone (Safari)</b> : bouton Partager → « Sur l'écran d'accueil ».</p>`}
      </div>

      <p class="muted small credits">Données et images : <a href="https://tcgdex.dev" target="_blank" rel="noopener">TCGdex</a>. Cotes Cardmarket / TCGplayer fournies par TCGdex, à titre indicatif.
      Lecture de texte : Tesseract.js. Pokémon et les noms associés sont des marques de Nintendo, The Pokémon Company et Creatures. Application non officielle.</p>
    </section>`;

  $('#setLang').onchange = (e) => { settings.cardLang = e.target.value; db.saveSettings(settings); toast('Enregistré ✓', 'ok'); };
  $$('.checks input').forEach((cb) => {
    cb.onchange = () => {
      const langs = $$('.checks input:checked').map((c) => c.value);
      if (!langs.length) { cb.checked = true; return toast('Gardez au moins une langue.', 'warn'); }
      settings.ocrLangs = langs;
      db.saveSettings(settings);
    };
  });
  renderAccountBox();

  $('#exportBtn').onclick = async () => {
    const items = await db.getAll();
    download(`pokecollec-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ app: 'pokecollec', version: 1, items }, null, 2), 'application/json');
  };
  $('#csvBtn').onclick = async () => {
    const items = await db.getAll();
    const cols = ['name', 'setName', 'localId', 'total', 'lang', 'variant', 'condition', 'qty', 'buyPrice', 'price', 'currency', 'cardId'];
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = items.map((e) => cols.map((c) => cell(c === 'price' ? e.price?.value : c === 'currency' ? e.price?.currency : e[c])).join(';'));
    download(`pokecollec-${new Date().toISOString().slice(0, 10)}.csv`, '﻿' + [cols.join(';'), ...rows].join('\n'), 'text/csv');
  };
  $('#importInput').onchange = async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const items = (Array.isArray(data) ? data : data.items || []).filter((i) => i && i.uid && i.cardId && i.lang);
      if (!items.length) throw new Error('aucune carte valide');
      await account.saveMany(items);
      toast(`${items.length} carte(s) importée(s) ✓`, 'ok');
    } catch (err) {
      toast(`Import impossible : ${err.message}`, 'warn');
    }
    ev.target.value = '';
  };
  $('#wipeBtn').onclick = async () => {
    const where = account.isLoggedIn() ? 'de ton compte (sur tous tes appareils)' : 'de cet appareil';
    if (!confirm(`Effacer définitivement toute la collection ${where} ?`)) return;
    await account.removeAll();
    toast('Collection effacée');
  };
}

// --- Compte ---------------------------------------------------------------------------

function timeAgo(iso) {
  if (!iso) return 'jamais';
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return 'à l\'instant';
  if (s < 3600) return `il y a ${Math.round(s / 60)} min`;
  return dateFr(iso);
}

async function renderAccountBox() {
  const box = $('#accountBox');
  if (!box) return;
  const s = account.session();
  const cfg = await account.serverConfig(); // null = ancien relais (pseudo + code d'invitation)
  if (!$('#accountBox')) return;

  if (!s) {
    let mode = 'login';
    let notice = '';
    const draw = () => {
      const emailAuth = !!cfg?.emailAuth;
      const needInvite = !cfg || cfg.registration === 'invite';
      const closed = cfg?.registration === 'closed';
      const fields = {
        login: `<label>${emailAuth ? 'Pseudo ou email' : 'Pseudo'}<input class="input" name="login" autocomplete="username" autocapitalize="none" spellcheck="false" required></label>
          <label>Mot de passe<input class="input" name="password" type="password" autocomplete="current-password" required></label>`,
        register: closed ? '<p class="muted">Les inscriptions sont fermées pour le moment.</p>' : `
          <label>Pseudo<input class="input" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" required minlength="3" maxlength="24"></label>
          ${emailAuth ? '<label>Email<input class="input" name="email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" required></label>' : ''}
          <label>Mot de passe<input class="input" name="password" type="password" autocomplete="new-password" required minlength="8"></label>
          ${needInvite ? `<label>Code d'invitation<input class="input" name="invite" autocomplete="off" autocapitalize="none" placeholder="donné par l'administrateur"></label>` : ''}
          ${emailAuth ? '<p class="muted small">Un lien de confirmation sera envoyé à ton adresse. En créant un compte, tu acceptes que ta collection soit stockée sur le serveur de PokeCollec.</p>' : ''}`,
        forgot: `<label>Email du compte<input class="input" name="email" type="email" autocomplete="email" autocapitalize="none" required></label>
          <p class="muted small">Tu recevras un lien pour choisir un nouveau mot de passe.</p>`,
      }[mode];
      const label = { login: 'Se connecter', register: 'Créer mon compte', forgot: 'Recevoir le lien' }[mode];
      box.innerHTML = `
        <div class="seg">
          <button type="button" data-mode="login" class="${mode !== 'register' ? 'active' : ''}">Se connecter</button>
          <button type="button" data-mode="register" class="${mode === 'register' ? 'active' : ''}">Créer un compte</button>
        </div>
        ${notice ? `<p class="gem-hint small">${notice}</p>` : ''}
        <form class="form" id="authForm">
          ${fields}
          ${mode === 'register' && closed ? '' : `<button class="btn primary">${label}</button>`}
          <p class="small neg" id="authErr"></p>
        </form>
        ${mode === 'login' && emailAuth ? '<button type="button" class="btn small ghost" id="forgotBtn">Mot de passe oublié ?</button>' : ''}
        ${mode === 'forgot' ? '<button type="button" class="btn small ghost" data-mode="login">← Retour</button>' : ''}
        <p class="muted small">Avec un compte : collection sauvegardée en ligne et synchronisée entre tes appareils, lecture des cartes par IA.
          Sans compte : tout reste sur cet appareil, lecture classique.</p>`;
      $$('[data-mode]', box).forEach((b) => { b.onclick = () => { mode = b.dataset.mode; notice = ''; draw(); }; });
      $('#forgotBtn', box)?.addEventListener('click', () => { mode = 'forgot'; notice = ''; draw(); });
      const form = $('#authForm', box);
      form.onsubmit = async (e) => {
        e.preventDefault();
        const f = Object.fromEntries(new FormData(form));
        const btn = $('button.primary', form);
        const err = $('#authErr', box);
        btn.disabled = true;
        err.textContent = '';
        try {
          if (mode === 'forgot') {
            await account.forgotPassword(f.email.trim());
            mode = 'login';
            notice = `📧 Si un compte existe pour ${esc(f.email.trim())}, un lien vient d'y être envoyé (pense aux spams).`;
            return draw();
          }
          const who = (f.login || f.username).trim();
          const n = await account.unownedLocalCount();
          // Jamais de perte : refuser annule la connexion au lieu d'effacer les cartes.
          if (n > 0 && !confirm(`Les ${n} carte(s) de cet appareil vont être ajoutées à ton compte « ${who} ».\n\nOK pour continuer, Annuler pour ne pas te connecter (rien n'est effacé).`)) {
            btn.disabled = false;
            return;
          }
          if (mode === 'login') {
            await account.login(who, f.password, { keepLocal: true });
          } else {
            const r = await account.register({ username: who, email: f.email?.trim(), password: f.password, invite: f.invite || '' }, { keepLocal: true });
            if (r.pending) {
              mode = 'login';
              notice = `📧 Compte créé ! Ouvre le lien envoyé à <b>${esc(r.email)}</b> pour l'activer (pense aux spams).`;
              return draw();
            }
          }
          toast(`Bienvenue ${who} ✓`, 'ok');
          renderSettings();
        } catch (e2) {
          err.textContent = e2.message;
          if (e2.code === 'unverified') {
            err.insertAdjacentHTML('beforeend', ' <button type="button" class="btn small ghost" id="resendBtn">Renvoyer le lien</button>');
            $('#resendBtn', box).onclick = async (ev) => {
              ev.target.disabled = true;
              try { await account.resendVerification((f.login || '').trim()); toast('Lien renvoyé 📧', 'ok'); } catch (e3) { toast(e3.message, 'warn'); }
            };
          }
          btn.disabled = false;
        }
      };
    };
    draw();
    return;
  }

  box.innerHTML = `
    <p><b>${esc(s.username)}</b>${s.isAdmin ? ' <span class="badge ok">administrateur</span>' : ''}</p>
    <p class="small muted" id="accInfo">Chargement…</p>
    <div class="row">
      <button class="btn ghost" id="syncBtn">↻ Synchroniser</button>
      <button class="btn ghost" id="logoutBtn">Se déconnecter</button>
    </div>
    ${cfg ? '<a class="btn ghost wide" href="#/offers">✨ Plus de scans IA ›</a>' : ''}
    <div id="emailBox"></div>
    <details class="sub">
      <summary>Changer le mot de passe</summary>
      <form class="form" id="pwForm">
        <label>Mot de passe actuel<input class="input" name="old" type="password" autocomplete="current-password" required></label>
        <label>Nouveau mot de passe<input class="input" name="new" type="password" autocomplete="new-password" minlength="8" required></label>
        <button class="btn primary">Changer</button>
      </form>
    </details>
    ${cfg ? `<details class="sub">
      <summary>Supprimer mon compte</summary>
      <form class="form" id="delForm">
        <p class="small">Ton compte, ta collection en ligne et tes photos seront effacés définitivement, sur tous tes appareils. Exporte ta collection avant si tu veux la garder.</p>
        <label>Mot de passe<input class="input" name="password" type="password" autocomplete="current-password" required></label>
        <button class="btn danger">Supprimer définitivement</button>
      </form>
    </details>` : ''}
    ${s.isAdmin ? '<a class="btn primary wide" href="#/admin">🛠 Administration ›</a>' : ''}`;

  const info = $('#accInfo', box);
  const refreshInfo = async () => {
    const pending = account.pendingCount();
    let ai = '';
    try {
      const m = await account.me();
      ai = aiStatusText(m.ai);
      if (cfg) drawEmail(m.user);
    } catch (err) {
      if (!account.isLoggedIn()) return renderSettings();
      ai = `Serveur : ${err.message}`;
    }
    info.innerHTML = `${ai}<br>Dernière synchro : ${timeAgo(account.lastSyncAt())}${pending ? ` · ${pending} modification(s) en attente` : ''}${account.lastError ? `<br><span class="neg">${esc(account.lastError)}</span>` : ''}`;
  };

  // Adresse email : affichage, ajout (comptes créés avant les emails) ou changement.
  const drawEmail = (u) => {
    const eb = $('#emailBox', box);
    if (!eb) return;
    eb.innerHTML = `
      ${u.email ? `<p class="small">📧 ${esc(u.email)}${u.emailVerified ? '' : ' <span class="badge warn">à confirmer</span>'}</p>`
        : '<p class="small gem-hint">Ajoute ton adresse email : elle sert à récupérer ton compte si tu oublies ton mot de passe.</p>'}
      <details class="sub" ${u.email ? '' : 'open'}>
        <summary>${u.email ? 'Changer d’adresse email' : 'Ajouter mon email'}</summary>
        <form class="form" id="emailForm">
          <label>Email<input class="input" name="email" type="email" autocomplete="email" autocapitalize="none" required></label>
          <label>Mot de passe<input class="input" name="password" type="password" autocomplete="current-password" required></label>
          <button class="btn primary">Envoyer le lien de confirmation</button>
        </form>
      </details>`;
    $('#emailForm', eb).onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      try {
        await account.changeEmail(f.email.trim(), f.password);
        toast(`📧 Lien envoyé à ${f.email.trim()} : ouvre-le pour confirmer`, 'ok');
        e.target.reset();
      } catch (err) { toast(err.message, 'warn'); }
    };
  };
  refreshInfo();

  $('#syncBtn', box).onclick = async (e) => {
    e.target.disabled = true;
    try {
      const n = await account.sync();
      toast(n ? `${n} carte(s) mise(s) à jour ✓` : 'Collection à jour ✓', 'ok');
    } catch (err) {
      toast(`Synchro impossible : ${err.message}`, 'warn');
    }
    e.target.disabled = false;
    refreshInfo();
  };
  $('#logoutBtn', box).onclick = async () => {
    const pending = account.pendingCount();
    if (!confirm(`Se déconnecter ? La collection sera retirée de cet appareil (elle reste dans ton compte).${pending ? `\n⚠ ${pending} modification(s) pas encore envoyée(s) seront tentées avant.` : ''}`)) return;
    await account.logout();
    toast('Déconnecté');
    renderSettings();
  };
  $('#pwForm', box).onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      await account.changePassword(f.old, f.new);
      toast('Mot de passe changé ✓ (tes autres appareils devront se reconnecter)', 'ok');
      e.target.reset();
    } catch (err) {
      toast(err.message, 'warn');
    }
  };
  $('#delForm', box)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!confirm('Supprimer définitivement ton compte et toute ta collection en ligne ?')) return;
    try {
      await account.deleteAccount(new FormData(e.target).get('password'));
      toast('Compte supprimé');
      renderSettings();
    } catch (err) { toast(err.message, 'warn'); }
  });
}

/** « Scans IA aujourd'hui : 3 / 10 · 25 crédits · Pass Plus jusqu'au … ». */
function aiStatusText(a) {
  if (!a) return '';
  const parts = [a.limit == null ? `Scans IA aujourd'hui : ${a.used} (illimité)` : `Scans IA aujourd'hui : ${a.used} / ${a.limit}`];
  if (a.credits) parts.push(`${a.credits} crédit(s) de scan`);
  if (a.planUntil) parts.push(`pass jusqu'au ${dateFr(a.planUntil)}`);
  if (a.freePaused) parts.push('<span class="neg">scans gratuits en pause pour aujourd’hui</span>');
  return parts.join(' · ');
}

// --- Liens reçus par email ---------------------------------------------------------------

async function renderVerify(token) {
  view.innerHTML = '<section class="page"><h1>Confirmation</h1><p class="muted">Vérification de ton adresse…</p></section>';
  try {
    const r = await account.verifyEmail(token);
    toast(`Adresse confirmée ✓ Bienvenue ${r.user.username} !`, 'ok');
    location.hash = '#/settings';
  } catch (err) {
    view.innerHTML = `<section class="page"><h1>Confirmation</h1><p class="neg">${esc(err.message)}</p><a class="btn primary" href="#/settings">Aller au compte</a></section>`;
  }
}

function renderReset(token) {
  view.innerHTML = `
    <section class="page">
      <h1>Nouveau mot de passe</h1>
      <form class="card-panel form" id="resetForm">
        <label>Nouveau mot de passe<input class="input" name="password" type="password" autocomplete="new-password" minlength="8" required></label>
        <label>Confirme-le<input class="input" name="confirm" type="password" autocomplete="new-password" minlength="8" required></label>
        <button class="btn primary">Enregistrer et me connecter</button>
        <p class="small neg" id="resetErr"></p>
      </form>
    </section>`;
  $('#resetForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    if (f.password !== f.confirm) { $('#resetErr').textContent = 'Les deux mots de passe sont différents'; return; }
    try {
      const r = await account.resetPassword(token, f.password);
      toast(`Mot de passe changé ✓ Bienvenue ${r.user.username}`, 'ok');
      location.hash = '#/settings';
    } catch (err) { $('#resetErr').textContent = err.message; }
  };
}

// --- Offres (plus de scans IA) ---------------------------------------------------------------

async function renderOffers() {
  const paid = /paid=1/.test(location.hash);
  view.innerHTML = `
    <section class="page">
      <a class="btn small ghost reel-back" href="#/settings">← Réglages</a>
      <h1>✨ Plus de scans IA</h1>
      ${paid ? '<p class="badge ok">Merci ! Ton achat est pris en compte (quelques secondes peuvent être nécessaires).</p>' : ''}
      <p class="muted small" id="offStatus">${account.isLoggedIn() ? 'Chargement…' : 'Connecte-toi pour voir tes scans.'}</p>
      <div id="offList"><p class="muted">Chargement des offres…</p></div>
      <p class="muted small">Sans IA, l'appli continue de lire les cartes avec la lecture classique (gratuite, illimitée).
        Paiement sécurisé par Stripe : PokeCollec ne voit jamais ta carte bancaire.</p>
      <div id="offHistory"></div>
    </section>`;
  const fmt = (o) => `${(o.priceCents / 100).toFixed(2).replace('.', ',')} ${o.currency === 'eur' ? '€' : o.currency.toUpperCase()}`;
  try {
    const [{ offers, payable }, me] = await Promise.all([account.offers(), account.isLoggedIn() ? account.me().catch(() => null) : null]);
    if (me) $('#offStatus').innerHTML = aiStatusText(me.ai);
    $('#offList').innerHTML = offers.length ? offers.map((o) => `
      <div class="card-panel offer">
        <div><b>${esc(o.name)}</b><p class="small muted">${esc(o.description)}</p></div>
        <div class="offer-buy"><strong>${fmt(o)}</strong>
          <button class="btn ${payable ? 'primary' : 'ghost'}" data-offer="${esc(o.id)}" ${payable && account.isLoggedIn() ? '' : 'disabled'}>${payable ? 'Choisir' : 'Bientôt'}</button></div>
      </div>`).join('') : '<p class="muted">Aucune offre pour le moment.</p>';
    $$('[data-offer]').forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const { url } = await account.checkout(b.dataset.offer);
          location.href = url; // page de paiement Stripe
        } catch (err) { toast(err.message, 'warn'); b.disabled = false; }
      };
    });
    if (account.isLoggedIn()) {
      const { payments } = await account.payments();
      if (payments.length) {
        $('#offHistory').innerHTML = `<h3>Mes achats</h3><ul class="small">${payments.map((p) => `<li>${dateFr(p.at)} · ${esc(p.name || '')} · ${p.status === 'manual' ? 'offert' : fmt({ priceCents: p.amountCents, currency: p.currency })}</li>`).join('')}</ul>`;
      }
    }
  } catch (err) {
    $('#offList').innerHTML = `<p class="neg">${esc(err.message)}</p>`;
  }
}

// --- Séries : liste de toutes les extensions ------------------------------------------------

let seriesState = { lang: null, q: '', started: true };

/** Cartes possédées par extension : Map(setId → Map(cardId → entrées)). */
function ownedBySet(items, lang) {
  const map = new Map();
  for (const e of items) {
    if (e.lang !== lang || e.custom || !e.setId) continue;
    if (!map.has(e.setId)) map.set(e.setId, new Map());
    const cards = map.get(e.setId);
    if (!cards.has(e.cardId)) cards.set(e.cardId, []);
    cards.get(e.cardId).push(e);
  }
  return map;
}

async function renderSeries() {
  const lang = seriesState.lang || settings.cardLang;
  view.innerHTML = `
    <section class="page">
      <h1>Séries</h1>
      <div class="seg seg-series">
        <button type="button" data-started="1" class="${seriesState.started ? 'active' : ''}">Mes séries</button>
        <button type="button" data-started="" class="${seriesState.started ? '' : 'active'}">Toutes les séries</button>
      </div>
      <div class="toolbar-series">
        <select class="input" id="serLang">${langOptions(lang)}</select>
        <input class="input" id="serQ" placeholder="Rechercher une série…" value="${esc(seriesState.q)}">
      </div>
      <div id="seriesList"><div class="loader">Chargement des séries…</div></div>
    </section>`;

  $('#serLang').onchange = (e) => { seriesState.lang = e.target.value; renderSeries(); };

  let series;
  let owned;
  try {
    const [s, items] = await Promise.all([api.getSeriesWithSets(lang), db.getAll()]);
    series = s;
    owned = ownedBySet(items, lang);
  } catch (err) {
    $('#seriesList').innerHTML = `<p class="empty">Erreur réseau : ${esc(err.message)}</p>`;
    return;
  }

  const draw = () => {
    const q = api.normalize(seriesState.q);
    const html = series.map((serie) => {
      const sets = [...serie.sets].reverse().filter((s) =>
        (!q || api.normalize(`${s.name} ${s.id} ${serie.name}`).includes(q)) &&
        (!seriesState.started || owned.has(s.id)));
      if (!sets.length) return '';
      return `<section class="group">
        <header class="group-head"><div><b>${esc(serie.name)}</b><small>${sets.length} extension(s)</small></div></header>
        <div class="set-grid">${sets.map((s) => {
          const total = s.cardCount?.official || s.cardCount?.total || 0;
          const have = owned.get(s.id)?.size || 0;
          const pct = total ? Math.min(100, Math.round((have / total) * 100)) : 0;
          const pic = s.logo ? `${s.logo}.webp` : s.symbol ? `${s.symbol}.webp` : '';
          return `<button class="set-tile ${have ? 'started' : ''}" data-set="${esc(s.id)}">
            <div class="set-logo">${pic ? `<img loading="lazy" src="${pic}" alt="" onerror="this.replaceWith(Object.assign(document.createElement('span'),{textContent:'${esc(s.id)}'}))">` : `<span>${esc(s.id)}</span>`}</div>
            <b>${esc(s.name)}</b>
            <small>${total} cartes${have ? ` · ${have} possédée(s)` : ''}</small>
            ${have ? `<div class="progress"><span style="width:${pct}%"></span></div>` : ''}
          </button>`;
        }).join('')}</div>
      </section>`;
    }).join('');
    $$('.seg-series button', view).forEach((b) => b.classList.toggle('active', !!b.dataset.started === seriesState.started));
    $('#seriesList').innerHTML = html || (seriesState.started && !q
      ? `<p class="empty">Tu n'as encore commencé aucune série${owned.size ? '' : ' dans cette langue'}.</p>
         <button class="btn primary wide" id="serShowAll">Afficher toutes les séries</button>`
      : '<p class="empty">Aucune série ne correspond.</p>');
    $('#serShowAll')?.addEventListener('click', () => { seriesState.started = false; draw(); });
    $$('.set-tile', view).forEach((b) => {
      b.onclick = () => {
        // Depuis « Commencées », on ouvre directement sur les cartes possédées.
        reelFilter = seriesState.started ? 'owned' : 'all';
        location.hash = `#/serie/${lang}/${encodeURIComponent(b.dataset.set)}`;
      };
    });
  };
  draw();

  $('#serQ').oninput = (e) => { seriesState.q = e.target.value; draw(); };
  $$('.seg-series button', view).forEach((b) => {
    b.onclick = () => { seriesState.started = !!b.dataset.started; draw(); window.scrollTo(0, 0); };
  });
}

// --- Visionneuse verticale plein écran d'une série ---------------------------------------

let reelFilter = 'all';

async function renderSerieView(lang, setId) {
  if (!lang || !setId) { location.hash = '#/series'; return; }
  document.body.classList.add('reel-mode');
  // Hauteur réelle de la barre du haut (encoche iPhone incluse) pour que chaque carte remplisse l'écran.
  document.documentElement.style.setProperty('--topbar-real', `${$('.topbar').offsetHeight}px`);
  view.innerHTML = '<div class="loader">Chargement de la série…</div>';

  let set;
  try {
    set = await api.getSet(lang, setId);
  } catch (err) {
    view.innerHTML = `<section class="page"><a class="back" href="#/series">‹ Séries</a><p class="empty">Erreur : ${esc(err.message)}</p></section>`;
    return;
  }
  if (!set) {
    view.innerHTML = `<section class="page"><a class="back" href="#/series">‹ Séries</a><p class="empty">Série introuvable.</p></section>`;
    return;
  }

  const official = set.cardCount?.official || 0;
  const cards = set.cards || [];
  const secret = (c) => /^\d+$/.test(c.localId) && official > 0 && parseInt(c.localId, 10) > official;
  let owned = ownedBySet(await db.getAll(), lang).get(setId) || new Map();
  const details = new Map(); // cardId → fiche complète (chargée à l'affichage)

  const FILTERS = {
    all: ['Toutes', () => true],
    owned: ['Possédées', (c) => owned.has(c.id)],
    missing: ['Manquantes', (c) => !owned.has(c.id)],
    secret: ['Secrètes', secret],
  };

  view.innerHTML = `
    <div class="reel-head">
      <div class="reel-top">
        <a class="btn small ghost reel-back" href="#/series">‹ Séries</a>
        <div class="reel-title"><b>${esc(set.name)}</b><small id="reelCount"></small></div>
      </div>
      <div class="chips" id="reelFilters">
        ${Object.entries(FILTERS).map(([k, [l]]) => `<button class="chip ${k === reelFilter ? 'active' : ''}" data-f="${k}">${l}</button>`).join('')}
      </div>
    </div>
    <div class="reel" id="reel"></div>`;
  const reel = $('#reel');

  const ownedHtml = (cardId) => {
    const entries = owned.get(cardId);
    if (!entries?.length) return '<span class="muted small">Pas dans ta collection</span>';
    return entries.map((e) => `<button class="chip ok" data-uid="${e.uid}" title="Modifier">✎ ${e.grading ? `🏅 ${esc(grading.gradeLabel(e.grading))} · ` : ''}${api.VARIANTS[e.variant] ?? e.variant}${e.grading ? '' : ` · ${esc(e.condition)}`} ×${e.qty}</button>`).join('');
  };

  const imageFor = (c) => {
    if (c.image) return api.img(c.image, 'high');
    const photo = owned.get(c.id)?.find((e) => e.image)?.image; // ta photo, si la base n'a pas d'image
    return photo ? api.img(photo) : null;
  };

  const slideHtml = (c, i, n) => {
    const src = imageFor(c);
    return `<section class="slide" data-id="${esc(c.id)}">
      <div class="slide-img">${src
        ? `<img loading="lazy" src="${src}" alt="${esc(c.name)}">`
        : `<div class="no-img"><b>${esc(c.name)}</b><span>Pas d'image dans la base</span></div>`}</div>
      <div class="slide-info">
        <div class="slide-title">
          <b>${esc(c.name)}</b>
          <span class="muted small">n° ${esc(c.localId)}${official ? '/' + official : ''}${secret(c) ? ' · Secrète' : ''} · ${i + 1}/${n}</span>
        </div>
        <div class="slide-meta muted small" data-meta>…</div>
        <div class="slide-owned" data-owned>${ownedHtml(c.id)}</div>
        <div class="slide-actions">
          <button class="btn primary small" data-add>+ Ajouter</button>
          <button class="btn ghost small" data-fiche>Fiche & cote</button>
        </div>
      </div>
    </section>`;
  };

  // Détails (rareté, variantes, cote) chargés quand la carte arrive à l'écran.
  const fillMeta = async (slide) => {
    const id = slide.dataset.id;
    if (slide.dataset.loaded) return;
    slide.dataset.loaded = '1';
    let card = details.get(id);
    if (!card) {
      card = await api.getCard(lang, id).catch(() => null);
      if (card) details.set(id, card);
    }
    const meta = $('[data-meta]', slide);
    if (!card) { meta.textContent = ''; return; }
    const p = api.priceOf(card, 'normal');
    const pr = card.variants?.reverse ? api.priceOf(card, 'reverse') : null;
    meta.innerHTML = [
      card.rarity && card.rarity !== 'None' ? esc(card.rarity) : '',
      api.availableVariants(card).map((v) => api.VARIANTS[v]).join(', '),
      p ? `<b class="price-inline">${money(p.value, p.currency)}</b>` : 'pas de cote',
      pr && pr.value !== p?.value ? `reverse ${money(pr.value, pr.currency)}` : '',
    ].filter(Boolean).join(' · ');
  };

  const observer = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      fillMeta(en.target);
      // Précharge la carte suivante pour un défilement fluide.
      const next = en.target.nextElementSibling;
      if (next) fillMeta(next);
    }
  }, { root: reel, threshold: 0.5 });

  const build = () => {
    const list = cards.filter(FILTERS[reelFilter][1]);
    observer.disconnect();
    reel.scrollTop = 0;
    reel.innerHTML = list.length
      ? list.map((c, i) => slideHtml(c, i, list.length)).join('')
      : `<div class="slide empty-slide"><p class="empty">${cards.length ? 'Aucune carte pour ce filtre.' : 'La base ne liste pas encore les cartes de cette série.'}</p></div>`;
    $$('.slide[data-id]', reel).forEach((s) => observer.observe(s));
    const have = cards.filter((c) => owned.has(c.id)).length;
    $('#reelCount').textContent = `${have}/${cards.length} possédée(s)${official ? ` · ${official} officielles` : ''}`;
  };
  build();

  $$('#reelFilters .chip').forEach((c) => {
    c.onclick = () => {
      reelFilter = c.dataset.f;
      $$('#reelFilters .chip').forEach((x) => x.classList.toggle('active', x === c));
      build();
    };
  });

  reel.addEventListener('click', (ev) => {
    const slide = ev.target.closest('.slide[data-id]');
    if (!slide) return;
    const chip = ev.target.closest('[data-uid]');
    if (chip) return showEntry(chip.dataset.uid); // modifier un exemplaire possédé
    if (ev.target.closest('[data-add], [data-fiche]')) return showCard(lang, slide.dataset.id);
  });

  // Collection modifiée (ajout, édition, synchro) : mise à jour des exemplaires affichés.
  const onChanged = async () => {
    owned = ownedBySet(await db.getAll(), lang).get(setId) || new Map();
    $$('.slide[data-id]', reel).forEach((s) => { $('[data-owned]', s).innerHTML = ownedHtml(s.dataset.id); });
    const have = cards.filter((c) => owned.has(c.id)).length;
    $('#reelCount').textContent = `${have}/${cards.length} possédée(s)${official ? ` · ${official} officielles` : ''}`;
  };
  account.events.addEventListener('changed', onChanged);

  leaveView = () => {
    observer.disconnect();
    account.events.removeEventListener('changed', onChanged);
    document.body.classList.remove('reel-mode');
  };
}

// --- Administration des comptes -----------------------------------------------------------

function randomCode(length, alphabet = 'abcdefghjkmnpqrstuvwxyz23456789') {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}
const newPassword = () => randomCode(4) + '-' + randomCode(4) + '-' + randomCode(4);

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copié ✓', 'ok');
  } catch {
    prompt('Copie ce texte :', text);
  }
}

let adminData = null;
let adminFilter = '';

async function renderAdmin() {
  const s = account.session();
  if (!s?.isAdmin) {
    view.innerHTML = `<section class="page"><h1>Administration</h1><p class="empty">Réservé aux administrateurs.</p>
      <a class="btn ghost" href="#/settings">‹ Réglages</a></section>`;
    return;
  }
  view.innerHTML = `<section class="page"><a class="back" href="#/settings">‹ Réglages</a><h1>Administration</h1><div class="loader">Chargement…</div></section>`;
  try {
    adminData = await account.adminOverview();
  } catch (err) {
    view.innerHTML = `<section class="page"><a class="back" href="#/settings">‹ Réglages</a><h1>Administration</h1>
      <p class="empty">Erreur : ${esc(err.message)}</p></section>`;
    return;
  }
  drawAdmin();
}

function drawAdmin() {
  const { settings: st, stats, users, offers = [] } = adminData;
  const onprem = st.aiFreeGlobalDaily !== undefined; // serveur auto-hébergé (offres, plafonds, emails)
  const euro = (c) => `${(c / 100).toFixed(2).replace('.', ',')} €`;
  view.innerHTML = `
    <section class="page">
      <a class="back" href="#/settings">‹ Réglages</a>
      <h1>Administration</h1>
      <div class="stats stats4">
        <div><small>Comptes</small><strong>${stats.users}</strong><small>${stats.activeUsers} actifs (30 j)</small></div>
        <div><small>Cartes</small><strong>${stats.cards}</strong><small>tous comptes</small></div>
        <div><small>IA aujourd'hui</small><strong>${stats.aiToday}</strong><small>scans</small></div>
        <div><small>IA ce mois</small><strong>${stats.aiMonth}</strong><small>≈ ${money(stats.aiMonthCostEur)}</small></div>
      </div>
      ${onprem ? `<div class="stats stats4">
        <div><small>Nouveaux</small><strong>${stats.newUsersWeek}</strong><small>sur 7 jours</small></div>
        <div><small>IA gratuite</small><strong>${stats.aiFreeToday}</strong><small>/ ${st.aiFreeGlobalDaily} auj.</small></div>
        <div><small>IA totale</small><strong>${stats.aiToday}</strong><small>/ ${st.aiTotalGlobalDaily} auj.</small></div>
        <div><small>Ventes</small><strong>${money(stats.revenueMonthEur)}</strong><small>ce mois</small></div>
      </div>` : ''}

      <h3>Inscriptions et quotas</h3>
      <form class="card-panel form" id="admSettings">
        <label>Nouvelles inscriptions
          <select class="input" name="registration">
            ${onprem ? `<option value="open" ${st.registration === 'open' ? 'selected' : ''}>Ouvertes à tous (email vérifié)</option>` : ''}
            <option value="invite" ${st.registration === 'invite' ? 'selected' : ''}>Ouvertes avec le code d'invitation</option>
            <option value="closed" ${st.registration === 'closed' ? 'selected' : ''}>Fermées</option>
          </select>
        </label>
        ${onprem && st.emailVerification !== undefined ? `<label class="check"><input type="checkbox" name="emailVerification" ${st.emailVerification ? 'checked' : ''}> Vérification de l'email obligatoire à l'inscription</label>
        <p class="muted small">Décoché : les nouveaux comptes sont actifs tout de suite, sans lien à confirmer (pratique pour des tests, à réactiver ensuite).</p>` : ''}
        <label>Code d'invitation
          <div class="input-row">
            <input class="input" name="inviteCode" value="${esc(st.inviteCode)}" placeholder="${st.inviteFromSecret ? '(défini sur le serveur)' : 'aucun'}" autocomplete="off" autocapitalize="none">
            <button type="button" class="btn ghost small" id="genInvite">Générer</button>
            <button type="button" class="btn ghost small" id="copyInvite">Copier</button>
          </div>
        </label>
        <p class="muted small">À donner aux personnes autorisées à créer un compte. Changer le code n'affecte pas les comptes existants.</p>
        <label>Scans IA par jour et par compte (par défaut)
          <input class="input" name="aiDailyQuota" type="number" min="0" max="10000" value="${st.aiDailyQuota}" inputmode="numeric">
        </label>
        <p class="muted small">Les administrateurs n'ont pas de limite. Un quota personnalisé peut être réglé par compte.</p>
        ${onprem ? `<label>Plafond global des scans gratuits par jour
          <input class="input" name="aiFreeGlobalDaily" type="number" min="0" value="${st.aiFreeGlobalDaily}" inputmode="numeric"></label>
        <p class="muted small">Au-delà, les scans gratuits passent en lecture classique pour tout le monde jusqu'au lendemain (les pass et crédits continuent).</p>
        <label>Plafond absolu par jour (gratuits + payants)
          <input class="input" name="aiTotalGlobalDaily" type="number" min="0" value="${st.aiTotalGlobalDaily}" inputmode="numeric"></label>
        <p class="muted small">Coupe-circuit de la facture IA. 1 pré-grading compte pour 2 scans.</p>` : ''}
        <button class="btn primary">Enregistrer</button>
      </form>

      ${adminData.services ? servicesHtml(adminData.services) : ''}

      ${onprem ? `<h3>Offres</h3>
      <div class="card-panel">
        ${offers.map((o) => `<button class="user-row ${o.active ? '' : 'off'}" data-offer="${esc(o.id)}">
          <div class="user-main"><b>${esc(o.name)}</b> ${o.active ? '' : '<span class="badge warn">masquée</span>'}</div>
          <small>${euro(o.priceCents)} · ${o.kind === 'pack' ? `${o.scans} crédits` : `${o.dailyQuota} scans/jour pendant ${o.days} j`}</small>
        </button>`).join('')}
        <button class="btn ghost wide" data-offer="">+ Nouvelle offre</button>
        <p class="muted small">Paiement par Stripe (clé dans pokecollec.env). Sans clé, les offres s'affichent « bientôt » et tu peux en offrir depuis la fiche d'un compte.</p>
      </div>` : ''}

      <h3>Comptes (${users.length})</h3>
      <input class="input" id="admQ" placeholder="Rechercher un pseudo…" value="${esc(adminFilter)}">
      <div id="admUsers" class="user-list"></div>
    </section>`;

  const form = $('#admSettings');
  $('#genInvite').onclick = () => { form.inviteCode.value = `poke-${randomCode(8)}`; };
  $('#copyInvite').onclick = () => form.inviteCode.value && copyText(form.inviteCode.value);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    try {
      adminData = await account.adminSettings({ registration: f.registration, inviteCode: f.inviteCode, aiDailyQuota: f.aiDailyQuota,
        ...(onprem ? { aiFreeGlobalDaily: f.aiFreeGlobalDaily, aiTotalGlobalDaily: f.aiTotalGlobalDaily, emailVerification: !!f.emailVerification } : {}) });
      toast('Réglages enregistrés ✓', 'ok');
      drawAdmin();
    } catch (err) {
      toast(err.message, 'warn');
    }
  };

  const drawUsers = () => {
    const q = adminFilter.trim().toLowerCase();
    const list = users.filter((u) => !q || u.username.toLowerCase().includes(q) || (u.email || '').toLowerCase().includes(q));
    $('#admUsers').innerHTML = list.map((u) => {
      const quota = u.isAdmin ? '∞' : (u.aiQuota ?? st.aiDailyQuota);
      return `<button class="user-row ${u.disabled ? 'off' : ''}" data-user="${esc(u.username)}">
        <div class="user-main">
          <b>${esc(u.username)}</b>
          ${u.isAdmin ? '<span class="badge ok">admin</span>' : ''}
          ${u.disabled ? '<span class="badge warn">désactivé</span>' : ''}
          ${u.aiQuota != null && !u.isAdmin ? '<span class="badge">quota perso</span>' : ''}
          ${u.plan && u.plan !== 'free' ? '<span class="badge ok">pass</span>' : ''}
          ${u.credits ? `<span class="badge">${u.credits} crédits</span>` : ''}
          ${u.email && !u.emailVerified ? '<span class="badge warn">email non confirmé</span>' : ''}
        </div>
        ${u.email ? `<small class="muted">${esc(u.email)}</small>` : ''}
        <small>${u.qty} carte(s) · ${money(u.valueEur)} · IA ${u.aiToday}/${quota} auj., ${u.aiMonth} ce mois</small>
        <small class="muted">${u.lastSeen ? `Vu ${timeAgo(u.lastSeen)}` : 'Jamais connecté depuis'} · inscrit le ${dateFr(u.createdAt)}</small>
      </button>`;
    }).join('') || '<p class="empty small">Aucun compte.</p>';
    $$('#admUsers .user-row').forEach((b) => { b.onclick = () => showAdminUser(b.dataset.user); });
  };
  drawUsers();
  // Serveur auto-hébergé : au-delà de 100 comptes, la recherche se fait côté serveur.
  let searchTimer;
  $('#admQ').oninput = (e) => {
    adminFilter = e.target.value;
    drawUsers();
    if (!onprem) return;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      try {
        adminData = await account.adminOverview(adminFilter.trim());
        const pos = e.target.selectionStart;
        drawAdmin();
        $('#admQ').focus();
        $('#admQ').setSelectionRange(pos, pos);
      } catch (err) { toast(err.message, 'warn'); }
    }, 400);
  };
  $$('[data-offer]').forEach((b) => { b.onclick = () => showAdminOffer(offers.find((o) => o.id === b.dataset.offer)); });
  bindServices();
}

// --- Clés des services (Anthropic, Mailjet) : jamais affichées en clair ---------------------------

function keyState(k) {
  if (!k?.set) return '<span class="badge warn">non configurée</span>';
  return `<span class="badge ok">${k.source === 'admin' ? 'enregistrée ici' : 'dans pokecollec.env'}</span> <span class="muted small">${esc(k.hint)}</span>`;
}

function servicesHtml(sv) {
  const dis = sv.canStore ? '' : 'disabled';
  return `<h3>Clés et services</h3>
    <form class="card-panel form" id="admServices" autocomplete="off">
      ${sv.canStore ? '' : '<p class="small neg">SETTINGS_KEY manque dans pokecollec.env : les clés ne peuvent pas être enregistrées ici.</p>'}
      <p><b>IA (Anthropic)</b> ${keyState(sv.anthropic)}</p>
      <label>Nouvelle clé API<input class="input" name="anthropicKey" type="password" placeholder="sk-ant-… (laisser vide pour ne pas changer)" autocomplete="new-password" ${dis}></label>
      <div class="row">
        <button type="button" class="btn small ghost" data-test="anthropic">Tester la clé</button>
        ${sv.anthropic.source === 'admin' ? '<button type="button" class="btn small ghost" data-clear="anthropicKey">Effacer</button>' : ''}
      </div>

      <p><b>Emails (Mailjet)</b> ${sv.mailReady ? '<span class="badge ok">prêt</span>' : '<span class="badge warn">non configuré</span>'}</p>
      <p class="small">Clé API ${keyState(sv.mailjetKey)}<br>Clé secrète ${keyState(sv.mailjetSecret)}
        ${sv.smtpFromEnv && !sv.mailjetKey.set ? '<br><span class="muted">Envoi actuel : SMTP_URL de pokecollec.env</span>' : ''}</p>
      <label>Clé API Mailjet<input class="input" name="mailjetKey" type="password" placeholder="laisser vide pour ne pas changer" autocomplete="new-password" ${dis}></label>
      <label>Clé secrète Mailjet<input class="input" name="mailjetSecret" type="password" placeholder="laisser vide pour ne pas changer" autocomplete="new-password" ${dis}></label>
      <label>Expéditeur<input class="input" name="mailFrom" value="${esc(sv.mailFrom)}" placeholder="PokeCollec <no-reply@ton-domaine.fr>"></label>
      <p class="muted small">L'adresse d'expédition doit appartenir à un domaine validé dans Mailjet (SPF + DKIM).</p>
      <div class="row">
        <button type="button" class="btn small ghost" data-test="mail">M'envoyer un email de test</button>
        ${sv.mailjetKey.source === 'admin' ? '<button type="button" class="btn small ghost" data-clear="mailjetKey,mailjetSecret">Effacer les clés</button>' : ''}
      </div>
      <button class="btn primary">Enregistrer</button>
      <p class="muted small">Les clés sont chiffrées sur le serveur et ne sont jamais réaffichées (seuls les 4 derniers caractères).</p>
    </form>`;
}

function bindServices() {
  const form = $('#admServices');
  if (!form) return;
  const save = async (values, msg) => {
    try {
      adminData = await account.adminServices(values);
      toast(msg, 'ok');
      drawAdmin();
    } catch (err) { toast(err.message, 'warn'); }
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const values = { mailFrom: f.mailFrom };
    for (const k of ['anthropicKey', 'mailjetKey', 'mailjetSecret']) if (f[k]?.trim()) values[k] = f[k].trim();
    await save(values, 'Enregistré ✓');
  };
  $$('[data-clear]', form).forEach((b) => {
    b.onclick = () => {
      if (!confirm('Effacer cette clé ? (la valeur de pokecollec.env, s\'il y en a une, reprendra le relais)')) return;
      save(Object.fromEntries(b.dataset.clear.split(',').map((k) => [k, ''])), 'Clé effacée');
    };
  });
  $$('[data-test]', form).forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      const what = b.dataset.test;
      try {
        // Ce qui vient d'être saisi est enregistré d'abord : on teste toujours la clé affichée.
        const f = Object.fromEntries(new FormData(form));
        const fields = what === 'anthropic' ? ['anthropicKey'] : ['mailjetKey', 'mailjetSecret', 'mailFrom'];
        const values = Object.fromEntries(fields.filter((k) => f[k]?.trim()).map((k) => [k, f[k].trim()]));
        if (Object.keys(values).some((k) => k !== 'mailFrom') || (values.mailFrom && values.mailFrom !== adminData.services.mailFrom)) {
          adminData = await account.adminServices(values);
        }
        const res = await account.adminTest(what);
        drawAdmin();
        toast(res.message, 'ok');
      } catch (err) {
        toast(err.message, 'warn');
        b.disabled = false;
      }
    };
  });
}

function showAdminOffer(o) {
  const isNew = !o;
  o ||= { id: '', kind: 'pack', name: '', description: '', scans: 100, dailyQuota: 100, days: 30, priceCents: 199, active: true };
  const body = openSheet(`
    <h2>${isNew ? 'Nouvelle offre' : esc(o.name)}</h2>
    <form class="form" id="offForm">
      <label>Identifiant<input class="input" name="id" value="${esc(o.id)}" ${isNew ? '' : 'readonly'} pattern="[a-z0-9-]{2,40}" required placeholder="ex. pack-1000"></label>
      <label>Type<select class="input" name="kind">
        <option value="pack" ${o.kind === 'pack' ? 'selected' : ''}>Pack de scans (crédits sans limite de durée)</option>
        <option value="pass" ${o.kind === 'pass' ? 'selected' : ''}>Pass (scans par jour pendant une durée)</option>
      </select></label>
      <label>Nom<input class="input" name="name" value="${esc(o.name)}" required maxlength="80"></label>
      <label>Description<input class="input" name="description" value="${esc(o.description)}" maxlength="200"></label>
      <label class="pk-pack">Scans ajoutés<input class="input" name="scans" type="number" min="1" value="${o.scans || 100}"></label>
      <label class="pk-pass">Scans par jour<input class="input" name="dailyQuota" type="number" min="1" value="${o.dailyQuota || 100}"></label>
      <label class="pk-pass">Durée (jours)<input class="input" name="days" type="number" min="1" value="${o.days || 30}"></label>
      <label>Prix TTC (€)<input class="input" name="price" type="number" min="0.5" step="0.01" value="${(o.priceCents / 100).toFixed(2)}" required></label>
      <label class="check"><input type="checkbox" name="active" ${o.active ? 'checked' : ''}> Proposée aux utilisateurs</label>
      <button class="btn primary">Enregistrer</button>
    </form>`);
  const form = $('#offForm', body);
  const sync = () => {
    const pass = form.kind.value === 'pass';
    $$('.pk-pack', body).forEach((l) => { l.hidden = pass; });
    $$('.pk-pass', body).forEach((l) => { l.hidden = !pass; });
  };
  form.kind.onchange = sync;
  sync();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    try {
      adminData = await account.adminOffer({ ...f, priceCents: Math.round(parseFloat(f.price) * 100), active: !!f.active });
      toast('Offre enregistrée ✓', 'ok');
      closeSheet();
      drawAdmin();
    } catch (err) { toast(err.message, 'warn'); }
  };
}

function showAdminUser(username) {
  const u = adminData.users.find((x) => x.username === username);
  if (!u) return;
  const me = account.session()?.username?.toLowerCase() === u.username.toLowerCase();
  const st = adminData.settings;
  const body = openSheet(`
    <h2>${esc(u.username)} ${u.isAdmin ? '<span class="badge ok">admin</span>' : ''}${u.disabled ? '<span class="badge warn">désactivé</span>' : ''}</h2>
    <p class="muted small">Inscrit le ${dateFr(u.createdAt)} · ${u.lastSeen ? `vu ${timeAgo(u.lastSeen)}` : 'pas d\'activité récente'} · ${u.sessions} appareil(s) connecté(s)</p>
    ${u.email !== undefined ? `<p class="small">📧 ${u.email ? esc(u.email) : '<span class="muted">pas d’adresse email</span>'}
      ${u.email && !u.emailVerified ? ' <span class="badge warn">non confirmée</span> <button type="button" class="btn small ghost" data-act="verify-email">Marquer confirmée</button>' : ''}</p>` : ''}
    <div class="stats">
      <div><small>Cartes</small><strong>${u.qty}</strong><small>${u.cards} différentes</small></div>
      <div><small>Valeur</small><strong>${money(u.valueEur)}</strong></div>
      <div><small>IA</small><strong>${u.aiToday}</strong><small>auj. · ${u.aiMonth} ce mois</small></div>
    </div>
    <button class="btn ghost wide" id="admCards">Voir sa collection</button>

    <h3>Mot de passe</h3>
    <form class="form" id="admPw">
      <div class="input-row">
        <input class="input" name="password" value="${newPassword()}" minlength="8" autocomplete="off" autocapitalize="none">
        <button type="button" class="btn ghost small" id="admPwGen">Autre</button>
      </div>
      <button class="btn ghost">Réinitialiser le mot de passe</button>
      <p class="muted small">La personne sera déconnectée partout ; communique-lui le nouveau mot de passe.</p>
    </form>

    ${u.isAdmin ? '' : `
    <h3>Quota IA</h3>
    <form class="form" id="admQuota">
      <div class="input-row">
        <input class="input" name="quota" type="number" min="0" max="10000" value="${u.aiQuota ?? ''}" placeholder="par défaut : ${st.aiDailyQuota}" inputmode="numeric">
        <button class="btn ghost small">Enregistrer</button>
      </div>
      <p class="muted small">Scans par jour. Vide = quota par défaut, 0 = pas d'IA.</p>
    </form>
    ${u.credits !== undefined ? `
    <p class="small">${u.credits} crédit(s) de scan${u.planUntil ? ` · pass actif jusqu'au ${dateFr(u.planUntil)}` : ''}</p>
    <form class="form" id="admCredits">
      <div class="input-row">
        <input class="input" name="credits" type="number" min="-100000" max="100000" placeholder="ex. 50 (ou -10)" inputmode="numeric" required>
        <button class="btn ghost small">Ajouter des crédits</button>
      </div>
    </form>
    <form class="form" id="admGrant">
      <div class="input-row">
        <select class="input" name="offer">${(adminData.offers || []).map((o) => `<option value="${esc(o.id)}">${esc(o.name)}</option>`).join('')}</select>
        <button class="btn ghost small">Offrir</button>
      </div>
      ${u.planUntil ? '<button type="button" class="btn small ghost" data-act="end-plan">Arrêter le pass</button>' : ''}
    </form>` : ''}`}

    <h3>Compte</h3>
    <div class="admin-actions">
      ${me ? '<p class="muted small">C\'est ton compte : les actions sensibles sont désactivées.</p>' : `
      <button class="btn ghost" data-act="set-admin" data-value="${u.isAdmin ? '' : '1'}">${u.isAdmin ? 'Retirer les droits admin' : 'Nommer administrateur'}</button>
      <button class="btn ghost" data-act="logout-all">Déconnecter de tous ses appareils</button>
      <button class="btn ${u.disabled ? 'primary' : 'ghost'}" data-act="set-disabled" data-value="${u.disabled ? '' : '1'}">${u.disabled ? 'Réactiver le compte' : 'Désactiver le compte'}</button>
      <button class="btn danger" data-act="delete">Supprimer le compte et sa collection</button>`}
    </div>`);

  const run = async (action, extra = {}) => {
    try {
      const res = await account.adminUser(u.username, action, extra);
      toast(`${res.message} ✓`, 'ok');
      adminData = await account.adminOverview(adminFilter.trim());
      drawAdmin();
      return res;
    } catch (err) {
      toast(err.message, 'warn');
      return null;
    }
  };

  const pw = $('#admPw', body);
  $('#admPwGen', body).onclick = () => { pw.password.value = newPassword(); };
  pw.onsubmit = async (e) => {
    e.preventDefault();
    const password = pw.password.value.trim();
    if (!confirm(`Réinitialiser le mot de passe de ${u.username} ?\nNouveau mot de passe : ${password}`)) return;
    if (await run('reset-password', { password })) {
      await copyText(password);
      showAdminUser(u.username);
    }
  };
  $('#admQuota', body)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (await run('set-quota', { quota: e.target.quota.value })) showAdminUser(u.username);
  });
  $('#admCards', body).onclick = () => showAdminCards(u.username);
  $('#admCredits', body)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (await run('add-credits', { credits: e.target.credits.value })) showAdminUser(u.username);
  });
  $('#admGrant', body)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = e.target.offer.selectedOptions[0]?.textContent;
    if (!confirm(`Offrir « ${name} » à ${u.username} ?`)) return;
    if (await run('grant-offer', { offer: e.target.offer.value })) showAdminUser(u.username);
  });
  $$('[data-act]', body).forEach((b) => {
    b.onclick = async () => {
      const act = b.dataset.act;
      const value = !!b.dataset.value;
      if (act === 'delete') {
        const typed = prompt(`Supprimer définitivement ${u.username} et toute sa collection (${u.qty} cartes) ?\nCette action est irréversible.\n\nTape le pseudo pour confirmer :`);
        if (typed !== u.username) { if (typed != null) toast('Pseudo incorrect, rien n\'a été supprimé.', 'warn'); return; }
        if (await run('delete', { confirm: typed })) closeSheet();
        return;
      }
      const labels = {
        'set-admin': value ? `Donner les droits administrateur à ${u.username} ?` : `Retirer les droits administrateur de ${u.username} ?`,
        'logout-all': `Déconnecter ${u.username} de tous ses appareils ?`,
        'set-disabled': value ? `Désactiver ${u.username} ? Il ne pourra plus se connecter (sa collection est conservée).` : `Réactiver ${u.username} ?`,
        'end-plan': `Arrêter le pass de ${u.username} ?`,
        'verify-email': `Marquer l'adresse de ${u.username} comme confirmée ?`,
      };
      if (!confirm(labels[act])) return;
      if (await run(act, { value })) showAdminUser(u.username);
    };
  });
}

async function showAdminCards(username) {
  const body = openSheet('<div class="loader">Chargement de la collection…</div>');
  try {
    const { cards } = await account.adminUser(username, 'cards');
    const total = cards.reduce((n, c) => n + (c.price?.currency === 'EUR' ? c.price.value * c.qty : 0), 0);
    body.innerHTML = `
      <button class="btn small ghost" id="admBack">‹ ${esc(username)}</button>
      <h2>Collection de ${esc(username)}</h2>
      <p class="muted small">${cards.reduce((n, c) => n + c.qty, 0)} carte(s) · ${money(total)} · lecture seule</p>
      ${cards.length ? `<div class="grid">${cards.map((c) => `
        <div class="tile">
          <img loading="lazy" src="${api.img(c.image)}" alt="">
          ${c.qty > 1 ? `<span class="qty">×${c.qty}</span>` : ''}
          <span class="flag">${api.LANGS[c.lang]?.flag ?? c.lang}</span>
          <b>${esc(c.name)}</b>
          <small>${esc(c.setName)} · ${esc(c.localId ?? '')}${c.total ? '/' + c.total : ''}${c.variant !== 'normal' ? ' · ' + (api.VARIANTS[c.variant] ?? '') : ''}</small>
          <span class="price">${c.price ? money(c.price.value, c.price.currency) : '-'}</span>
        </div>`).join('')}</div>` : '<p class="empty">Collection vide.</p>'}`;
    $('#admBack', body).onclick = () => showAdminUser(username);
  } catch (err) {
    body.innerHTML = `<p class="empty">Erreur : ${esc(err.message)}</p>`;
  }
}

function download(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// --- PWA : installation + service worker ----------------------------------------------

let installEvent = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e;
  $('#installBtn').hidden = false;
});
$('#installBtn').onclick = async () => {
  if (!installEvent) return;
  installEvent.prompt();
  await installEvent.userChoice;
  installEvent = null;
  $('#installBtn').hidden = true;
};

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // Nouvelle version déployée : on recharge une fois pour l'utiliser tout de suite.
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloaded) { reloaded = true; location.reload(); }
  });
  navigator.serviceWorker.register('sw.js').then((reg) => reg.update()).catch((err) => console.warn('SW', err));
}

// --- Synchronisation ---------------------------------------------------------------------

function currentRoute() { return (location.hash.match(/^#\/(\w+)/) || [])[1] || 'scan'; }
account.events.addEventListener('synced', () => {
  // Cartes modifiées depuis un autre appareil : on rafraîchit la collection si elle est affichée.
  if (currentRoute() === 'collection' && $('#sheet').hidden) renderCollection();
});
account.events.addEventListener('expired', () => {
  toast('Session expirée : reconnecte-toi dans Réglages.', 'warn');
  if (currentRoute() === 'settings') renderSettings();
});
account.sync().catch(() => {});

route();
