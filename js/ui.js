// Petits utilitaires d'interface.
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const fmtCache = {};
export function money(value, currency = 'EUR') {
  if (value == null || Number.isNaN(value)) return '-';
  fmtCache[currency] ??= new Intl.NumberFormat('fr-FR', { style: 'currency', currency });
  return fmtCache[currency].format(value);
}

export function dateFr(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' }); } catch { return ''; }
}

let toastTimer;
export function toast(msg, kind = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
}

let onSheetClose = null;
export function openSheet(html, onClose) {
  const sheet = $('#sheet');
  $('#sheetBody').innerHTML = html;
  sheet.hidden = false;
  document.body.classList.add('no-scroll');
  onSheetClose = onClose;
  $('.sheet-panel', sheet).scrollTop = 0;
  return $('#sheetBody');
}
export function closeSheet() {
  $('#sheet').hidden = true;
  document.body.classList.remove('no-scroll');
  const cb = onSheetClose;
  onSheetClose = null;
  cb?.();
}
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-close]')) closeSheet();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet();
});
