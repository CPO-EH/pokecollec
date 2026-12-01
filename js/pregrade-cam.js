// Prise de vue guidée pour le pré-grading : cadre au format carte, analyse de l'image en direct
// (carte repérée, distance, centrage, inclinaison, reflet, stabilité) et déclenchement automatique.
import * as scanner from './scanner.js';
import { detectQuad } from './pregrade.js';

const CARD = 63 / 88;
const LABEL = { front: 'Recto', back: 'Verso' };
const BG_TIP = { front: 'fond sombre', back: 'fond clair' };
const HOLD_MS = 700; // durée « tout est bon » avant la photo automatique

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/**
 * Ouvre la caméra guidée. `sides` : faces à photographier dans l'ordre (ex. ['front', 'back']).
 * `onCapture(side, canvas)` reçoit chaque photo. Se résout à la fermeture avec la dernière face prise.
 */
export function openGuidedCamera({ sides, onCapture }) {
  // Niveau à bulle : sur iPhone, l'autorisation doit être demandée tout de suite (geste de l'utilisateur).
  const DOE = window.DeviceOrientationEvent;
  const orientPerm = typeof DOE?.requestPermission === 'function' ? DOE.requestPermission().catch(() => 'denied') : Promise.resolve('granted');

  return new Promise((resolve) => {
    const root = document.createElement('div');
    root.className = 'pgc';
    root.innerHTML = `
      <video class="pgc-video" playsinline muted autoplay></video>
      <canvas class="pgc-ov"></canvas>
      <div class="pgc-top">
        <button type="button" class="pgc-btn" data-a="close" aria-label="Fermer">✕</button>
        <b class="pgc-side"></b>
        <button type="button" class="pgc-btn" data-a="torch" aria-label="Lampe" hidden>🔦</button>
      </div>
      <div class="pgc-level" hidden><i></i></div>
      <div class="pgc-msg"></div>
      <div class="pgc-bar">
        <label class="pgc-auto"><input type="checkbox" checked> Photo auto</label>
        <button type="button" class="pgc-shot" data-a="shot" aria-label="Prendre la photo"><svg viewBox="0 0 80 80"><circle cx="40" cy="40" r="36" class="pgc-ring"/><circle cx="40" cy="40" r="29" class="pgc-dot"/></svg></button>
        <span class="pgc-hint"></span>
      </div>`;
    document.body.appendChild(root);
    document.body.classList.add('pgc-open');
    const video = root.querySelector('video');
    const ov = root.querySelector('.pgc-ov');
    const msgEl = root.querySelector('.pgc-msg');
    const ring = root.querySelector('.pgc-ring');
    const auto = root.querySelector('.pgc-auto input');
    const ana = document.createElement('canvas');

    let idx = 0, closed = false, busy = false, raf = 0, last = 0;
    let okSince = 0, history = [], lastShot = null;
    let rearm = true; // après une photo : attendre que la carte soit retirée / retournée avant la suivante
    let tilt = null;
    let lastCaptured = null;

    const side = () => sides[idx];
    const setSide = () => {
      root.querySelector('.pgc-side').textContent = `${LABEL[side()]}${sides.length > 1 ? ` (${idx + 1}/${sides.length})` : ''}`;
      root.querySelector('.pgc-hint').textContent = BG_TIP[side()];
    };
    setSide();

    // --- Géométrie écran ↔ image vidéo (vidéo affichée en « cover ») ---
    function view() {
      const r = video.getBoundingClientRect();
      const vw = video.videoWidth, vh = video.videoHeight;
      const s = Math.max(r.width / vw, r.height / vh);
      return { r, vw, vh, s, ox: (vw * s - r.width) / 2, oy: (vh * s - r.height) / 2 };
    }
    // Cadre-guide (écran) : entre la barre du haut et celle du bas.
    function guide(v) {
      const top = 70, bottom = 215; // place pour le message et le déclencheur
      const availH = v.r.height - top - bottom, availW = v.r.width - 32;
      const h = Math.min(availH * 0.92, availW / CARD);
      const w = h * CARD;
      return { x: (v.r.width - w) / 2, y: top + (availH - h) / 2, w, h };
    }

    // --- Analyse d'une image ---
    function analyze(q, k, v, g) {
      // Coins → écran.
      const toS = ([x, y]) => [x / k * v.s - v.ox, y / k * v.s - v.oy];
      if (!q) return { level: 'bad', msg: `Place la carte dans le cadre, sur un ${BG_TIP[side()]} uni` };
      const s = q.map(toS);
      const wTop = dist(s[0], s[1]), wBot = dist(s[3], s[2]), hL = dist(s[0], s[3]), hR = dist(s[1], s[2]);
      const h = (hL + hR) / 2, w = (wTop + wBot) / 2;
      const cx = s.reduce((a, p) => a + p[0], 0) / 4, cy = s.reduce((a, p) => a + p[1], 0) / 4;
      const edge = q.some(([x, y]) => x < ana.width * 0.015 || y < ana.height * 0.015 || x > ana.width * 0.985 || y > ana.height * 0.985);
      const res = { s };
      if (edge || h > g.h * 1.12) return { ...res, level: 'bad', msg: 'Recule un peu ↕' };
      if (h < g.h * 0.75) return { ...res, level: 'bad', msg: 'Rapproche-toi ↕' };
      if (Math.abs(cx - (g.x + g.w / 2)) > g.w * 0.12 || Math.abs(cy - (g.y + g.h / 2)) > g.h * 0.1) return { ...res, level: 'bad', msg: 'Centre la carte dans le cadre' };
      const tb = wTop / wBot, lr = hL / hR;
      if (Math.abs(tb - 1) > 0.045) return { ...res, level: 'warn', msg: `Téléphone penché : tiens-le bien parallèle à la carte (le ${tb < 1 ? 'haut' : 'bas'} de la carte paraît plus loin)` };
      if (Math.abs(lr - 1) > 0.045) return { ...res, level: 'warn', msg: `Téléphone penché : tiens-le bien parallèle à la carte (le côté ${lr < 1 ? 'gauche' : 'droit'} paraît plus loin)` };
      const angle = Math.abs(Math.atan2(s[1][1] - s[0][1], s[1][0] - s[0][0]) * 180 / Math.PI);
      if (angle > 5) return { ...res, level: 'warn', msg: 'Tourne un peu le téléphone pour aligner la carte au cadre' };
      if (Math.abs(w / h - CARD) > 0.06) return { ...res, level: 'warn', msg: 'Carte déformée : tiens le téléphone bien au-dessus' };
      const glare = glareRatio(q);
      if (glare > 0.004) return { ...res, level: 'warn', msg: 'Reflet sur la carte ✦ : change l’angle de la lumière ou déplace-toi' };
      return { ...res, level: 'ok', msg: 'Parfait, ne bouge plus…' };
    }

    // Part de pixels « brûlés » (reflet) dans la carte.
    function glareRatio(q) {
      const xs = q.map((p) => p[0]), ys = q.map((p) => p[1]);
      const x0 = Math.max(0, Math.min(...xs)), x1 = Math.min(ana.width, Math.max(...xs));
      const y0 = Math.max(0, Math.min(...ys)), y1 = Math.min(ana.height, Math.max(...ys));
      const mx = (x1 - x0) * 0.08, my = (y1 - y0) * 0.06;
      const w = Math.floor(x1 - x0 - 2 * mx), h = Math.floor(y1 - y0 - 2 * my);
      if (w < 10 || h < 10) return 0;
      const d = ana.getContext('2d', { willReadFrequently: true }).getImageData(Math.floor(x0 + mx), Math.floor(y0 + my), w, h).data;
      let n = 0, tot = 0;
      for (let i = 0; i < d.length; i += 8) { tot++; if (d[i] > 246 && d[i + 1] > 246 && d[i + 2] > 246) n++; }
      return n / tot;
    }

    // --- Dessin ---
    function draw(v, g, a, progress) {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (ov.width !== Math.round(v.r.width * dpr) || ov.height !== Math.round(v.r.height * dpr)) {
        ov.width = Math.round(v.r.width * dpr); ov.height = Math.round(v.r.height * dpr);
      }
      const c = ov.getContext('2d');
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.clearRect(0, 0, v.r.width, v.r.height);
      // Voile autour du cadre.
      const rad = g.w * 0.045;
      c.fillStyle = 'rgba(0,0,0,0.45)';
      c.beginPath();
      c.rect(0, 0, v.r.width, v.r.height);
      c.roundRect(g.x, g.y, g.w, g.h, rad);
      c.fill('evenodd');
      const col = a?.level === 'ok' ? '#3ccf7a' : a?.level === 'warn' ? '#ffb020' : '#ffffff';
      c.strokeStyle = a?.s ? 'rgba(255,255,255,0.5)' : '#ffffff';
      c.lineWidth = 2;
      c.setLineDash([10, 8]);
      c.beginPath(); c.roundRect(g.x, g.y, g.w, g.h, rad); c.stroke();
      c.setLineDash([]);
      if (a?.s) {
        c.strokeStyle = col; c.lineWidth = 3.5;
        c.beginPath();
        a.s.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
        c.closePath(); c.stroke();
      }
      msgEl.textContent = a?.msg || 'Démarrage de la caméra…';
      msgEl.className = `pgc-msg ${a?.level || ''}`;
      ring.style.strokeDasharray = `${226 * progress} 226`;
    }

    // --- Boucle ---
    function tick() {
      if (closed) return;
      raf = setTimeout(tick, 60);
      const now = performance.now();
      if (busy || now - last < 100 || !video.videoWidth) return;
      last = now;
      const v = view();
      const g = guide(v);
      const k = 480 / Math.max(v.vw, v.vh);
      ana.width = Math.round(v.vw * k); ana.height = Math.round(v.vh * k);
      ana.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0, ana.width, ana.height);
      const q = detectQuad(ana);
      let a = analyze(q, k, v, g);
      // Stabilité : les coins ne bougent presque plus d'une image à l'autre.
      history.push(a.s || null);
      if (history.length > 4) history.shift();
      const steady = history.length >= 4 && history.every(Boolean)
        && history.slice(1).every((s, i) => s.every((p, j) => dist(p, history[i][j]) < g.h * 0.012));
      if (a.level === 'ok' && !steady) a = { ...a, level: 'warn', msg: 'Ne bouge plus…' };
      if (a.level === 'ok' && tilt && (Math.abs(tilt.beta) > 8 || Math.abs(tilt.gamma) > 8)) {
        a = { ...a, msg: 'Parfait, ne bouge plus… (le niveau indique un téléphone incliné : la carte est-elle bien à plat ?)' };
      }
      // Réarmement après une photo : la carte doit avoir quitté le cadre ou beaucoup bougé (retournée).
      if (rearm === false) {
        if (!q || (lastShot && a.s && a.s.some((p, j) => dist(p, lastShot[j]) > g.h * 0.08))) rearm = true;
        else if (a.level === 'ok') a = { ...a, level: 'warn', msg: `Retourne la carte : ${LABEL[side()].toLowerCase()} maintenant` };
      }
      let progress = 0;
      if (a.level === 'ok' && rearm) {
        okSince ||= now;
        progress = Math.min(1, (now - okSince) / HOLD_MS);
        if (auto.checked && progress >= 1) { shoot(a.s); return; }
      } else okSince = 0;
      draw(v, g, a, progress);
    }

    async function shoot(s) {
      if (busy) return;
      busy = true;
      root.classList.add('flash');
      setTimeout(() => root.classList.remove('flash'), 180);
      try {
        const cnv = scanner.captureFull(video);
        const done = side();
        await onCapture(done, cnv);
        lastCaptured = done;
        if (idx < sides.length - 1) {
          idx++;
          setSide();
          lastShot = s || null;
          rearm = false;
          okSince = 0; history = [];
          msgEl.textContent = `${LABEL[done]} ✓ — retourne la carte pour le ${LABEL[side()].toLowerCase()}`;
        } else { close(); return; }
      } finally { busy = false; }
    }

    function onOrient(e) {
      if (e.beta == null) return;
      tilt = { beta: e.beta, gamma: e.gamma };
      const lv = root.querySelector('.pgc-level');
      lv.hidden = false;
      const dx = Math.max(-1, Math.min(1, e.gamma / 15)), dy = Math.max(-1, Math.min(1, e.beta / 15));
      lv.querySelector('i').style.transform = `translate(${dx * 22}px, ${dy * 22}px)`;
      lv.classList.toggle('ok', Math.abs(e.beta) < 4 && Math.abs(e.gamma) < 4);
    }

    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(raf);
      window.removeEventListener('deviceorientation', onOrient);
      scanner.setTorch(false).catch(() => {});
      scanner.stopCamera();
      root.remove();
      document.body.classList.remove('pgc-open');
      resolve(lastCaptured);
    }

    root.querySelector('[data-a=close]').onclick = close;
    root.querySelector('[data-a=shot]').onclick = () => {
      const s = history[history.length - 1];
      shoot(s);
    };
    let torchOn = false;
    const torchBtn = root.querySelector('[data-a=torch]');
    torchBtn.onclick = async () => { torchOn = !torchOn; await scanner.setTorch(torchOn); torchBtn.classList.toggle('on', torchOn); };

    orientPerm.then((p) => { if (p === 'granted' && !closed) window.addEventListener('deviceorientation', onOrient); });

    scanner.startCamera(video, { width: 3840, height: 2160 }).then(async (track) => {
      if (track?.getCapabilities?.().torch) torchBtn.hidden = false;
      tick();
    }).catch((err) => {
      close();
      resolve(null);
      alert(err.name === 'PlayBlocked' ? 'Touche l’écran pour activer la caméra, puis réessaie.' : `Caméra indisponible : ${err.message || err.name}. Utilise « Appareil photo » ou « Galerie ».`);
    });
  });
}
