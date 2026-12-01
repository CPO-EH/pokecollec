// Envoi des emails (vérification d'adresse, mot de passe oublié).
import nodemailer from 'nodemailer';
import { config } from './config.js';

let transport = null;
const getTransport = () => {
  if (!config.mail.url) return null;
  transport ??= nodemailer.createTransport(config.mail.url);
  return transport;
};

/** Derniers emails envoyés (pour les tests et le mode sans SMTP). */
export const outbox = [];

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function layout(title, intro, button, url, outro) {
  const text = `${title}\n\n${intro}\n\n${button} : ${url}\n\n${outro}\n\n— PokeCollec`;
  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#f4f5f7;padding:24px;color:#14161c">
<div style="max-width:480px;margin:auto;background:#fff;border-radius:12px;padding:24px">
<h2 style="margin-top:0">${esc(title)}</h2><p>${esc(intro)}</p>
<p style="text-align:center;margin:28px 0"><a href="${esc(url)}" style="background:#ffcb05;color:#1a1400;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:600">${esc(button)}</a></p>
<p style="font-size:13px;color:#666">${esc(outro)}</p>
<p style="font-size:12px;color:#999;word-break:break-all">${esc(url)}</p>
</div></body></html>`;
  return { text, html };
}

async function send(to, subject, body) {
  const msg = { from: config.mail.from, to, subject, ...body };
  outbox.push({ to, subject, text: body.text, at: Date.now() });
  if (outbox.length > 50) outbox.shift();
  const t = getTransport();
  if (!t) {
    console.log(`[mail] (pas de SMTP_URL) à ${to} : ${subject}\n${body.text}`);
    return;
  }
  await t.sendMail(msg);
}

export function sendVerify(to, username, url) {
  return send(to, 'Confirme ton adresse email – PokeCollec', layout(
    `Bienvenue ${username} !`,
    'Confirme ton adresse email pour activer ton compte PokeCollec.',
    'Confirmer mon adresse', url,
    'Ce lien est valable 24 heures. Si tu n’as pas créé de compte, ignore simplement cet email.',
  ));
}

export function sendReset(to, username, url) {
  return send(to, 'Nouveau mot de passe – PokeCollec', layout(
    `Bonjour ${username},`,
    'Tu as demandé à changer ton mot de passe PokeCollec.',
    'Choisir un nouveau mot de passe', url,
    'Ce lien est valable 1 heure. Si tu n’as rien demandé, ignore cet email : ton mot de passe ne change pas.',
  ));
}
